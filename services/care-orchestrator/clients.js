// One small function per protocol. The workflows call these functions and never
// deal with XML, HTTP or protobuf details themselves.
const soap = require('soap');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

async function createClients(cfg) {
  // ---------- SOAP (legacy-bridge) ----------
  // The SOAP client is built from the WSDL file. Every call carries a WS-Security username/password.
  const soapClient = await soap.createClientAsync(cfg.wsdlPath, { endpoint: cfg.legacyUrl });
  soapClient.setSecurity(new soap.WSSecurity(cfg.soapUser, cfg.soapPassword, { passwordType: 'PasswordText', hasTimeStamp: false }));

  async function callSoap(operation, args) {
    try {
      const [result] = await soapClient[operation + 'Async'](args, { timeout: 5000 });
      return result;
    } catch (error) {
      // A SOAP fault from the service has a readable message in detail.LegacyFault
      const fault = error.root?.Envelope?.Body?.Fault?.detail?.LegacyFault;
      throw new Error('SOAP ' + operation + ': ' + (fault ? fault.message : error.message));
    }
  }

  // ---------- REST (homecare-portal) ----------
  async function callRest(method, path, body) {
    const response = await fetch(cfg.portalUrl + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) {
      throw new Error('REST ' + method + ' ' + path + ': ' + response.status + ' ' + (data && data.message));
    }
    return data;
  }

  // ---------- GraphQL (virtual-ward) ----------
  async function callGraphql(query, variables) {
    const response = await fetch(cfg.wardUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const result = await response.json();
    if (result.errors && result.errors.length > 0) {
      throw new Error('GraphQL: ' + result.errors[0].message);
    }
    return result.data;
  }

  // ---------- gRPC (telemetry-hub) ----------
  // The gRPC client is built from the .proto file.
  const definition = protoLoader.loadSync(cfg.protoPath, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  const { TelemetryHub } = grpc.loadPackageDefinition(definition).homeward.telemetry.v1;
  const hub = new TelemetryHub(cfg.hubAddr, grpc.credentials.createInsecure());

  function callGrpc(method, request) {
    return new Promise((resolve, reject) => {
      hub[method](request, { deadline: Date.now() + 4000 }, (error, response) => {
        if (error) reject(new Error('gRPC ' + method + ': ' + (error.details || error.message)));
        else resolve(response);
      });
    });
  }

  // Server streaming: the hub pushes every new alert to us. If the stream breaks, reconnect after 2 s.
  function listenToAlerts(onAlert, log) {
    function connect() {
      const stream = hub.SubscribeAlerts({ includeUnacknowledged: true, severities: [] });
      let reconnecting = false;
      function reconnect() {
        if (reconnecting) return;
        reconnecting = true;
        log('alert stream lost, reconnecting in 2 s');
        setTimeout(connect, 2000);
      }
      stream.on('data', onAlert);
      stream.on('error', reconnect);
      stream.on('end', reconnect);
    }
    connect();
  }

  return { callSoap, callRest, callGraphql, callGrpc, listenToAlerts };
}

module.exports = { createClients };
