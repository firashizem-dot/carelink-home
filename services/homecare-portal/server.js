// S2 - Home Care Portal (REST). Resources: patients, caregivers, visit slots,
// visits (the CDC's "rendez-vous"), symptom check-ins, supply requests, inbox.
// Contract-first: express-openapi-validator checks every request against the
// OpenAPI file before it reaches a handler, so handlers hold business rules only.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const OpenApiValidator = require('express-openapi-validator');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yaml');

const PORT = Number(process.env.PORT || 8082);
const SPEC = process.env.OPENAPI_PATH || path.join(__dirname, '../../contracts/openapi/homecare-portal.yaml');
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'portal.db'));
const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'homecare-portal', msg, ...extra }));
const now = () => new Date().toISOString();
const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;

db.exec(`
CREATE TABLE IF NOT EXISTS patients (patientId TEXT PRIMARY KEY, identifiantUnique TEXT, firstName TEXT, lastName TEXT,
  birthDate TEXT, phone TEXT, address TEXT, zone TEXT, preferredLanguage TEXT, accessNotes TEXT, status TEXT,
  createdAt TEXT, updatedAt TEXT);
CREATE TABLE IF NOT EXISTS caregivers (caregiverId TEXT PRIMARY KEY, patientId TEXT, name TEXT, relation TEXT, phone TEXT,
  notifyOnAlerts INTEGER);
CREATE TABLE IF NOT EXISTS slots (slotId TEXT PRIMARY KEY, staffId TEXT, zone TEXT, type TEXT, startAt TEXT, endAt TEXT,
  available INTEGER);
CREATE TABLE IF NOT EXISTS visits (visitId TEXT PRIMARY KEY, patientId TEXT, episodeId TEXT, slotId TEXT, staffId TEXT,
  type TEXT, priority TEXT, status TEXT, scheduledAt TEXT, authorizationNumber TEXT, notes TEXT, createdAt TEXT, updatedAt TEXT);
CREATE TABLE IF NOT EXISTS symptom_reports (reportId TEXT PRIMARY KEY, patientId TEXT, date TEXT, breathlessness INTEGER,
  swelling INTEGER, fatigue INTEGER, comment TEXT, createdAt TEXT);
CREATE TABLE IF NOT EXISTS supply_requests (requestId TEXT PRIMARY KEY, patientId TEXT, item TEXT, quantity INTEGER,
  status TEXT, note TEXT, createdAt TEXT);
CREATE TABLE IF NOT EXISTS notifications (notificationId TEXT PRIMARY KEY, patientId TEXT, audience TEXT, kind TEXT,
  text TEXT, read INTEGER, createdAt TEXT);
CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, status INTEGER, body TEXT, createdAt TEXT);
`);

// Reference availability (synthetic): zone nurses on day shifts, an on-call nurse
// around the clock, a device technician and the coordinating physician.
function ensureSlots() {
  const ins = db.prepare('INSERT OR IGNORE INTO slots VALUES (?,?,?,?,?,?,1)');
  const zones = { 'TUNIS-NORD': 'NUR-01', 'TUNIS-SUD': 'NUR-02', ARIANA: 'NUR-03' };
  const add = (staff, zone, type, start, minutes) => {
    if (start.getTime() < Date.now()) return;
    const s = start.toISOString();
    ins.run(`${staff}-${zone}-${s}`, staff, zone, type, s, new Date(start.getTime() + minutes * 60000).toISOString());
  };
  for (let d = 0; d < 7; d += 1) {
    const day = new Date(); day.setUTCHours(0, 0, 0, 0); day.setUTCDate(day.getUTCDate() + d);
    const at = (h) => new Date(day.getTime() + h * 3600000);
    for (const [zone, nurse] of Object.entries(zones)) {
      for (let h = 7; h <= 16; h += 1) add(nurse, zone, 'NURSE_VISIT', at(h), 45);
      for (let h = 0; h < 24; h += 1) if (d < 2) add('NUR-GARDE', zone, 'NURSE_VISIT', at(h + 0.5), 45);
      [8, 10, 13, 15].forEach((h) => add('TEC-01', zone, 'DEVICE_INSTALLATION', at(h), 90));
      [9, 14].forEach((h) => add('PHY-01', zone, 'PHYSICIAN_HOME_VISIT', at(h), 60));
    }
  }
}
ensureSlots();
setInterval(ensureSlots, 6 * 3600000).unref();

// ---------- helpers ----------
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const notFound = (what) => new HttpError(404, 'NOT_FOUND', `${what} not found`);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const bool = (row, ...keys) => { if (row) keys.forEach((k) => { row[k] = Boolean(row[k]); }); return row; };
const patientOr404 = (pid) => one('SELECT * FROM patients WHERE patientId = ?', pid) || (() => { throw notFound('Patient'); })();
function update(table, key, idValue, fields) {
  const cols = Object.keys(fields);
  if (cols.length) db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE ${key} = ?`).run(...cols.map((c) => fields[c]), idValue);
  return one(`SELECT * FROM ${table} WHERE ${key} = ?`, idValue);
}
function notify(patientId, audience, kind, text) {
  const n = { notificationId: id('NOT'), patientId, audience, kind, text, read: 0, createdAt: now() };
  db.prepare('INSERT INTO notifications VALUES (?,?,?,?,?,?,?)').run(...Object.values(n));
  return bool(n, 'read');
}
// ---------- access control ----------
// The gateway verifies the Keycloak token and forwards its claims in x-jwt-payload (it always
// overwrites that header). No header = internal call from the orchestrator on the private network.
const STAFF = ['NURSE', 'PHYSICIAN', 'ADMIN'];
function caller(req) {
  const raw = req.get('x-jwt-payload');
  if (!raw) return { internal: true, staff: true, admin: true };
  const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  const roles = c.realm_access?.roles || [];
  return { roles, staff: roles.some((x) => STAFF.includes(x)), admin: roles.includes('ADMIN'),
    insuredId: c.insuredId || null, user: c.preferred_username };
}
const forbidden = (msg) => new HttpError(403, 'FORBIDDEN', msg);
const requireStaff = (req) => { if (!req.who.staff) throw forbidden('Reserved to the care team'); };
const requireAdmin = (req) => { if (!req.who.admin) throw forbidden('Reserved to the ward administrator'); };
// Care team: every record. Patient: only records opened under their own CNAM insured ID.
function ownPatient(req, pid) {
  const p = patientOr404(pid);
  if (!req.who.staff && p.identifiantUnique !== req.who.insuredId) throw forbidden('This record belongs to another patient');
  return p;
}
const ownIds = (req) => all('SELECT patientId FROM patients WHERE identifiantUnique = ?', req.who.insuredId).map((x) => x.patientId);

const VISIT_FLOW = { REQUESTED: ['CONFIRMED', 'CANCELLED'], CONFIRMED: ['DONE', 'CANCELLED', 'MISSED'] };
const SUPPLY_FLOW = { REQUESTED: ['APPROVED', 'CANCELLED'], APPROVED: ['DELIVERED', 'CANCELLED'] };

// ---------- app ----------
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  req.cid = req.get('x-correlation-id') || req.get('x-request-id') || '-';
  res.on('finish', () => log(`${req.method} ${req.originalUrl}`, { status: res.statusCode, correlationId: req.cid }));
  next();
});
app.get('/health', (req, res) => res.json({ status: 'UP' }));
app.get('/api/v1/openapi.yaml', (req, res) => res.type('text/yaml').send(fs.readFileSync(SPEC, 'utf8')));
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(YAML.parse(fs.readFileSync(SPEC, 'utf8'))));
app.use(OpenApiValidator.middleware({ apiSpec: SPEC, validateRequests: true, validateResponses: false, validateSecurity: false }));

const r = express.Router();
r.use((req, res, next) => {
  try { req.who = caller(req); } catch { return res.status(401).json({ code: 'BAD_IDENTITY', message: 'Unreadable identity header' }); }
  next();
});

// Patients
r.get('/patients', (req, res) => {
  const { zone, status } = req.query;
  const mine = req.who.staff ? null : (req.who.insuredId || '-'); // a patient only lists their own records
  res.json(all(`SELECT * FROM patients WHERE (? IS NULL OR zone = ?) AND (? IS NULL OR status = ?)
      AND (? IS NULL OR identifiantUnique = ?) ORDER BY lastName, updatedAt DESC`,
  zone ?? null, zone ?? null, status ?? null, status ?? null, mine, mine));
});
r.get('/patients/:patientId', (req, res) => res.json(ownPatient(req, req.params.patientId)));
r.put('/patients/:patientId', (req, res) => {
  requireAdmin(req);
  const pid = req.params.patientId;
  const existing = one('SELECT * FROM patients WHERE patientId = ?', pid);
  const b = req.body;
  const row = { patientId: pid, identifiantUnique: b.identifiantUnique, firstName: b.firstName, lastName: b.lastName,
    birthDate: b.birthDate ?? null, phone: b.phone ?? null, address: b.address ?? null, zone: b.zone,
    preferredLanguage: b.preferredLanguage ?? 'fr', accessNotes: b.accessNotes ?? null, status: b.status ?? 'ACTIVE',
    createdAt: existing ? existing.createdAt : now(), updatedAt: now() };
  db.prepare('INSERT OR REPLACE INTO patients VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(row));
  res.status(existing ? 200 : 201).json(row);
});
r.patch('/patients/:patientId', (req, res) => {
  requireStaff(req); patientOr404(req.params.patientId);
  res.json(update('patients', 'patientId', req.params.patientId, { ...req.body, updatedAt: now() }));
});

// Caregivers
r.get('/patients/:patientId/caregivers', (req, res) => {
  ownPatient(req, req.params.patientId);
  res.json(all('SELECT * FROM caregivers WHERE patientId = ?', req.params.patientId).map((c) => bool(c, 'notifyOnAlerts')));
});
r.post('/patients/:patientId/caregivers', (req, res) => {
  ownPatient(req, req.params.patientId);
  const c = { caregiverId: id('CG'), patientId: req.params.patientId, name: req.body.name, relation: req.body.relation,
    phone: req.body.phone, notifyOnAlerts: req.body.notifyOnAlerts === false ? 0 : 1 };
  db.prepare('INSERT INTO caregivers VALUES (?,?,?,?,?,?)').run(...Object.values(c));
  res.status(201).json(bool(c, 'notifyOnAlerts'));
});
const caregiverOr404 = (req) => {
  const c = one('SELECT * FROM caregivers WHERE caregiverId = ?', req.params.caregiverId);
  if (!c) throw notFound('Caregiver');
  ownPatient(req, c.patientId);
};
r.patch('/caregivers/:caregiverId', (req, res) => {
  caregiverOr404(req);
  const f = { ...req.body }; if ('notifyOnAlerts' in f) f.notifyOnAlerts = f.notifyOnAlerts ? 1 : 0;
  res.json(bool(update('caregivers', 'caregiverId', req.params.caregiverId, f), 'notifyOnAlerts'));
});
r.delete('/caregivers/:caregiverId', (req, res) => {
  caregiverOr404(req);
  if (!db.prepare('DELETE FROM caregivers WHERE caregiverId = ?').run(req.params.caregiverId).changes) throw notFound('Caregiver');
  res.status(204).end();
});

// Visit slots
r.get('/visit-slots', (req, res) => {
  const q = req.query;
  const rows = all(`SELECT * FROM slots WHERE startAt >= COALESCE(?, ?) AND (? IS NULL OR startAt <= ?)
      AND (? IS NULL OR zone = ?) AND (? IS NULL OR type = ?) AND (? IS NULL OR staffId = ?) AND available = ?
      ORDER BY startAt LIMIT 200`,
  q.from ?? null, now(), q.to ?? null, q.to ?? null, q.zone ?? null, q.zone ?? null, q.type ?? null, q.type ?? null,
  q.staffId ?? null, q.staffId ?? null, q.available === false ? 0 : 1);
  res.json(rows.map((s) => bool(s, 'available')));
});
r.post('/visit-slots', (req, res) => {
  requireAdmin(req);
  const b = req.body;
  if (b.endAt <= b.startAt) throw new HttpError(422, 'INVALID_PERIOD', 'endAt must be after startAt');
  const s = { slotId: id('SLOT'), staffId: b.staffId, zone: b.zone, type: b.type, startAt: b.startAt, endAt: b.endAt, available: 1 };
  db.prepare('INSERT INTO slots VALUES (?,?,?,?,?,?,?)').run(...Object.values(s));
  res.status(201).json(bool(s, 'available'));
});
r.delete('/visit-slots/:slotId', (req, res) => {
  requireAdmin(req);
  const s = one('SELECT * FROM slots WHERE slotId = ?', req.params.slotId);
  if (!s) throw notFound('Slot');
  if (!s.available) throw new HttpError(409, 'SLOT_BOOKED', 'A booked slot cannot be withdrawn');
  db.prepare('DELETE FROM slots WHERE slotId = ?').run(s.slotId);
  res.status(204).end();
});

// Visits (appointments at home)
const takeSlot = (slotId, type, zone) => {
  const s = one('SELECT * FROM slots WHERE slotId = ?', slotId);
  if (!s) throw notFound('Slot');
  if (!s.available) throw new HttpError(409, 'SLOT_TAKEN', 'Slot already booked');
  if (s.type !== type) throw new HttpError(422, 'SLOT_TYPE', `Slot is for ${s.type}, not ${type}`);
  if (s.zone !== zone) throw new HttpError(422, 'SLOT_ZONE', `Slot is in ${s.zone}, patient lives in ${zone}`);
  db.prepare('UPDATE slots SET available = 0 WHERE slotId = ?').run(slotId);
  return s;
};
const releaseSlot = (slotId) => slotId && db.prepare('UPDATE slots SET available = 1 WHERE slotId = ?').run(slotId);

r.get('/visits', (req, res) => {
  const q = req.query;
  const mine = req.who.staff ? null : ownIds(req); // a patient only sees visits on their own records
  if (mine && q.patientId && !mine.includes(q.patientId)) throw forbidden('This record belongs to another patient');
  const rows = all(`SELECT * FROM visits WHERE (? IS NULL OR patientId = ?) AND (? IS NULL OR staffId = ?)
      AND (? IS NULL OR substr(scheduledAt, 1, 10) = ?) AND (? IS NULL OR status = ?) ORDER BY scheduledAt`,
  q.patientId ?? null, q.patientId ?? null, q.staffId ?? null, q.staffId ?? null, q.date ?? null, q.date ?? null,
  q.status ?? null, q.status ?? null);
  res.json(mine ? rows.filter((v) => mine.includes(v.patientId)) : rows);
});
r.post('/visits', (req, res) => {
  const key = req.get('Idempotency-Key');
  if (key) {
    const prev = one('SELECT * FROM idempotency WHERE key = ?', key);
    if (prev) return res.status(prev.status).set('Idempotent-Replay', 'true').json(JSON.parse(prev.body));
  }
  const b = req.body;
  const p = ownPatient(req, b.patientId);
  if (!req.who.staff && b.priority === 'URGENT') throw forbidden('Urgent visits are booked by the care team');
  if (p.status !== 'ACTIVE') throw new HttpError(422, 'PATIENT_INACTIVE', 'Patient is not active in the virtual ward');
  let slot = null; let staffId = b.staffId; let scheduledAt = b.scheduledAt || now();
  if (b.type === 'TELECONSULTATION') {
    if (!staffId) throw new HttpError(422, 'STAFF_REQUIRED', 'staffId is required for a teleconsultation');
  } else {
    if (!b.slotId) throw new HttpError(422, 'SLOT_REQUIRED', 'slotId is required for a home visit');
    slot = takeSlot(b.slotId, b.type, p.zone); staffId = slot.staffId; scheduledAt = slot.startAt;
  }
  const priority = b.priority || 'ROUTINE';
  const v = { visitId: id('VIS'), patientId: p.patientId, episodeId: b.episodeId ?? null, slotId: slot ? slot.slotId : null,
    staffId, type: b.type, priority, status: priority === 'URGENT' ? 'CONFIRMED' : 'REQUESTED', scheduledAt,
    authorizationNumber: b.authorizationNumber ?? null, notes: b.notes ?? null, createdAt: now(), updatedAt: now() };
  db.prepare('INSERT INTO visits VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(v));
  notify(p.patientId, 'PATIENT', 'VISIT_BOOKED', `${v.type} ${priority === 'URGENT' ? '(urgent) ' : ''}on ${scheduledAt.slice(0, 16).replace('T', ' ')} UTC`);
  if (key) db.prepare('INSERT INTO idempotency VALUES (?,?,?,?)').run(key, 201, JSON.stringify(v), now());
  res.status(201).location(`/api/v1/visits/${v.visitId}`).json(v);
});
const visitOr404 = (vid) => one('SELECT * FROM visits WHERE visitId = ?', vid) || (() => { throw notFound('Visit'); })();
function changeVisit(v, { status, slotId, notes }) {
  const f = { updatedAt: now() };
  if (status && status !== v.status) {
    if (!(VISIT_FLOW[v.status] || []).includes(status)) throw new HttpError(409, 'INVALID_TRANSITION', `${v.status} -> ${status} is not allowed`);
    f.status = status;
    if (status === 'CANCELLED') releaseSlot(v.slotId);
  }
  if (slotId && slotId !== v.slotId) {
    if (!VISIT_FLOW[v.status] || status === 'CANCELLED') throw new HttpError(409, 'INVALID_TRANSITION', 'Only open visits can be rescheduled');
    const s = takeSlot(slotId, v.type, patientOr404(v.patientId).zone);
    releaseSlot(v.slotId); Object.assign(f, { slotId, staffId: s.staffId, scheduledAt: s.startAt });
  }
  if (notes !== undefined) f.notes = notes;
  return update('visits', 'visitId', v.visitId, f);
}
const ownVisit = (req) => { const v = visitOr404(req.params.visitId); ownPatient(req, v.patientId); return v; };
r.get('/visits/:visitId', (req, res) => res.json(ownVisit(req)));
r.patch('/visits/:visitId', (req, res) => {
  const v = ownVisit(req);
  if (!req.who.staff && req.body.status && req.body.status !== 'CANCELLED') throw forbidden('A patient can only cancel or move a visit');
  res.json(changeVisit(v, req.body));
});
r.delete('/visits/:visitId', (req, res) => { changeVisit(ownVisit(req), { status: 'CANCELLED' }); res.status(204).end(); });

// Symptom check-ins
r.get('/patients/:patientId/symptom-reports', (req, res) => {
  ownPatient(req, req.params.patientId);
  res.json(all('SELECT * FROM symptom_reports WHERE patientId = ? ORDER BY createdAt DESC', req.params.patientId));
});
r.post('/patients/:patientId/symptom-reports', (req, res) => {
  ownPatient(req, req.params.patientId);
  const b = req.body;
  const s = { reportId: id('SYM'), patientId: req.params.patientId, date: now().slice(0, 10), breathlessness: b.breathlessness,
    swelling: b.swelling, fatigue: b.fatigue, comment: b.comment ?? null, createdAt: now() };
  db.prepare('INSERT INTO symptom_reports VALUES (?,?,?,?,?,?,?,?)').run(...Object.values(s));
  res.status(201).json(s);
});
const ownReport = (req) => {
  const s = one('SELECT * FROM symptom_reports WHERE reportId = ?', req.params.reportId);
  if (!s) throw notFound('Report');
  ownPatient(req, s.patientId);
};
r.patch('/symptom-reports/:reportId', (req, res) => {
  ownReport(req);
  res.json(update('symptom_reports', 'reportId', req.params.reportId, req.body));
});
r.delete('/symptom-reports/:reportId', (req, res) => {
  ownReport(req);
  if (!db.prepare('DELETE FROM symptom_reports WHERE reportId = ?').run(req.params.reportId).changes) throw notFound('Report');
  res.status(204).end();
});

// Supply requests
r.get('/patients/:patientId/supply-requests', (req, res) => {
  ownPatient(req, req.params.patientId);
  res.json(all('SELECT * FROM supply_requests WHERE patientId = ? ORDER BY createdAt DESC', req.params.patientId));
});
r.post('/patients/:patientId/supply-requests', (req, res) => {
  ownPatient(req, req.params.patientId);
  const s = { requestId: id('SUP'), patientId: req.params.patientId, item: req.body.item, quantity: req.body.quantity,
    status: 'REQUESTED', note: req.body.note ?? null, createdAt: now() };
  db.prepare('INSERT INTO supply_requests VALUES (?,?,?,?,?,?,?)').run(...Object.values(s));
  res.status(201).json(s);
});
const supplyOr404 = (rid) => one('SELECT * FROM supply_requests WHERE requestId = ?', rid) || (() => { throw notFound('Request'); })();
r.patch('/supply-requests/:requestId', (req, res) => {
  const s = supplyOr404(req.params.requestId);
  ownPatient(req, s.patientId);
  if (!req.who.staff && req.body.status !== 'CANCELLED') throw forbidden('Supplies are approved and delivered by the care team');
  if (!(SUPPLY_FLOW[s.status] || []).includes(req.body.status)) throw new HttpError(409, 'INVALID_TRANSITION', `${s.status} -> ${req.body.status} is not allowed`);
  res.json(update('supply_requests', 'requestId', s.requestId, { status: req.body.status }));
});
r.delete('/supply-requests/:requestId', (req, res) => {
  const s = supplyOr404(req.params.requestId);
  ownPatient(req, s.patientId);
  if (s.status !== 'REQUESTED') throw new HttpError(409, 'INVALID_TRANSITION', 'Only a pending request can be withdrawn');
  db.prepare('DELETE FROM supply_requests WHERE requestId = ?').run(s.requestId);
  res.status(204).end();
});

// Inbox
r.get('/patients/:patientId/notifications', (req, res) => {
  ownPatient(req, req.params.patientId);
  res.json(all('SELECT * FROM notifications WHERE patientId = ? ORDER BY createdAt DESC', req.params.patientId).map((n) => bool(n, 'read')));
});
r.post('/patients/:patientId/notifications', (req, res) => {
  requireStaff(req); patientOr404(req.params.patientId);
  res.status(201).json(notify(req.params.patientId, req.body.audience, req.body.kind, req.body.text));
});
r.patch('/notifications/:notificationId', (req, res) => {
  const n = one('SELECT * FROM notifications WHERE notificationId = ?', req.params.notificationId);
  if (!n) throw notFound('Notification');
  ownPatient(req, n.patientId);
  res.json(bool(update('notifications', 'notificationId', req.params.notificationId, { read: req.body.read ? 1 : 0 }), 'read'));
});

app.use('/api/v1', r);
// One error shape for validation errors (from the contract) and business errors.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.status || 500;
  if (status >= 500) log('error', { error: err.message, correlationId: req.cid });
  res.status(status).json({ code: err.code || (status === 400 ? 'VALIDATION' : status === 404 ? 'NOT_FOUND' : 'ERROR'), message: err.message });
});
app.listen(PORT, () => log(`REST API on :${PORT}/api/v1 (docs at /api/docs)`));
