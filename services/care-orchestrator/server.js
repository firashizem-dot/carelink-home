// S5 - Orchestrator (CDC Part A): the only service that calls the four others.
// WF-1 (admission) is started through this REST API; WF-2 (escalation) is started
// by alerts arriving on a gRPC stream from the telemetry hub.
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const OpenApiValidator = require('express-openapi-validator');
const { createClients } = require('./clients');
const { createEngine } = require('./workflows');

const C = (p) => path.join(__dirname, '../../contracts', p);
const cfg = {
  port: Number(process.env.PORT || 8084),
  legacyUrl: process.env.LEGACY_URL || 'http://localhost:8081/soap/legacy',
  portalUrl: process.env.PORTAL_URL || 'http://localhost:8082/api/v1',
  wardUrl: process.env.WARD_URL || 'http://localhost:8083/graphql',
  hubAddr: process.env.HUB_ADDR || 'localhost:50051',
  soapUser: process.env.SOAP_USER || 'orchestrator',
  soapPassword: process.env.SOAP_PASSWORD || 'orchestrator-demo',
  certSecret: process.env.CERT_SECRET || 'demo-his-signing-secret',
  wsdlPath: process.env.WSDL_PATH || C('wsdl/legacy-bridge.wsdl'),
  protoPath: process.env.PROTO_PATH || C('proto/telemetry.proto'),
  openapiPath: process.env.OPENAPI_PATH || C('openapi/care-orchestrator.yaml'),
};
const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'care-orchestrator', msg, ...extra }));

const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'orchestrator.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS workflows (workflowId TEXT PRIMARY KEY, type TEXT, status TEXT, input TEXT, result TEXT, flags TEXT,
  error TEXT, alertId TEXT, createdAt TEXT, updatedAt TEXT);
CREATE INDEX IF NOT EXISTS wf_alert ON workflows(alertId);
CREATE TABLE IF NOT EXISTS steps (workflowId TEXT, seq INTEGER, name TEXT, service TEXT, protocol TEXT, status TEXT,
  attempts INTEGER, startedAt TEXT, endedAt TEXT, detail TEXT, PRIMARY KEY (workflowId, seq));
`);
// A crash leaves RUNNING workflows behind: mark them so the monitor does not show them as live.
db.prepare("UPDATE workflows SET status = 'FAILED', error = 'interrupted by a restart' WHERE status = 'RUNNING'").run();

const view = (w) => w && {
  ...w, input: JSON.parse(w.input), result: JSON.parse(w.result), flags: JSON.parse(w.flags),
  steps: db.prepare('SELECT seq, name, service, protocol, status, attempts, startedAt, endedAt, detail FROM steps WHERE workflowId = ? ORDER BY seq').all(w.workflowId),
};

(async () => {
  const clients = await createClients(cfg);
  const engine = createEngine(db, clients, cfg, log);

  const app = express();
  app.use(express.json());
  app.get('/health', (req, res) => res.json({ status: 'UP' }));
  app.use(OpenApiValidator.middleware({ apiSpec: cfg.openapiPath, validateRequests: true, validateResponses: false, validateSecurity: false }));
  app.post('/orchestrator/v1/admissions', (req, res) => {
    const wf = engine.start('ADMISSION', req.body);
    log('admission requested', { workflowId: wf.id });
    engine.admission(wf); // runs in the background; the client reads GET /workflows/{id} to follow it
    res.status(202).location(`/orchestrator/v1/workflows/${wf.id}`).json(view(db.prepare('SELECT * FROM workflows WHERE workflowId = ?').get(wf.id)));
  });
  app.get('/orchestrator/v1/workflows', (req, res) => {
    const { type, status } = req.query; const limit = req.query.limit || 50;
    res.json(db.prepare(`SELECT * FROM workflows WHERE (? IS NULL OR type = ?) AND (? IS NULL OR status = ?)
      ORDER BY createdAt DESC LIMIT ?`).all(type ?? null, type ?? null, status ?? null, status ?? null, limit).map(view));
  });
  app.get('/orchestrator/v1/workflows/:workflowId', (req, res) => {
    const w = db.prepare('SELECT * FROM workflows WHERE workflowId = ?').get(req.params.workflowId);
    if (!w) return res.status(404).json({ code: 'NOT_FOUND', message: 'Workflow not found' });
    return res.json(view(w));
  });
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(err.status || 500).json({ code: err.status === 400 ? 'VALIDATION' : 'ERROR', message: err.message });
  });
  app.listen(cfg.port, () => log(`orchestrator API on :${cfg.port}/orchestrator/v1`));

  // WF-2 starts each time the telemetry hub pushes an alert on the gRPC stream
  clients.listenToAlerts((alert) => {
    log('alert received', { alertId: alert.alertId, severity: alert.severity, ruleId: alert.ruleId });
    engine.onAlert(alert);
  }, log);
})().catch((e) => { log('startup failed', { error: e.message }); process.exit(1); });
