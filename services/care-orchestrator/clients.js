// Protocol adapters: one small client per protocol, all driven by the shared contracts.
// The workflows never see XML, JSON-over-HTTP or protobuf details: they call
// legacy(), rest(), gql() and hub(), which add timeouts, the correlation ID and
// a uniform error (ServiceError) that says whether a retry makes sense.
const soap = require('soap');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

const NS = 'http://homeward.tn/legacy/v1';
const LEGACY_BUSINESS_FAULTS = ['AssureInconnu', 'AccordInexistant', 'DocumentIndisponible', 'DemandeInvalide', 'NonAutorise'];

class ServiceError extends Error {
  constructor(service, message, { retryable = true, business = false, code } = {}) {
    super(`${service}: ${message}`);
    Object.assign(this, { service, retryable, business, code });
  }
}

async function createClients(cfg) {
  // SOAP: client generated at runtime from the WSDL; WS-Security UsernameToken on every call.
  const soapClient = await soap.createClientAsync(cfg.wsdlPath, { endpoint: cfg.legacyUrl });
  soapClient.setSecurity(new soap.WSSecurity(cfg.soapUser, cfg.soapPassword, { passwordType: 'PasswordText', hasTimeStamp: false }));
  async function legacy(operation, args, cid) {
    soapClient.clearSoapHeaders();
    soapClient.addSoapHeader({ CorrelationId: cid }, '', 'hw', NS);
    try {
      const [result] = await soapClient[`${operation}Async`](args, { timeout: 5000 });
      return result;
    } catch (e) {
      const f = e.root && e.root.Envelope && e.root.Envelope.Body && e.root.Envelope.Body.Fault;
      const lf = f && f.detail && f.detail.LegacyFault;
      if (lf) throw new ServiceError('legacy-bridge', `${lf.code}: ${lf.message}`, { retryable: !LEGACY_BUSINESS_FAULTS.includes(lf.code), business: true, code: lf.code });
      throw new ServiceError('legacy-bridge', e.message);
    }
  }

  // REST: plain fetch with a timeout; 4xx are business errors, 5xx and network errors are retryable.
  async function rest(method, path, body, cid, headers = {}) {
    let res;
    try {
      res = await fetch(cfg.portalUrl + path, {
        method, signal: AbortSignal.timeout(4000),
        headers: { 'content-type': 'application/json', 'x-correlation-id': cid, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) { throw new ServiceError('homecare-portal', e.message); }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ServiceError('homecare-portal', `${res.status} ${data && data.message}`, { retryable: res.status >= 500, business: res.status < 500, code: data && data.code });
    return data;
  }

  // GraphQL: one POST per document; GraphQL errors are business errors (the server answered).
  async function gql(query, variables, cid) {
    let res;
    try {
      res = await fetch(cfg.wardUrl, { method: 'POST', signal: AbortSignal.timeout(4000),
        headers: { 'content-type': 'application/json', 'x-correlation-id': cid }, body: JSON.stringify({ query, variables }) });
    } catch (e) { throw new ServiceError('virtual-ward', e.message); }
    if (res.status >= 500) throw new ServiceError('virtual-ward', `HTTP ${res.status}`);
    const out = await res.json();
    if (out.errors && out.errors.length) throw new ServiceError('virtual-ward', out.errors.map((x) => x.message).join('; '), { retryable: false, business: true });
    return out.data;
  }

  // gRPC: stub built at runtime from the .proto; deadline + correlation ID in metadata.
  const def = protoLoader.loadSync(cfg.protoPath, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  const { TelemetryHub } = grpc.loadPackageDefinition(def).homeward.telemetry.v1;
  const stub = new TelemetryHub(cfg.hubAddr, grpc.credentials.createInsecure());
  const meta = (cid) => { const m = new grpc.Metadata(); m.add('x-correlation-id', cid); return m; };
  function hub(method, request, cid) {
    return new Promise((resolve, reject) => {
      stub[method](request, meta(cid), { deadline: Date.now() + 4000 }, (err, res) => {
        if (!err) return resolve(res);
        const retryable = [grpc.status.UNAVAILABLE, grpc.status.DEADLINE_EXCEEDED, grpc.status.INTERNAL].includes(err.code);
        return reject(new ServiceError('telemetry-hub', err.details || err.message, { retryable, business: !retryable }));
      });
    });
  }
  // Long-lived server stream that triggers WF-2; reconnects and replays unacknowledged alerts.
  function onAlerts(handler, logFn) {
    const connect = () => {
      const call = stub.SubscribeAlerts({ includeUnacknowledged: true, severities: [] }, meta('alert-stream'));
      let retrying = false;
      const retry = (e) => {
        if (retrying) return;
        retrying = true;
        logFn('alert stream lost, reconnecting', { error: e ? e.details || e.message : 'stream ended' });
        setTimeout(connect, 2000);
      };
      call.on('data', handler);
      call.on('error', retry);
      call.on('end', () => retry());
    };
    connect();
  }

  return { legacy, rest, gql, hub, onAlerts };
}

module.exports = { createClients, ServiceError };
