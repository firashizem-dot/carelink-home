# HomeWard: a virtual ward for hospital-at-home care

HomeWard is our Service Oriented Computing project (ING GINF, 3rd year, 2026–2027). After discharge, a hospital keeps following chronic patients at home: a home kit streams vital signs, rules detect a deterioration, and the platform reacts across four services that each speak a different protocol.

| Service | Protocol | Role (CDC) | Port inside the network |
| --- | --- | --- | --- |
| S1 `legacy-bridge` | SOAP + WS-Security | certified data, insurance fund (CNAM), hospital system | 8081 |
| S2 `homecare-portal` | REST (OpenAPI 3) | patient portal and home visits (CRUD) | 8082 |
| S3 `virtual-ward` | GraphQL | the clinicians' dashboard | 8083 |
| S4 `telemetry-hub` | gRPC | real-time readings and urgent alerts | 50051 |
| S5 `care-orchestrator` | REST API, client of S1–S4 | the two business processes (WF-1 admission, WF-2 escalation) | 8084 |

An Envoy gateway is the only entry point (port 8080 for the browser, port 9090 for device kits). One web client serves patients, nurses, physicians and administrators. All data is synthetic.

**Why each choice was made:** see [`docs/SOC-JUSTIFICATION.md`](docs/SOC-JUSTIFICATION.md).

## Quick start (Docker)

```bash
docker compose up --build
```

Open http://localhost:8080 and follow the demo below. To start a home kit, run the command shown at the end of an admission, for example:

```bash
docker compose run --rm simulator --patient <patientId> --kit HEART_FAILURE --scenario hf-decompensation
```

Scenarios: `stable`, `hf-decompensation`, `copd-desaturation`, `hypoglycemia`, `offline`. By default the kit uses a bidirectional `DeviceSession` stream; add `--mode stream` for client streaming. Time runs fast (1 real minute = 2 simulated days), so a 3-day weight trend appears in about a minute.

## Demo (about 10 minutes)

1. **Administrator → New admission.** Admit Mohamed Ben Salah (heart failure). Watch WF-1 run its steps live: SOAP (certified summary, APCI, prior authorization), REST (profile, caregiver, visits), GraphQL (episode), gRPC (monitoring profile).
2. **Patient → My care.** The booked visits and the welcome message (REST).
3. **Start the home kit** with the command shown under the admission result.
4. **Physician → Live alerts** (gRPC-Web stream) and **Ward board** (GraphQL, refreshed by a subscription). Within about a minute the weight trend raises an URGENT alert; WF-2 checks coverage over SOAP, books an urgent nurse visit over REST and opens a case.
5. **Patient → My care** now shows the urgent visit. **Physician → Escalations:** add a note and resolve the case.
6. **Administrator → Coverage desk** shows the raw SOAP request and response with the WS-Security header; **Workflows** shows every step of every process.

Also try Sana Mejri (coverage refused, nothing created outside S1) and Hedi Gharbi (authorization under review, approved after polling).

## Addresses (all through the gateway on port 8080)

| What | Path |
| --- | --- |
| Web client | `/` |
| REST API, Swagger UI, OpenAPI file | `/api/v1`, `/api/docs`, `/api/v1/openapi.yaml` |
| SOAP endpoint and WSDL | `/soap/legacy`, `/soap/legacy?wsdl` |
| GraphQL and GraphiQL | `/graphql` |
| Orchestrator API | `/orchestrator/v1` (contract in `contracts/openapi/care-orchestrator.yaml`) |
| gRPC-Web (browser) | `/homeward.telemetry.v1.TelemetryHub/*` |
| Native gRPC (device kits) | port `9090` |

## Demo data and accounts

| Insured ID | Stay number | Person | Admission outcome |
| --- | --- | --- | --- |
| 1000000001 | HIS-2026-000101 | Mohamed Ben Salah, heart failure | APCI recognized → completed |
| 1000000002 | HIS-2026-000102 | Amira Trabelsi, diabetes | APCI recognized → completed |
| 1000000003 | HIS-2026-000103 | Hedi Gharbi, COPD | under review for about 4 s, then granted at 70% |
| 1000000004 | HIS-2026-000104 | Sana Mejri | rights closed → rejected |

SOAP (WS-Security UsernameToken): `orchestrator` / `orchestrator-demo` can read and write; `guichet` / `guichet-demo` is read-only and is used by the web coverage desk.

## Run without Docker

Needs Node 22 or later; Python 3 with `grpcio` for the simulator; optionally an Envoy binary for the gateway.

```bash
for s in services/*/; do (cd "$s" && npm ci); done
ENVOY=/path/to/envoy scripts/run-local.sh --fresh      # --fresh resets the local databases
pip install -r simulator/requirements.txt
python simulator/simulate.py --patient <patientId> --kit HEART_FAILURE --scenario hf-decompensation
```

Without Envoy the services still run on their own ports (SOAP 8081, REST 8082, GraphQL 8083, gRPC 50051, orchestrator 8084), but the web client needs the gateway. Logs go to `.local/logs/`.

## Tests

```bash
cd scripts && npm ci
node e2e.mjs           # E2E-1, 2, 4, 5, 6, 8 through the gateway
node e2e.mjs --chaos   # adds E2E-3 and E2E-7, which stop and restart a service (docker compose stop/start)
```

Without Docker, set `STOP_CMD` and `START_CMD` (`{svc}` is replaced by the service name), for example:

```bash
STOP_CMD='pkill -f "[s]ervices/{svc}/server.js"; sleep 1' \
START_CMD='cd .. && (DB_PATH=.local/data/{svc}.db TIME_SCALE=2880 ALERT_COOLDOWN_SECONDS=20 nohup node services/{svc}/server.js >> .local/logs/{svc}.log 2>&1 &); sleep 1.5' \
node e2e.mjs --chaos
```

| ID | Scenario | Checks |
| --- | --- | --- |
| E2E-1 | admission, happy path | WF-1 completed; patient and episode active; 3 visits booked |
| E2E-2 | coverage refused | WF-1 rejected; no call outside SOAP |
| E2E-3 | telemetry hub down during admission | compensations in reverse order |
| E2E-4 | heart failure, +2 kg in 3 days | URGENT; urgent visit booked in the portal |
| E2E-5 | glucose below 54 mg/dL | CRITICAL; bed request and teleconsultation; episode escalated |
| E2E-6 | device silent for 24 simulated hours | WATCH; case opened; check-in request in the inbox |
| E2E-7 | legacy system down during an URGENT alert | visit still booked; case flagged "coverage to regularize" |
| E2E-8 | the same problem alerts again | joins the open case; no second urgent visit |

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `TIME_SCALE` | 2880 in compose and `run-local.sh` (1 if unset) | simulated seconds per real second (hub, simulator and tests must match) |
| `ALERT_COOLDOWN_SECONDS` | 20 in compose and `run-local.sh` (30 if unset) | minimum gap between two alerts of the same rule for one patient |
| `LEGACY_REVIEW_SECONDS` | 4 | how long an authorization stays under review; above about 9 s, admissions end `PENDING_COVERAGE` |
| `CERT_SECRET` | `demo-his-signing-secret` | key used to sign and verify certified discharge summaries (S1 and S5 must match) |
| `SOAP_PASSWORD` | `orchestrator-demo` | the orchestrator's WS-Security password |

## Repository layout

```
contracts/   OpenAPI, WSDL + XSD, GraphQL SDL, .proto: loaded at runtime by services and clients
services/    legacy-bridge · homecare-portal · virtual-ward · telemetry-hub · care-orchestrator
gateway/     Envoy configuration (routes, gRPC-Web filter, access log)
web/         the single web client: HTML, two ES modules, protobufjs
simulator/   Python home kit (gRPC client and bidirectional streaming)
scripts/     run-local.sh (no Docker) and e2e.mjs (acceptance tests)
docs/        SOC-JUSTIFICATION.md
```

## Status and limitations

- **Tested:** the 8 acceptance scenarios pass through the Envoy gateway; every screen was checked in Chrome; the services also start with the paths and variables used in the containers.
- **Not yet tested:** building and running the Docker images, because the development machine had no Docker daemon. The compose file passes `docker compose config`. Run `docker compose up --build` once before the demo.
- No real login: the role switcher is for the demo. Identity (OpenID Connect) and TLS are next steps.
- Synthetic data only; clinical thresholds are illustrative and configurable.
