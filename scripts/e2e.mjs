// End-to-end acceptance tests, run through the API gateway exactly like the web client and the devices.
//   node scripts/e2e.mjs            (gateway on localhost:8080, devices on localhost:9090)
//   node scripts/e2e.mjs --chaos    (also E2E-3 and E2E-7: stops/starts containers with docker compose)
// Env: BASE_URL, DEVICE_TARGET, TIME_SCALE (must match the hub, default 2880), STOP_CMD/START_CMD for --chaos.
// Every call carries a Keycloak token obtained through the gateway (demo users of keycloak/realm-homeward.json).
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const DEVICES = process.env.DEVICE_TARGET || 'localhost:9090';
const TIME_SCALE = Number(process.env.TIME_SCALE || 2880);
const CHAOS = process.argv.includes('--chaos');
const stop = (svc) => execSync((process.env.STOP_CMD || 'docker compose stop {svc}').replaceAll('{svc}', svc), { stdio: 'ignore' });
const start = (svc) => execSync((process.env.START_CMD || 'docker compose start {svc}').replaceAll('{svc}', svc), { stdio: 'ignore' });

const def = protoLoader.loadSync(new URL('../contracts/proto/telemetry.proto', import.meta.url).pathname,
  { longs: Number, enums: String, defaults: true, oneofs: true });
const hub = new (grpc.loadPackageDefinition(def).homeward.telemetry.v1.TelemetryHub)(DEVICES, grpc.credentials.createInsecure());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(username, password) { // direct grant on the public client, like the web client's sign-in form
  const r = await fetch(`${BASE}/auth/realms/homeward/protocol/openid-connect/token`, { method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'homeward-web', username, password }) });
  if (!r.ok) throw new Error(`login ${username}: HTTP ${r.status}`);
  return (await r.json()).access_token;
}
const ADMIN = await login('admin.ward', 'admin123');
async function http(method, path, body, token = ADMIN, extra = {}) {
  const headers = { 'content-type': 'application/json', ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(BASE + path, { method, headers, body: body && JSON.stringify(body) });
  const t = await r.text();
  let parsed = null; try { parsed = t ? JSON.parse(t) : null; } catch { parsed = t; }
  return { status: r.status, body: parsed };
}
async function gql(query, variables = {}) { return (await http('POST', '/graphql', { query, variables })).body.data; }
async function waitFor(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await sleep(500); }
}
const finished = (w) => w && w.status !== 'RUNNING';
const workflow = async (id) => (await http('GET', `/orchestrator/v1/workflows/${id}`)).body;
async function admit(body) {
  const r = await http('POST', '/orchestrator/v1/admissions', body);
  return waitFor(async () => { const w = await workflow(r.body.workflowId); return finished(w) && w; }, 40000);
}
function stream(patientId, metric, points) { // client-streaming upload with explicit simulated timestamps
  return new Promise((resolve, reject) => {
    const call = hub.StreamReadings((err, sum) => (err ? reject(err) : resolve(sum)));
    points.forEach(([value, measuredAtMs]) => call.write({ deviceId: `e2e-${metric}`, patientId, metric, value, measuredAtMs }));
    call.end();
  });
}
const escalationFor = (patientId, ruleId, since) => async () => {
  const list = (await http('GET', '/orchestrator/v1/workflows?type=ESCALATION&limit=100')).body;
  return list.find((w) => w.input.patientId === patientId && w.input.ruleId === ruleId && w.createdAt >= since && finished(w));
};

const results = [];
async function test(id, name, fn) {
  const t0 = Date.now();
  try { const note = await fn(); results.push([id, true]); console.log(`PASS ${id} ${name}${note ? ` (${note})` : ''} ${((Date.now() - t0) / 1000).toFixed(1)}s`); }
  catch (e) { results.push([id, false]); console.log(`FAIL ${id} ${name}: ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

let hf;
await test('E2E-1', 'admission, happy path (heart failure, APCI recognized)', async () => {
  const w = await admit({ identifiantUnique: '1000000001', numeroSejour: 'HIS-2026-000101', condition: 'HEART_FAILURE', zone: 'TUNIS-NORD',
    caregiver: { name: 'Leila', relation: 'daughter', phone: '+216 20 000 001' } });
  assert(w.status === 'COMPLETED', `status ${w.status} ${w.error}`);
  hf = w.result;
  const p = await http('GET', `/api/v1/patients/${hf.patientId}`);
  const e = await gql('query($p: ID!) { episodeByPatient(patientId: $p) { status carePlan { monitoringRules { ruleId } } } }', { p: hf.patientId });
  assert(p.body.status === 'ACTIVE' && e.episodeByPatient.status === 'ACTIVE', 'patient or episode not active');
  assert(hf.visits.length === 3, 'expected installation + 2 nurse visits');
  return `${w.steps.length} steps over SOAP, REST, GraphQL, gRPC`;
});
await test('E2E-2', 'admission refused by the insurance fund', async () => {
  const w = await admit({ identifiantUnique: '1000000004', numeroSejour: 'HIS-2026-000104', condition: 'HEART_FAILURE', zone: 'ARIANA' });
  assert(w.status === 'REJECTED', `status ${w.status}`);
  assert(!w.steps.some((s) => s.protocol !== 'SOAP'), 'nothing may be created outside the legacy system');
  return w.error;
});
if (CHAOS) {
  await test('E2E-3', 'admission fails at the gRPC step and is compensated', async () => {
    try {
      stop('telemetry-hub');
      const w = await admit({ identifiantUnique: '1000000003', numeroSejour: 'HIS-2026-000103', condition: 'COPD', zone: 'TUNIS-SUD' });
      assert(w.status === 'FAILED', `status ${w.status}`);
      const undone = w.steps.filter((s) => s.status === 'COMPENSATED').map((s) => s.name);
      assert(undone.length >= 3, `compensations: ${undone.join(', ')}`);
      return undone.join(' -> ');
    } finally { start('telemetry-hub'); await sleep(3000); }
  });
}
await test('E2E-4', 'heart failure: +2 kg in 3 days -> URGENT escalation', async () => {
  const since = new Date().toISOString(); const t0 = Date.now();
  await stream(hf.patientId, 'BODY_WEIGHT', [[78, t0], [78.6, t0 + 864e5], [79.4, t0 + 2 * 864e5], [80.3, t0 + 2.5 * 864e5]]);
  const w = await waitFor(escalationFor(hf.patientId, 'HF-WEIGHT-TREND', since));
  const acts = w.result.actions || [];
  assert(acts.find((a) => a.type === 'BOOK_URGENT_VISIT' && a.status === 'DONE'), `actions ${JSON.stringify(acts)}`);
  const visit = await http('GET', `/api/v1/visits/${acts.find((a) => a.type === 'BOOK_URGENT_VISIT').reference}`);
  assert(visit.body.priority === 'URGENT', 'urgent visit not found in the portal');
  return `case ${w.result.caseId}, visit ${visit.body.visitId} ${visit.body.staffId}`;
});
await test('E2E-8', 'the same problem alerts again -> joins the open case, no second visit', async () => {
  await sleep(Number(process.env.ALERT_COOLDOWN_SECONDS || 20) * 1000 + 1500);
  const since = new Date().toISOString(); const t0 = Date.now() + 2.6 * 864e5;
  await stream(hf.patientId, 'BODY_WEIGHT', [[81, t0], [81.3, t0 + 3600e3]]);
  const w = await waitFor(escalationFor(hf.patientId, 'HF-WEIGHT-TREND', since));
  assert(w.result.attachedToExistingCase === true, `not attached: ${JSON.stringify(w.result)}`);
  const urgent = (await http('GET', `/api/v1/visits?patientId=${hf.patientId}`)).body.filter((v) => v.priority === 'URGENT');
  assert(urgent.length === 1, `${urgent.length} urgent visits`);
  return `joined ${w.result.caseId}`;
});
await test('E2E-5', 'diabetes: glucose below 54 mg/dL -> CRITICAL escalation', async () => {
  const w1 = await admit({ identifiantUnique: '1000000002', numeroSejour: 'HIS-2026-000102', condition: 'DIABETES', zone: 'ARIANA' });
  assert(w1.status === 'COMPLETED', `admission ${w1.status}`);
  const diab = w1.result;
  const since = new Date().toISOString(); const t0 = Date.now();
  await stream(diab.patientId, 'GLUCOSE', [[130, t0], [95, t0 + 3600e3], [50, t0 + 2 * 3600e3]]);
  const w = await waitFor(escalationFor(diab.patientId, 'DIAB-HYPO-SEVERE', since));
  const types = (w.result.actions || []).filter((a) => a.status === 'DONE').map((a) => a.type);
  assert(types.includes('REQUEST_READMISSION') && types.includes('TELECONSULTATION_NOW'), `actions ${types}`);
  const e = await gql('query($p: ID!) { episodeByPatient(patientId: $p) { status riskLevel } }', { p: diab.patientId });
  assert(e.episodeByPatient.status === 'ESCALATED', `episode ${e.episodeByPatient.status}`);
  return types.join(', ');
});
await test('E2E-6', 'device silent for 24 simulated hours -> WATCH and a check-in request', async () => {
  // A fresh patient with no open case, so the WATCH branch runs instead of joining a case.
  const w1 = await admit({ identifiantUnique: '1000000002', numeroSejour: 'HIS-2026-000102', condition: 'DIABETES', zone: 'TUNIS-NORD' });
  assert(w1.status === 'COMPLETED', `admission ${w1.status}`);
  const pid = w1.result.patientId; const since = new Date().toISOString();
  await stream(pid, 'GLUCOSE', [[120, Date.now()]]); // one reading starts the missing-data clock
  const w = await waitFor(escalationFor(pid, 'ALL-MISSING-24H', since), (86400 / TIME_SCALE) * 1000 + 20000);
  assert((w.result.actions || []).some((a) => a.type === 'REQUEST_CHECKIN' && a.status === 'DONE'), JSON.stringify(w.result));
  const inbox = (await http('GET', `/api/v1/patients/${pid}/notifications`)).body;
  assert(inbox.some((n) => n.kind === 'CHECKIN_REQUEST'), 'no check-in request in the patient inbox');
  return `case ${w.result.caseId}, check-in requested`;
});
if (CHAOS) {
  await test('E2E-7', 'legacy system down during an URGENT alert -> visit still booked, case flagged', async () => {
    const w0 = await admit({ identifiantUnique: '1000000001', numeroSejour: 'HIS-2026-000101', condition: 'HEART_FAILURE', zone: 'TUNIS-SUD' });
    try {
      stop('legacy-bridge');
      const since = new Date().toISOString(); const t0 = Date.now();
      await stream(w0.result.patientId, 'BODY_WEIGHT', [[78, t0], [80.5, t0 + 2 * 864e5]]);
      const w = await waitFor(escalationFor(w0.result.patientId, 'HF-WEIGHT-TREND', since));
      assert(w.status === 'COMPLETED_WITH_FLAGS' && w.result.actions.find((a) => a.type === 'BOOK_URGENT_VISIT' && a.status === 'DONE'), JSON.stringify(w.flags));
      return w.flags.join('; ');
    } finally { start('legacy-bridge'); }
  });
}

await test('E2E-9', 'access rules: tokens, roles and own-record checks', async () => {
  const pat = await login('patient.bensalah', 'patient123');
  const nurse = await login('nurse.hamdi', 'nurse123');
  const other = (await http('GET', '/api/v1/patients')).body.find((p) => p.identifiantUnique !== '1000000001');
  const own = (await http('GET', '/api/v1/patients', null, pat)).body;
  const forged = Buffer.from(JSON.stringify({ realm_access: { roles: ['ADMIN'] } })).toString('base64url');
  const checks = [
    ['no token -> 401', (await http('GET', '/api/v1/patients', null, null)).status === 401],
    ['patient lists only own records', own.length > 0 && own.every((p) => p.identifiantUnique === '1000000001')],
    ["patient -> another patient's record 403", (await http('GET', `/api/v1/patients/${other.patientId}`, null, pat)).status === 403],
    ['patient -> forged admin header still 403', (await http('GET', `/api/v1/patients/${other.patientId}`, null, pat, { 'x-jwt-payload': forged })).status === 403],
    ['patient -> ward board (GraphQL) 403', (await http('POST', '/graphql', { query: '{ wardStats { activeEpisodes } }' }, pat)).status === 403],
    ['patient -> workflows 403', (await http('GET', '/orchestrator/v1/workflows', null, pat)).status === 403],
    ['nurse -> ward board 200', (await http('POST', '/graphql', { query: '{ wardStats { activeEpisodes } }' }, nurse)).status === 200],
    ['nurse -> admissions 403', (await http('POST', '/orchestrator/v1/admissions', {}, nurse)).status === 403],
    ['patient -> urgent visit 403', (await http('POST', '/api/v1/visits', { patientId: own[0].patientId, type: 'TELECONSULTATION', staffId: 'PHY-01', priority: 'URGENT' }, pat)).status === 403],
  ];
  const bad = checks.filter(([, ok]) => !ok).map(([n]) => n);
  assert(!bad.length, bad.join(', '));
  return `${checks.length} checks`;
});

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} scenarios passed${CHAOS ? '' : ' (run with --chaos for E2E-3 and E2E-7)'}`);
process.exit(failed ? 1 : 0);
