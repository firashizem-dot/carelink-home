// Minimal gRPC-Web client (binary mode over fetch streams). The browser cannot speak
// native gRPC, so the gateway (Envoy grpc_web filter) translates these calls to HTTP/2 gRPC.
// Messages are encoded with protobufjs from the same telemetry.proto the services use.
// Works for unary and server-streaming calls (the two modes gRPC-Web supports).
const SERVICE = 'homeward.telemetry.v1.TelemetryHub';
let root = null;
let base = '';
let token = () => null;
let onUnauthorized = () => {};

export function init(protoRoot, { baseUrl = '', getToken, unauthorized } = {}) {
  root = protoRoot; base = baseUrl;
  if (getToken) token = getToken;
  if (unauthorized) onUnauthorized = unauthorized;
}

const frame = (bytes) => {
  const out = new Uint8Array(5 + bytes.length);
  new DataView(out.buffer).setUint32(1, bytes.length); // byte 0 = 0: uncompressed data frame
  out.set(bytes, 5);
  return out;
};
const concat = (a, b) => { const c = new Uint8Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; };

/**
 * Call one RPC. For a server stream, onMessage receives each message as it arrives;
 * the promise resolves with all messages when the server ends the stream.
 * Abort with an AbortController passed as `signal`.
 */
export async function call(method, requestType, responseType, payload, { onMessage, signal } = {}) {
  const Req = root.lookupType(`homeward.telemetry.v1.${requestType}`);
  const Res = root.lookupType(`homeward.telemetry.v1.${responseType}`);
  const res = await fetch(`${base}/${SERVICE}/${method}`, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1', 'x-user-agent': 'homeward-web/1.0',
      ...(token() ? { authorization: `Bearer ${token()}` } : {}) },
    body: frame(Req.encode(Req.fromObject(payload)).finish()),
  });
  if (res.status === 401) { onUnauthorized(); throw new Error('Session expired: please sign in again'); }
  if (res.status === 403) throw new Error('Access denied by the gateway');
  if (!res.ok) throw new Error(`gateway HTTP ${res.status}`);
  const status = res.headers.get('grpc-status'); // trailers-only error responses
  if (status === '16') { onUnauthorized(); throw new Error('Session expired: please sign in again'); }
  if (status && status !== '0') throw new Error(decodeURIComponent(res.headers.get('grpc-message') || `gRPC status ${status}`));
  const reader = res.body.getReader();
  const messages = [];
  let buf = new Uint8Array(0);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf = concat(buf, value);
    while (buf.length >= 5) {
      const len = new DataView(buf.buffer, buf.byteOffset).getUint32(1);
      if (buf.length < 5 + len) break;
      const flag = buf[0]; const body = buf.slice(5, 5 + len); buf = buf.slice(5 + len);
      if (flag & 0x80) { // trailer frame: "grpc-status: 0\r\ngrpc-message: ..."
        const text = new TextDecoder().decode(body);
        const code = /grpc-status:\s*(\d+)/i.exec(text);
        if (code && code[1] !== '0') throw new Error(decodeURIComponent((/grpc-message:\s*(.*)/i.exec(text) || [])[1] || `gRPC status ${code[1]}`).trim());
      } else {
        const msg = Res.toObject(Res.decode(body), { enums: String, longs: Number, defaults: true });
        messages.push(msg);
        if (onMessage) onMessage(msg);
      }
    }
  }
  return messages;
}
