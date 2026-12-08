#!/usr/bin/env bash
# Run the whole platform without Docker (development). Needs Node 22+.
# Optional: an `envoy` binary on PATH (or ENVOY=/path/to/envoy) to start the gateway on :8080/:9090.
# Usage: scripts/run-local.sh [--fresh]     (--fresh deletes the local databases first)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="$ROOT/.local"; mkdir -p "$RUN/data" "$RUN/logs"
[[ "${1:-}" == "--fresh" ]] && rm -f "$RUN"/data/*.db
pkill -f "[s]ervices/[a-z-]*/server.js" 2>/dev/null || true
pkill -f "envoy -c $RUN/envoy.local.yaml" 2>/dev/null || true
pkill -f "envoy -c .local/envoy.local.yaml" 2>/dev/null || true
sleep 0.5
export TIME_SCALE="${TIME_SCALE:-2880}" ALERT_COOLDOWN_SECONDS="${ALERT_COOLDOWN_SECONDS:-20}"
start() { # name, extra env...
  local name="$1"; shift
  (env DB_PATH="$RUN/data/$name.db" "$@" nohup node --no-warnings "$ROOT/services/$name/server.js" >"$RUN/logs/$name.log" 2>&1 &)
}
start legacy-bridge
start homecare-portal
start virtual-ward
start telemetry-hub
sleep 1.5
start care-orchestrator
if command -v "${ENVOY:-envoy}" >/dev/null 2>&1; then
  sed -e 's/address: legacy-bridge/address: 127.0.0.1/; s/address: homecare-portal/address: 127.0.0.1/' \
      -e 's/address: virtual-ward/address: 127.0.0.1/; s/address: telemetry-hub/address: 127.0.0.1/' \
      -e 's/address: care-orchestrator/address: 127.0.0.1/; s/address: web-client/address: 127.0.0.1/' \
      -e 's/port_value: 80 # web-client/port_value: 8090 # web-client/' \
      "$ROOT/gateway/envoy.yaml" > "$RUN/envoy.local.yaml"
  rm -rf "$RUN/web" && cp -r "$ROOT/web" "$RUN/web" && mkdir -p "$RUN/web/proto" && cp "$ROOT/contracts/proto/telemetry.proto" "$RUN/web/proto/"
  pkill -f "http.server 8090" 2>/dev/null || true
  (cd "$RUN/web" && python3 -m http.server 8090 >"$RUN/logs/web.log" 2>&1 &)
  (setsid nohup "${ENVOY:-envoy}" -c "$RUN/envoy.local.yaml" --log-level warn >"$RUN/logs/gateway.log" 2>&1 &)
  echo "Gateway: http://localhost:8080 (devices: localhost:9090)"
fi
sleep 1.5
echo "Services: SOAP :8081  REST :8082  GraphQL :8083  gRPC :50051  orchestrator :8084   logs: $RUN/logs"
