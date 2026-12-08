// S4 - Telemetry & Early-Warning Hub (gRPC). Ingests home-kit readings, evaluates
// each patient's rules as readings arrive, and streams alerts and live vitals.
// Contract-first: the .proto is loaded at runtime (no generated stubs).
// Uses all four gRPC call types: unary, client streaming, server streaming, bidirectional.
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

const PORT = Number(process.env.PORT || 50051);
const HEALTH_PORT = Number(process.env.HEALTH_PORT || 8085);
const PROTO = process.env.PROTO_PATH || path.join(__dirname, '../../contracts/proto/telemetry.proto');
const TIME_SCALE = Number(process.env.TIME_SCALE || 1); // simulated seconds per wall-clock second
const COOLDOWN_MS = Number(process.env.ALERT_COOLDOWN_SECONDS || 30) * 1000; // wall clock, per patient and rule
const HISTORY_MS = 4 * 86400 * 1000; // event-time history kept for windows
const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'telemetry-hub', msg, ...extra }));

const def = protoLoader.loadSync(PROTO, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
const { TelemetryHub } = grpc.loadPackageDefinition(def).homeward.telemetry.v1;
const UNITS = { HEART_RATE: '/min', SPO2: '%', SYSTOLIC_BP: 'mm[Hg]', DIASTOLIC_BP: 'mm[Hg]', BODY_WEIGHT: 'kg', GLUCOSE: 'mg/dL', RESPIRATORY_RATE: '/min' };

// ---------- state: profiles and alerts persisted, readings kept in memory ----------
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'telemetry.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS profiles (patientId TEXT PRIMARY KEY, profile TEXT, active INTEGER, updatedAt TEXT);
CREATE TABLE IF NOT EXISTS alerts (alertId TEXT PRIMARY KEY, patientId TEXT, episodeId TEXT, zone TEXT, ruleId TEXT,
  metric TEXT, severity TEXT, observedValue REAL, message TEXT, raisedAtMs INTEGER, status TEXT, caseId TEXT);
`);
const profiles = new Map(db.prepare('SELECT * FROM profiles WHERE active = 1').all().map((r) => [r.patientId, JSON.parse(r.profile)]));
const history = new Map();      // patientId|metric -> [{ t, v }] (event time)
const latest = new Map();       // patientId -> Map(metric -> Reading)
const lastSeenWall = new Map(); // patientId -> wall ms of the last reading (a kit that never sent is 'not installed', not 'silent')
const lastRaised = new Map();   // patientId|ruleId -> wall ms
const alertSubs = new Set();    // { call, f }
const watchers = new Map();     // patientId -> Set(call)
const sessions = new Map();     // patientId -> bidi call

const toAlert = (r) => r && { ...r, caseId: r.caseId || '' };
const matches = (a, f) => (!f.severities.length || f.severities.includes(a.severity)) && (!f.zone || f.zone === a.zone)
  && (!f.patientId || f.patientId === a.patientId);

function raise(p, rule, value) {
  const key = `${p.patientId}|${rule.ruleId}`;
  const pending = db.prepare("SELECT 1 FROM alerts WHERE patientId = ? AND ruleId = ? AND status = 'NEW'").get(p.patientId, rule.ruleId);
  if (pending || Date.now() - (lastRaised.get(key) || 0) < COOLDOWN_MS) return 0; // de-duplication at the source
  lastRaised.set(key, Date.now());
  const a = { alertId: crypto.randomUUID(), patientId: p.patientId, episodeId: p.episodeId, zone: p.zone, ruleId: rule.ruleId,
    metric: rule.type === 'MISSING_DATA' ? 'METRIC_UNSPECIFIED' : rule.metric, severity: rule.severity,
    observedValue: Math.round(value * 10) / 10, message: rule.description, raisedAtMs: Date.now(), status: 'NEW', caseId: '' };
  db.prepare('INSERT INTO alerts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(a));
  log('alert raised', { alertId: a.alertId, ruleId: a.ruleId, severity: a.severity, value: a.observedValue });
  alertSubs.forEach((s) => matches(a, s.f) && s.call.write(a));
  return 1;
}

// Evaluate the patient's rules for the metric of a new reading.
function evaluate(p, r) {
  const pts = history.get(`${p.patientId}|${r.metric}`);
  const t = r.measuredAtMs;
  let raised = 0;
  for (const rule of p.rules.filter((x) => x.metric === r.metric)) {
    const w = rule.windowSeconds * 1000;
    const below = (v) => v < rule.threshold; const above = (v) => v > rule.threshold;
    // A run is sustained when every reading since the run started breaks the threshold for at least the window.
    const sustained = (cmp) => {
      let start = null;
      for (let i = pts.length - 1; i >= 0 && cmp(pts[i].v); i -= 1) start = pts[i].t;
      return start !== null && t - start >= w;
    };
    let hit = false;
    if (rule.type === 'THRESHOLD_BELOW') hit = below(r.value);
    else if (rule.type === 'THRESHOLD_ABOVE') hit = above(r.value);
    else if (rule.type === 'SUSTAINED_BELOW') hit = sustained(below);
    else if (rule.type === 'SUSTAINED_ABOVE') hit = sustained(above);
    else if (rule.type === 'TREND_RISE') hit = r.value - Math.min(...pts.filter((x) => x.t >= t - w).map((x) => x.v)) >= rule.threshold;
    if (hit) raised += raise(p, rule, r.value);
  }
  return raised;
}

// Missing data is about silence, so it is checked on a timer (scaled to simulated time).
setInterval(() => {
  profiles.forEach((p) => lastSeenWall.has(p.patientId) && p.rules.filter((x) => x.type === 'MISSING_DATA').forEach((rule) => {
    const silentSimSeconds = ((Date.now() - lastSeenWall.get(p.patientId)) / 1000) * TIME_SCALE;
    if (silentSimSeconds >= rule.windowSeconds) raise(p, rule, silentSimSeconds / 3600);
  }));
}, 2000).unref();

function ingest(r) {
  const p = profiles.get(r.patientId);
  if (!p || r.metric === 'METRIC_UNSPECIFIED') return { ok: false, alerts: 0 };
  const reading = { ...r, unit: r.unit || UNITS[r.metric], measuredAtMs: r.measuredAtMs || Date.now() };
  const key = `${r.patientId}|${r.metric}`;
  const pts = (history.get(key) || []).filter((x) => x.t >= reading.measuredAtMs - HISTORY_MS);
  pts.push({ t: reading.measuredAtMs, v: reading.value });
  history.set(key, pts);
  if (!latest.has(r.patientId)) latest.set(r.patientId, new Map());
  latest.get(r.patientId).set(r.metric, reading);
  lastSeenWall.set(r.patientId, Date.now());
  (watchers.get(r.patientId) || new Set()).forEach((call) => call.write(reading));
  return { ok: true, alerts: evaluate(p, reading) };
}

// ---------- access control ----------
// Browser calls arrive through the gateway, which verified the Keycloak token and forwards its claims
// in x-jwt-payload. No header = internal call (orchestrator on the private network, or a device kit:
// the gateway only lets devices call StreamReadings and DeviceSession).
const STAFF = ['NURSE', 'PHYSICIAN', 'ADMIN'];
function caller(call) {
  const raw = call.metadata.get('x-jwt-payload')[0];
  if (!raw) return { internal: true };
  const c = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
  const roles = c.realm_access?.roles || [];
  return { roles, staff: roles.some((x) => STAFF.includes(x)), admin: roles.includes('ADMIN'), insuredId: c.insuredId };
}
const DENIED = (details) => ({ code: grpc.status.PERMISSION_DENIED, details });
// Returns an error for the call, or null when allowed.
function check(call, need, patientId) {
  let who;
  try { who = caller(call); } catch { return { code: grpc.status.UNAUTHENTICATED, details: 'unreadable identity' }; }
  if (who.internal || who.admin) return null;
  if (need === 'admin') return DENIED('reserved to the ward administrator');
  if (who.staff) return null;
  if (need === 'staff') return DENIED('reserved to the care team');
  const p = profiles.get(patientId); // need === 'own': a patient reads only their own vitals
  return p && p.insuredId && p.insuredId === who.insuredId ? null : DENIED('these vitals belong to another patient');
}
const refuse = (call, err) => { call.emit('error', err); };

const unregisterOnClose = (call, fn) => { call.on('cancelled', fn); call.on('close', fn); call.on('error', fn); };
const cid = (call) => (call.metadata.get('x-correlation-id')[0] || '-');

// ---------- service implementation ----------
const impl = {
  StreamReadings(call, cb) {
    const s = { accepted: 0, rejected: 0, alertsRaised: 0 };
    call.on('data', (r) => { const x = ingest(r); s[x.ok ? 'accepted' : 'rejected'] += 1; s.alertsRaised += x.alerts; });
    call.on('end', () => cb(null, s));
    call.on('error', () => {});
  },
  DeviceSession(call) {
    let patientId = null;
    call.on('data', (m) => {
      if (m.hello) {
        patientId = m.hello.patientId;
        sessions.set(patientId, call);
        const p = profiles.get(patientId);
        call.write({ notice: { text: p ? `Monitoring active (${p.rules.length} rules)` : 'No active profile: readings will be rejected' } });
        if (p) call.write({ setSampling: { samplingSeconds: p.samplingSeconds, reason: 'initial profile' } });
      } else if (m.reading) ingest(m.reading);
    });
    const done = () => { if (patientId && sessions.get(patientId) === call) sessions.delete(patientId); };
    call.on('end', () => { done(); call.end(); });
    unregisterOnClose(call, done);
  },
  WatchVitals(call) {
    const pid = call.request.patientId;
    const err = check(call, 'own', pid);
    if (err) return refuse(call, err);
    if (!watchers.has(pid)) watchers.set(pid, new Set());
    watchers.get(pid).add(call);
    (latest.get(pid) || new Map()).forEach((r) => call.write(r));
    unregisterOnClose(call, () => watchers.get(pid) && watchers.get(pid).delete(call));
  },
  SubscribeAlerts(call) {
    const err = check(call, 'staff');
    if (err) return refuse(call, err);
    const sub = { call, f: call.request };
    if (sub.f.includeUnacknowledged) {
      db.prepare("SELECT * FROM alerts WHERE status = 'NEW' ORDER BY raisedAtMs").all().map(toAlert)
        .filter((a) => matches(a, sub.f)).forEach((a) => call.write(a));
    }
    alertSubs.add(sub);
    log('alert subscriber connected', { subscribers: alertSubs.size, correlationId: cid(call) });
    unregisterOnClose(call, () => alertSubs.delete(sub));
  },
  UpsertMonitoringProfile(call, cb) {
    const p = call.request;
    const denied = check(call, 'admin');
    if (denied) return cb(denied);
    if (!p.patientId || !p.rules.length) return cb({ code: grpc.status.INVALID_ARGUMENT, details: 'patient_id and at least one rule are required' });
    const prev = profiles.get(p.patientId);
    if (!p.insuredId && prev) p.insuredId = prev.insuredId; // an intensified profile keeps the owner
    profiles.set(p.patientId, p);
    db.prepare('INSERT OR REPLACE INTO profiles VALUES (?,?,1,?)').run(p.patientId, JSON.stringify(p), new Date().toISOString());
    const session = sessions.get(p.patientId);
    if (session && (!prev || prev.samplingSeconds !== p.samplingSeconds)) {
      session.write({ setSampling: { samplingSeconds: p.samplingSeconds, reason: 'monitoring profile updated' } });
    }
    log('profile upserted', { patientId: p.patientId, rules: p.rules.length, samplingSeconds: p.samplingSeconds, correlationId: cid(call) });
    cb(null, { patientId: p.patientId, active: true, ruleCount: p.rules.length, message: prev ? 'replaced' : 'created' });
  },
  DeactivateMonitoringProfile(call, cb) {
    const denied = check(call, 'admin');
    if (denied) return cb(denied);
    const pid = call.request.patientId;
    const had = profiles.delete(pid);
    db.prepare('UPDATE profiles SET active = 0, updatedAt = ? WHERE patientId = ?').run(new Date().toISOString(), pid);
    log('profile deactivated', { patientId: pid, correlationId: cid(call) });
    cb(null, { patientId: pid, active: false, ruleCount: 0, message: had ? 'deactivated' : 'no active profile' });
  },
  AcknowledgeAlert(call, cb) {
    const denied = check(call, 'staff');
    if (denied) return cb(denied);
    const { alertId, caseId, actor, handled } = call.request;
    const a = db.prepare('SELECT * FROM alerts WHERE alertId = ?').get(alertId);
    if (!a) return cb({ code: grpc.status.NOT_FOUND, details: `alert ${alertId} not found` });
    db.prepare('UPDATE alerts SET status = ?, caseId = COALESCE(NULLIF(?, \'\'), caseId) WHERE alertId = ?')
      .run(handled ? 'HANDLED' : 'ACKNOWLEDGED', caseId || '', alertId);
    log('alert acknowledged', { alertId, caseId, actor, handled });
    cb(null, toAlert(db.prepare('SELECT * FROM alerts WHERE alertId = ?').get(alertId)));
  },
  GetLatestReadings(call, cb) {
    const pid = call.request.patientId;
    const denied = check(call, 'own', pid);
    if (denied) return cb(denied);
    cb(null, { patientId: pid, latest: [...(latest.get(pid) || new Map()).values()], lastSeenMs: lastSeenWall.get(pid) || 0 });
  },
};

const server = new grpc.Server();
server.addService(TelemetryHub.service, impl);
server.bindAsync(`0.0.0.0:${PORT}`, grpc.ServerCredentials.createInsecure(), (err) => {
  if (err) throw err;
  log(`gRPC on :${PORT} (TIME_SCALE=${TIME_SCALE}, ${profiles.size} active profiles restored)`);
});
http.createServer((req, res) => res.end(JSON.stringify({ status: 'UP', profiles: profiles.size, subscribers: alertSubs.size })))
  .listen(HEALTH_PORT);
