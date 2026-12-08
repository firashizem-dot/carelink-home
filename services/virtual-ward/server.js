// S3 - Virtual Ward Board (GraphQL). Owns care-coordination data (episodes,
// care plans, care team, escalation cases) plus a patient-summary read model
// that the orchestrator keeps up to date. It never calls another service.
// Schema-first: the executable schema is built from the SDL contract file.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createYoga, createSchema, createPubSub, filter, pipe } = require('graphql-yoga');
const { GraphQLError } = require('graphql');
const DataLoader = require('dataloader');

const PORT = Number(process.env.PORT || 8083);
const SDL = process.env.SDL_PATH || path.join(__dirname, '../../contracts/graphql/virtual-ward.graphqls');
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'ward.db'));
const pubSub = createPubSub();
const now = () => new Date().toISOString();
const log = (msg, extra = {}) => console.log(JSON.stringify({ t: now(), svc: 'virtual-ward', msg, ...extra }));

db.exec(`
CREATE TABLE IF NOT EXISTS episodes (id TEXT PRIMARY KEY, patientId TEXT, condition TEXT, status TEXT, riskLevel TEXT,
  zone TEXT, authorizationNumber TEXT, coverageRate INTEGER, admittedAt TEXT, activatedAt TEXT, closedAt TEXT,
  diagnoses TEXT, carePlan TEXT);
CREATE TABLE IF NOT EXISTS team (id TEXT PRIMARY KEY, name TEXT, role TEXT, zone TEXT);
CREATE TABLE IF NOT EXISTS episode_team (episodeId TEXT, memberId TEXT, PRIMARY KEY (episodeId, memberId));
CREATE TABLE IF NOT EXISTS cases (id TEXT PRIMARY KEY, episodeId TEXT, patientId TEXT, alertIds TEXT, ruleId TEXT,
  metric TEXT, severity TEXT, observedValue REAL, message TEXT, alertRaisedAt TEXT, openedAt TEXT, status TEXT,
  actions TEXT, flags TEXT, resolvedAt TEXT, resolutionNote TEXT);
CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, episodeId TEXT, author TEXT, text TEXT, createdAt TEXT);
CREATE TABLE IF NOT EXISTS summaries (patientId TEXT PRIMARY KEY, displayName TEXT, age INTEGER, zone TEXT,
  coverageStatus TEXT, nextVisitAt TEXT, lastAlertAt TEXT, lastAlertSeverity TEXT, updatedAt TEXT);
`);
if (!db.prepare('SELECT COUNT(*) AS n FROM team').get().n) {
  const ins = db.prepare('INSERT INTO team VALUES (?,?,?,?)');
  [['PHY-01', 'Dr Nadia Ayari', 'COORDINATING_PHYSICIAN', null], ['PHY-02', 'Dr Sami Khelifi', 'COORDINATING_PHYSICIAN', null],
    ['NUR-01', 'Rania Hamdi', 'NURSE', 'TUNIS-NORD'], ['NUR-02', 'Youssef Jlassi', 'NURSE', 'TUNIS-SUD'],
    ['NUR-03', 'Ines Bouaziz', 'NURSE', 'ARIANA'], ['NUR-GARDE', 'On-call nurse', 'NURSE', null],
    ['TEC-01', 'Karim Mansouri', 'TECHNICIAN', null]].forEach((m) => ins.run(...m));
}

// ---------- clinical templates (illustrative, configurable; not clinical advice) ----------
const DAY = 86400;
const rule = (ruleId, metric, type, threshold, windowSeconds, severity, description) => ({ ruleId, metric, type, threshold, windowSeconds, severity, description });
const PROTOCOL = [
  { severity: 'WATCH', actions: ['REQUEST_CHECKIN'], maxResponseMinutes: 720 },
  { severity: 'URGENT', actions: ['CHECK_COVERAGE', 'BOOK_URGENT_VISIT', 'NOTIFY_CAREGIVER'], maxResponseMinutes: 240 },
  { severity: 'CRITICAL', actions: ['REQUEST_READMISSION', 'TELECONSULTATION_NOW', 'NOTIFY_CAREGIVER'], maxResponseMinutes: 15 },
];
const MISSING = rule('ALL-MISSING-24H', 'ANY', 'MISSING_DATA', 0, DAY, 'WATCH', 'No reading for 24 h');
const TEMPLATES = {
  HEART_FAILURE: { goals: ['Stable weight (within 2 kg)', 'No breathlessness at rest', 'Diuretic adherence'],
    visitFrequencyPerWeek: 3, referralDepartment: 'Cardiologie', rules: [
      rule('HF-WEIGHT-TREND', 'BODY_WEIGHT', 'TREND_RISE', 2, 3 * DAY, 'URGENT', 'Weight +2 kg within 3 days'),
      rule('HF-HR-HIGH', 'HEART_RATE', 'SUSTAINED_ABOVE', 120, 600, 'URGENT', 'Heart rate above 120 bpm for 10 min'),
      rule('HF-SBP-LOW', 'SYSTOLIC_BP', 'THRESHOLD_BELOW', 90, 0, 'CRITICAL', 'Systolic BP below 90 mmHg'), MISSING] },
  COPD: { goals: ['SpO2 88-92% on prescribed oxygen', 'No exacerbation needing readmission'],
    visitFrequencyPerWeek: 2, referralDepartment: 'Pneumologie', rules: [
      rule('COPD-SPO2-SUSTAINED', 'SPO2', 'SUSTAINED_BELOW', 88, 600, 'URGENT', 'SpO2 below 88% for 10 min'),
      rule('COPD-SPO2-CRITICAL', 'SPO2', 'THRESHOLD_BELOW', 85, 0, 'CRITICAL', 'SpO2 below 85%'),
      rule('COPD-RR-HIGH', 'RESPIRATORY_RATE', 'SUSTAINED_ABOVE', 25, 600, 'URGENT', 'Respiratory rate above 25/min for 10 min'), MISSING] },
  DIABETES: { goals: ['Glucose 70-180 mg/dL most of the day', 'No severe hypoglycaemia'],
    visitFrequencyPerWeek: 2, referralDepartment: 'Endocrinologie', rules: [
      rule('DIAB-HYPO', 'GLUCOSE', 'THRESHOLD_BELOW', 70, 0, 'URGENT', 'Glucose below 70 mg/dL'),
      rule('DIAB-HYPO-SEVERE', 'GLUCOSE', 'THRESHOLD_BELOW', 54, 0, 'CRITICAL', 'Glucose below 54 mg/dL'),
      rule('DIAB-HYPER', 'GLUCOSE', 'THRESHOLD_ABOVE', 300, 0, 'WATCH', 'Glucose above 300 mg/dL'), MISSING] },
};

// ---------- row mappers ----------
const toEpisode = (r) => r && { ...r, dischargeDiagnoses: JSON.parse(r.diagnoses), carePlan: JSON.parse(r.carePlan) };
const toCase = (r) => r && {
  ...r, alertIds: JSON.parse(r.alertIds), actions: JSON.parse(r.actions), flags: JSON.parse(r.flags),
  responseSeconds: Math.max(0, Math.round((Date.parse(r.openedAt) - Date.parse(r.alertRaisedAt)) / 1000)),
};
const getEpisode = (id) => {
  const e = toEpisode(db.prepare('SELECT * FROM episodes WHERE id = ?').get(id));
  if (!e) throw new GraphQLError(`Episode ${id} not found`, { extensions: { code: 'NOT_FOUND' } });
  return e;
};
const setEpisode = (id, fields) => {
  const cols = Object.keys(fields);
  db.prepare(`UPDATE episodes SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => fields[c]), id);
  return getEpisode(id);
};
const RISK_ORDER = { LOW: 0, MEDIUM: 1, HIGH: 2 };

// DataLoaders batch the per-episode lookups of a list query (avoids N+1 queries).
const loaders = () => ({
  team: new DataLoader(async (ids) => {
    const rows = db.prepare(`SELECT et.episodeId, t.* FROM episode_team et JOIN team t ON t.id = et.memberId
      WHERE et.episodeId IN (${ids.map(() => '?').join(',')})`).all(...ids);
    return ids.map((id) => rows.filter((r) => r.episodeId === id));
  }),
  cases: new DataLoader(async (ids) => {
    const rows = db.prepare(`SELECT * FROM cases WHERE episodeId IN (${ids.map(() => '?').join(',')}) ORDER BY openedAt DESC`).all(...ids);
    return ids.map((id) => rows.filter((r) => r.episodeId === id).map(toCase));
  }),
});

const resolvers = {
  CareEpisode: {
    careTeam: (e, _, ctx) => ctx.loaders.team.load(e.id),
    escalations: async (e, { status }, ctx) => (await ctx.loaders.cases.load(e.id)).filter((c) => !status || c.status === status),
    notes: (e) => db.prepare('SELECT * FROM notes WHERE episodeId = ? ORDER BY createdAt DESC').all(e.id),
    summary: (e) => db.prepare('SELECT * FROM summaries WHERE patientId = ?').get(e.patientId) || null,
  },
  Query: {
    episode: (_, { id }) => toEpisode(db.prepare('SELECT * FROM episodes WHERE id = ?').get(id)) || null,
    episodeByPatient: (_, { patientId }) => toEpisode(db.prepare(`SELECT * FROM episodes WHERE patientId = ? AND status != 'CANCELLED'
      ORDER BY admittedAt DESC LIMIT 1`).get(patientId)) || null,
    episodes: (_, { filter: f = {}, first, offset }) => {
      const where = []; const args = [];
      if (f.status && f.status.length) { where.push(`status IN (${f.status.map(() => '?').join(',')})`); args.push(...f.status); }
      ['condition', 'riskLevel', 'zone'].forEach((k) => { if (f[k]) { where.push(`${k} = ?`); args.push(f[k]); } });
      if (f.nurseId) { where.push('id IN (SELECT episodeId FROM episode_team WHERE memberId = ?)'); args.push(f.nurseId); }
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = db.prepare(`SELECT COUNT(*) AS n FROM episodes ${w}`).get(...args).n;
      const items = db.prepare(`SELECT * FROM episodes ${w} ORDER BY CASE riskLevel WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END,
        admittedAt DESC LIMIT ? OFFSET ?`).all(...args, first, offset).map(toEpisode);
      return { items, total };
    },
    escalations: (_, { filter: f = {} }) => {
      const where = []; const args = [];
      ['status', 'severity', 'patientId', 'ruleId'].forEach((k) => { if (f[k]) { where.push(`${k} = ?`); args.push(f[k]); } });
      return db.prepare(`SELECT * FROM cases ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY openedAt DESC LIMIT 200`)
        .all(...args).map(toCase);
    },
    wardStats: () => {
      const active = db.prepare("SELECT * FROM episodes WHERE status IN ('ACTIVE','ESCALATED')").all();
      const count = (key) => Object.entries(active.reduce((m, e) => ({ ...m, [e[key]]: (m[e[key]] || 0) + 1 }), {}))
        .map(([k, n]) => ({ key: k, count: n }));
      const cases = db.prepare('SELECT * FROM cases').all().map(toCase);
      const open = cases.filter((c) => c.status !== 'RESOLVED');
      const resp = cases.map((c) => c.responseSeconds).sort((a, b) => a - b);
      const silent = new Set(open.filter((c) => c.ruleId.includes('MISSING')).map((c) => c.episodeId));
      return {
        activeEpisodes: active.length, byCondition: count('condition'), byRisk: count('riskLevel'), openEscalations: open.length,
        escalationsLast24h: cases.filter((c) => Date.parse(c.openedAt) > Date.now() - 864e5).length,
        medianAlertToCaseSeconds: resp.length ? resp[Math.floor(resp.length / 2)] : null,
        deviceAdherenceRate: active.length ? (active.length - active.filter((e) => silent.has(e.id)).length) / active.length : null,
      };
    },
    careTeam: (_, { zone }) => db.prepare('SELECT * FROM team WHERE ? IS NULL OR zone = ? OR zone IS NULL ORDER BY role, id').all(zone ?? null, zone ?? null),
  },
  Mutation: {
    createCareEpisode: (_, { input: i }) => {
      const t = TEMPLATES[i.condition];
      const id = crypto.randomUUID();
      const carePlan = { goals: t.goals, visitFrequencyPerWeek: t.visitFrequencyPerWeek, samplingSeconds: 2,
        monitoringRules: t.rules, escalationProtocol: PROTOCOL, referralDepartment: t.referralDepartment };
      db.prepare('INSERT INTO episodes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, i.patientId, i.condition, 'ADMITTING', 'LOW',
        i.zone, i.authorizationNumber ?? null, i.coverageRate ?? null, now(), null, null, JSON.stringify(i.dischargeDiagnoses), JSON.stringify(carePlan));
      const nurse = db.prepare("SELECT id FROM team WHERE role = 'NURSE' AND zone = ?").get(i.zone);
      ['PHY-01', 'TEC-01', nurse && nurse.id].filter(Boolean)
        .forEach((m) => db.prepare('INSERT INTO episode_team VALUES (?,?)').run(id, m));
      log('episode created', { id, patientId: i.patientId });
      return getEpisode(id);
    },
    activateEpisode: (_, { id }) => setEpisode(getEpisode(id).id, { status: 'ACTIVE', activatedAt: now() }),
    cancelEpisode: (_, { id }) => setEpisode(getEpisode(id).id, { status: 'CANCELLED', closedAt: now() }),
    closeEpisode: (_, { id }) => setEpisode(getEpisode(id).id, { status: 'CLOSED', closedAt: now() }),
    updatePatientSummary: (_, { patientId, input }) => {
      const prev = db.prepare('SELECT * FROM summaries WHERE patientId = ?').get(patientId) || {};
      const s = { patientId, displayName: null, age: null, zone: null, coverageStatus: null, nextVisitAt: null,
        lastAlertAt: null, lastAlertSeverity: null, ...prev, ...input, updatedAt: now() };
      db.prepare('INSERT OR REPLACE INTO summaries VALUES (?,?,?,?,?,?,?,?,?)').run(s.patientId, s.displayName, s.age, s.zone,
        s.coverageStatus, s.nextVisitAt, s.lastAlertAt, s.lastAlertSeverity, s.updatedAt);
      return s;
    },
    createEscalationCase: (_, { input: i }) => {
      // Idempotent per alert: a retried call returns the case already opened for this alert.
      const existing = db.prepare('SELECT * FROM cases WHERE alertIds LIKE ?').get(`%"${i.alertId}"%`);
      if (existing) return toCase(existing);
      const e = getEpisode(i.episodeId);
      const c = { id: `CASE-${crypto.randomUUID().slice(0, 8)}`, episodeId: e.id, patientId: e.patientId, alertIds: JSON.stringify([i.alertId]),
        ruleId: i.ruleId, metric: i.metric, severity: i.severity, observedValue: i.observedValue ?? null, message: i.message,
        alertRaisedAt: i.alertRaisedAt, openedAt: now(), status: 'OPEN', actions: JSON.stringify(i.actions),
        flags: JSON.stringify(i.flags || []), resolvedAt: null, resolutionNote: null };
      db.prepare('INSERT INTO cases VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(c));
      // Business rules owned by the ward: risk only goes up; a CRITICAL case escalates the episode.
      const risk = i.severity === 'WATCH' ? 'MEDIUM' : 'HIGH';
      setEpisode(e.id, { riskLevel: RISK_ORDER[risk] > RISK_ORDER[e.riskLevel] ? risk : e.riskLevel,
        status: i.severity === 'CRITICAL' && e.status === 'ACTIVE' ? 'ESCALATED' : e.status });
      resolvers.Mutation.updatePatientSummary(null, { patientId: e.patientId, input: {} });
      db.prepare('UPDATE summaries SET lastAlertAt = ?, lastAlertSeverity = ? WHERE patientId = ?').run(i.alertRaisedAt, i.severity, e.patientId);
      const out = toCase(c);
      pubSub.publish('escalationOpened', { ...out, zone: e.zone });
      log('case opened', { id: c.id, severity: c.severity });
      return out;
    },
    updateEscalationCase: (_, { id, input }) => {
      const c = toCase(db.prepare('SELECT * FROM cases WHERE id = ?').get(id));
      if (!c) throw new GraphQLError(`Case ${id} not found`, { extensions: { code: 'NOT_FOUND' } });
      const alertIds = input.extraAlertId && !c.alertIds.includes(input.extraAlertId) ? [...c.alertIds, input.extraAlertId] : c.alertIds;
      const status = input.status || c.status;
      db.prepare('UPDATE cases SET status = ?, resolutionNote = COALESCE(?, resolutionNote), resolvedAt = ?, alertIds = ? WHERE id = ?')
        .run(status, input.resolutionNote ?? null, status === 'RESOLVED' ? now() : c.resolvedAt, JSON.stringify(alertIds), id);
      return toCase(db.prepare('SELECT * FROM cases WHERE id = ?').get(id));
    },
    addClinicalNote: (_, { episodeId, author, text }) => {
      getEpisode(episodeId);
      const n = { id: `NOTE-${crypto.randomUUID().slice(0, 8)}`, episodeId, author, text, createdAt: now() };
      db.prepare('INSERT INTO notes VALUES (?,?,?,?,?)').run(...Object.values(n));
      return n;
    },
    assignCareTeamMember: (_, { episodeId, memberId }) => {
      getEpisode(episodeId);
      if (!db.prepare('SELECT 1 FROM team WHERE id = ?').get(memberId)) throw new GraphQLError(`Member ${memberId} not found`, { extensions: { code: 'NOT_FOUND' } });
      db.prepare('INSERT OR IGNORE INTO episode_team VALUES (?,?)').run(episodeId, memberId);
      return getEpisode(episodeId);
    },
  },
  Subscription: {
    escalationOpened: {
      subscribe: (_, { zone }) => pipe(pubSub.subscribe('escalationOpened'), filter((c) => !zone || c.zone === zone)),
      resolve: (c) => c,
    },
  },
};

const yoga = createYoga({
  schema: createSchema({ typeDefs: fs.readFileSync(SDL, 'utf8'), resolvers }),
  graphqlEndpoint: '/graphql',
  context: () => ({ loaders: loaders() }),
  logging: 'warn',
});
http.createServer((req, res) => {
  if (req.url !== '/health') log(`${req.method} ${req.url.split('?')[0]}`, { correlationId: req.headers['x-correlation-id'] || req.headers['x-request-id'] || '-' });
  return yoga(req, res);
}).listen(PORT, () => log(`GraphQL on :${PORT}/graphql (GraphiQL in the browser)`));
