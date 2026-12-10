# HomeWard: justification of the service-oriented choices

This note explains every service-oriented computing (SOC) decision in HomeWard: what was chosen, why, which CDC requirement it serves, and what was rejected. Each point names the file that implements it and the test that proves it.

Legend: **CDC** = imposed by the cahier des charges · **Choice** = our decision · `E2E-n` = acceptance scenario in `scripts/e2e.mjs`.

---

## 1. Service decomposition

**Five services, one per business capability.** S1 legacy coverage and records (SOAP), S2 home care portal (REST), S3 virtual ward board (GraphQL), S4 telemetry hub (gRPC), and S5 the orchestrator. The four protocol services are required by CDC §II (R2, R5); the orchestrator is the "service that models a business process" of Part A (R6).

| Principle | How HomeWard applies it | Where |
| --- | --- | --- |
| Single responsibility (bounded context) | Each service owns one domain: coverage and certified documents; patient-facing resources; care coordination; real-time telemetry; process logic | `services/*/server.js` |
| Loose coupling | S1–S4 never call each other. Only S5 combines them, so a change inside one service cannot break another (CDC Part A: "relativement indépendants") | `services/care-orchestrator/` |
| Database per service | Each service has its own SQLite database in its own volume; no other service can read it | `DB_PATH`, compose volumes |
| Autonomy | Each service starts, fails and is restarted alone; `E2E-3` and `E2E-7` stop one service while the others keep working | `scripts/e2e.mjs --chaos` |

**Rejected:** a shared database (hidden coupling through tables), and GraphQL resolvers that call the other services (that would turn S3 into a second, hidden orchestrator with cascading failures).

## 2. One protocol per role, and why each one fits

The roles are imposed by CDC §II. What we chose is how to use each protocol so that its strengths are actually visible.

### S1, SOAP: certified data, insurance, legacy (R5.1)

- **Why SOAP here:** institutions such as an insurance fund or a hospital information system expose strict, versioned contracts and use message-level security standards. SOAP gives both: a formal WSDL/XSD contract and WS-Security.
- **Features used:**
  - document/literal wrapped style, so every message is validated by an XSD element;
  - 7 operations: an APCI coverage check, the full prior-authorization lifecycle (request, check, amend, cancel), a certified discharge summary and a readmission request;
  - typed SOAP faults (`LegacyFault` with a code), declared in the WSDL;
  - a WS-Security UsernameToken on every call, with two accounts: the orchestrator can write, the administrator's coverage desk can only read (a write attempt from the desk gets a 403 `NonAutorise` fault);
  - a `CorrelationId` SOAP header, logged by the service.
- **"Certified data":** the discharge summary carries an HMAC-SHA256 signature over its key fields. The orchestrator verifies it before admitting the patient (integrity and authenticity).
- **Inspired by official nomenclature (professor's hint):** CNAM insured ID, APCI conditions, the AP1 prior-approval procedure, ICD-10 codes, key letter + coefficient for acts (AMI, V), coverage rate.
- **Files:** `contracts/wsdl/legacy-bridge.wsdl`, `services/legacy-bridge/server.js`.

### S2, REST: CRUD resources, patient portal and appointments (R5.2)

- **Why REST here:** the portal manipulates simple resources (patients, caregivers, visits, slots, check-ins, supplies, messages) with create/read/update/delete. HTTP verbs and status codes express this directly.
- **Features used:**
  - resource-oriented URIs and plural nouns, with nested sub-resources (`/patients/{id}/caregivers`);
  - correct verbs, including an idempotent `PUT` for creation by the orchestrator;
  - meaningful status codes: 201 + `Location`, 204, 400 contract violation, 404, 409 invalid state transition or slot taken, 422 business rule;
  - a visit lifecycle enforced server-side;
  - an `Idempotency-Key` header on `POST /visits`: a repeated request returns the first booking with an `Idempotent-Replay: true` header instead of booking twice (checked through the gateway). The orchestrator sends a key on every booking, so its retries are safe.
- **Contract enforced at runtime:** `express-openapi-validator` rejects any request that does not match `homecare-portal.yaml` (unknown fields, wrong formats, out-of-range values) before it reaches the code. Swagger UI is served at `/api/docs`.
- **Files:** `contracts/openapi/homecare-portal.yaml`, `services/homecare-portal/server.js`.

### S3, GraphQL: custom queries for the medical dashboard (R5.3)

- **Why GraphQL here:** a dashboard needs a different slice of data on each screen. With GraphQL, the client asks for exactly the fields it shows, in one round trip, with no over- or under-fetching.
- **Features used:**
  - schema-first: the executable schema is built from the SDL file;
  - nested queries, for example episode → care plan → rules → team → cases;
  - dynamic filters, pagination and aggregated KPIs (`wardStats`) in the same request as the list;
  - mutations for the episode and case lifecycles;
  - a subscription (`escalationOpened`) pushed to the browser over Server-Sent Events, so the board updates live;
  - DataLoader batching, so a list of 50 episodes costs one batched lookup of care teams and cases instead of 50 separate ones (the N+1 problem).
- **Read model:** the patient summary is a denormalized copy maintained by the orchestrator. It is eventually consistent, which is acceptable for a dashboard; live vitals never go through S3.
- **Files:** `contracts/graphql/virtual-ward.graphqls`, `services/virtual-ward/server.js`.

### S4, gRPC: fast communication and real-time streaming, urgent alerts (R5.4)

- **Why gRPC here:** home telemetry is a continuous, high-frequency flow that needs low latency. gRPC brings compact binary Protocol Buffers, HTTP/2 multiplexing and native streaming in both directions.
- **All four gRPC call types are used:**

| Call type | RPC | Who uses it |
| --- | --- | --- |
| Unary | `UpsertMonitoringProfile`, `DeactivateMonitoringProfile`, `AcknowledgeAlert`, `GetLatestReadings` | orchestrator, browser |
| Client streaming | `StreamReadings` | device simulator (`--mode stream`), e2e tests |
| Server streaming | `SubscribeAlerts`, `WatchVitals` | orchestrator (WF-2 trigger), browser |
| Bidirectional | `DeviceSession`: readings go up; commands go down (for example "sample twice as often" after an URGENT or CRITICAL escalation) | device simulator (default mode) |

- **Also used:** deadlines on every unary call, metadata for the correlation ID, standard status codes (`NOT_FOUND`, `INVALID_ARGUMENT`, `UNAVAILABLE`) mapped to retry decisions.
- **Rule engine:** four rule types (threshold, sustained, trend, missing data); sustained and trend windows use the measurement time, not the arrival time. De-duplication at the source: no new alert while one is unacknowledged, plus a cooldown.
- **Files:** `contracts/proto/telemetry.proto`, `services/telemetry-hub/server.js`.

## 3. Contract-first interoperability

- **All four contracts are written first** and live in one shared folder, `contracts/`. Providers and consumers load the same files at runtime:
  - node-soap reads the WSDL, for both the server and the client;
  - express-openapi-validator reads the OpenAPI file;
  - graphql-yoga builds its schema from the SDL;
  - proto-loader, Python `grpc.protos_and_services` and browser protobufjs all compile the `.proto` file.
- **No generated code is committed**, so code and contract cannot drift apart. This is also why the code base stays small.
- **Heterogeneous consumers prove the interoperability:** a Python device kit and a browser talk to a Node.js gRPC server through one `.proto`; a hand-written browser SOAP envelope is accepted by the same server as the orchestrator's Node client, which is built from the WSDL at startup.
- **Versioning:** `/api/v1`, `/orchestrator/v1`, `homeward.telemetry.v1`, namespace `http://homeward.tn/legacy/v1`. A breaking change means a new version.

The CDC's documentation requirement (R9) is therefore met by the contracts themselves, not by documents written after the code.

## 4. Orchestration of business processes (Part A)

**Choice: central orchestration rather than event choreography.** Part A asks for an integrator that "centralizes the calls". One owner of the process is easier to test, monitor and explain, and its step log shows the whole process on one screen.

### WF-1: admission (saga)

The admission crosses SOAP → SOAP → SOAP → REST → GraphQL → gRPC → REST → GraphQL → REST.

| Technique | Why | Evidence |
| --- | --- | --- |
| Check before creating | The three SOAP steps only read or request, so a coverage refusal leaves nothing to undo | `E2E-2` |
| Compensating actions | Each step that creates something registers its undo; on failure, the undos run in reverse order | `E2E-3` (hub stopped at step 6): episode cancelled, portal profile deactivated, authorization cancelled |
| Pivot step | After the visits are booked, the saga only moves forward (retries, no compensation) | `workflows.js` |
| Long-running legacy decision | An authorization "under review" is polled (6 polls, 1.5 s apart); if it stays pending, the workflow ends `PENDING_COVERAGE` and nothing is created in S2–S4 | the COPD patient: approved after polling with the default 4 s review; ends `PENDING_COVERAGE` with `LEGACY_REVIEW_SECONDS=30` (tested) |
| Idempotency | The orchestrator generates the patient ID (idempotent `PUT`); every `POST` carries an idempotency key | `E2E-1`, retries |

### WF-2: escalation (event-driven, data-driven)

- **Trigger:** a long-lived gRPC server stream from the hub. Unacknowledged alerts are replayed when the stream reconnects.
- **At-least-once delivery, made safe:**
  - de-duplication by alert ID;
  - one queue per patient, so alerts for the same patient are processed in order;
  - correlation, so a repeated alert joins the open case instead of booking another visit (`E2E-8`).
- **The protocol is data:** the escalation actions per severity are stored in the patient's care plan (S3), read at run time and mapped to protocol calls. Changing a protocol needs no code change. The three branches are tested: WATCH asks for a check-in (`E2E-6`), URGENT checks coverage and books a visit (`E2E-4`), CRITICAL requests a bed and a teleconsultation now (`E2E-5`).
- **Graceful degradation:** if the legacy system is down, the urgent visit is still booked and the case is flagged "coverage to regularize" (`E2E-7`). Patient safety comes before administration.
- **Same shape as the reference project's intervention workflow** (a validated project): the step log reads the same way, one line per service call with its protocol, status and duration.

| Reference workflow | HomeWard WF-2 | Protocol |
| --- | --- | --- |
| Receive the alert | Receive alert (SubscribeAlerts stream) | gRPC |
| Merge alerts of the same patient | Look for an open case; attach if same rule or same/higher severity | GraphQL |
| Patient record | Load care protocol; read patient profile | GraphQL, REST |
| Check CNAM rights | Check prior authorization; amendment for the urgent act | SOAP |
| Ambulance (critical) / urgent appointment (high) | Bed request + teleconsultation now (CRITICAL) / urgent nurse visit (URGENT) / check-in request (WATCH) | SOAP, REST |
| Sync the dashboard | Open the escalation case on the ward board (pushed to open boards) | GraphQL |
| Acknowledge the alert | Acknowledge alert; intensify monitoring | gRPC |
| An emergency is never blocked by insurance | Same rule: legacy down → visit booked, case flagged | n/a |

  Differences are on purpose: our protocol per severity is data in the care plan (not code), and correlation is persisted in the cases (not an in-memory time window), so it survives a restart.

### Cross-cutting rules

- **Timeouts** on every call (4–5 s), exponential backoff, and retries only for retryable errors (network errors, timeouts, HTTP 5xx, gRPC `UNAVAILABLE` or `DEADLINE_EXCEEDED`). Business errors such as a SOAP business fault, a 4xx or a GraphQL error are never retried.
- **Correlation:** the workflow ID travels as an HTTP header (REST, GraphQL), a SOAP header and gRPC metadata. Every service logs it; Envoy adds an `x-request-id`.
- **Persistence:** every workflow and step (status, attempts, timestamps, detail) is stored. The admin workflow monitor reads it.

**Rejected:**
- A BPMN engine (Camunda, Flowable): a heavy dependency the CDC does not need. The processes are documented as BPMN in the report and implemented as an explicit state machine.
- A message broker (Kafka, RabbitMQ): the gRPC alert stream already carries the only events.
- Two-phase commit: not available across SOAP, REST, GraphQL and gRPC; the saga is the standard answer.

## 5. API gateway (Part B, R7.1)

**Choice: Envoy as the single entry point** (`gateway/envoy.yaml`).

| Need | How the gateway answers it |
| --- | --- |
| Centralize access | Only the gateway publishes ports (8080 HTTP, 9090 native gRPC). Every service sits on an `internal` Docker network with no published port and no route outside |
| Browsers cannot speak native gRPC | The `grpc_web` filter translates gRPC-Web (HTTP/1.1 or 2) into native gRPC over HTTP/2 |
| Devices need client and bidirectional streaming | A dedicated HTTP/2 listener on port 9090 (gRPC-Web supports only unary and server streaming) |
| Protocol-aware routing | `/api` REST, `/soap` SOAP, `/graphql` GraphQL (including long-lived SSE), `/orchestrator` API, `/homeward.telemetry.v1.TelemetryHub/` gRPC, `/` web files |
| Traceability | `x-request-id` generated and logged in a JSON access log with the gRPC status |
| Long-lived streams | Stream idle timeout disabled; route timeout 0 on streaming routes |
| Authentication | `jwt_authn` checks the Keycloak access token on every protected route: signature with the realm's public keys (fetched from Keycloak and cached), issuer and expiry. Missing or invalid token → 401 |
| Authorization by role | `rbac` rules per route read the token's roles: `/graphql` care team; `/soap` and `/orchestrator` administrator; `/api` and gRPC-Web any role. Wrong role → 403 |
| Identity for the services | The verified claims are forwarded in `x-jwt-payload`. The gateway always overwrites that header, and removes it on public routes, so a browser cannot forge an identity (`E2E-9`) |
| Device port | Port 9090 only routes `StreamReadings` and `DeviceSession`; every other hub method is closed to device kits |

**Interpretation (stated in the plan, A4):** "centralizing access" applies to outside traffic. Orchestrator-to-service calls stay on the private network, the usual split between outside traffic and internal service-to-service traffic. To route them through the gateway too, point the orchestrator's URLs at the gateway.

**Rejected:**
- A code-based gateway, which would need a custom bridge for browser streaming.
- Two gateways (HTTP plus a separate gRPC-Web proxy); the CDC asks for one gateway.
- Checking tokens in every service only: each service would need the keys and the same code. Authentication is a cross-cutting concern, so it sits once at the entry point; the services keep only the business rule "a patient sees their own records" (defence in depth, as in the reference project's gateway with identity headers).

## 6. The single web client (R3, R7.2)

- **Same origin:** the client is served through the gateway, so every call goes through it and no CORS setup is needed.
- **Each of the four protocols is consumed directly from a screen:**
  - REST: visits, check-ins, supplies, nurse tour;
  - GraphQL: ward board, patient 360, cases, notes, team, plus a live subscription;
  - SOAP: the coverage desk builds the envelope and WS-Security header by hand, and shows the raw XML for teaching;
  - gRPC-Web: live vitals, the alert feed, and "mark handled".
- **Composite actions go through the orchestrator:** admission and the workflow monitor.
- **Sign-in:** the client posts the credentials to Keycloak's token endpoint through the gateway (`/auth`, same origin), keeps the tokens in `sessionStorage`, refreshes the access token before it expires and signs out at Keycloak. Every call (fetch, gRPC-Web, the GraphQL subscription read with `fetch`) carries `Authorization: Bearer`. The role in the token decides the menus; the gateway and the services enforce it again, so hiding a menu is not the security.
- **Design:** a light dashboard (white rounded cards, blue accent, big numbers with bar sparklines) and a navy "vital" card for the patient's live readings, inspired by the two reference designs.
- **No framework and no build step:** one HTML page, three ES modules (`app.js` for the screens, `auth.js` for sign-in, `grpc-web.js` for gRPC-Web framing) and protobufjs. The CDC asks for a web client, not a framework; this keeps the code small and readable.
- **Every panel names the protocol it uses,** so the demo shows the architecture.

## 7. Data and identifiers

- **One owner per piece of data.** Other services keep only IDs or a read model.
- **Shared identifiers:**
  - `patientId` (UUID, generated by the orchestrator);
  - `identifiantUnique` (CNAM);
  - `numeroAccord` (AP1-…);
  - `episodeId`, `alertId`, `caseId`;
  - `workflowId`, used as the correlation ID.
- **Why SQLite (`node:sqlite`) rather than PostgreSQL:** it keeps database-per-service with zero extra containers or drivers, and each database is a file in the service's own volume. Swapping to PostgreSQL per service is a local change, because no service shares a schema.
- **All data is synthetic.**

## 8. Security

| Layer | Implemented | Not implemented (next step) |
| --- | --- | --- |
| Network | Services on an internal network; one public entry point | TLS termination at the gateway |
| Legacy (SOAP) | WS-Security UsernameToken; read and write accounts; typed refusal faults | Signed or encrypted XML (XML-DSig) |
| Certified documents | HMAC-SHA256 signature verified by the orchestrator | PKI certificates |
| Users | Keycloak (OpenID Connect) with roles PATIENT, NURSE, PHYSICIAN, ADMIN; signed access tokens (15 min) and refresh | Authorization code flow with PKCE instead of the direct grant; MFA |
| Gateway | JWT validation and role rules per route; identity forwarded in a header the gateway controls | Rate limiting |
| Services | REST and gRPC hub: a patient only reaches records and vitals under their own CNAM insured ID (403 / PERMISSION_DENIED); some writes reserved to the care team or the administrator | Finer rules in GraphQL (for example nurse vs physician mutations) |
| Device kits | Port 9090 limited to the two reading methods | Mutual TLS per kit |
| Privacy | Synthetic data only | n/a |

## 9. Containers and deployment (R8)

- **One Dockerfile per component we build:** 5 services, gateway, web client and simulator (8 Dockerfiles). The images start from small official bases: `node:22-alpine` running as the non-root `node` user, Nginx, Envoy, and `python:3.12-slim`.
- **Keycloak** runs from its official image (`quay.io/keycloak/keycloak:26.0.7`) on the internal network; the realm (roles, client, demo users) is imported at start from `keycloak/realm-homeward.json`, so the setup is versioned with the code.
- **docker-compose** starts everything in order using health checks (`depends_on: service_healthy`); the gateway waits for Keycloak.
- **Two networks:** `edge` (gateway and simulator) and `backend` (internal).
- **One named volume per database.**
- **The simulator** runs on demand (compose profile `demo`, started with `docker compose run`). It sits on the edge network only, so it must go through the gateway.

## 10. Technology choices (and one change from the plan)

**The plan suggested Java/Spring; the implementation uses Node.js 22.** We changed it to keep the code small, as asked:

- the Node libraries load each contract at runtime (WSDL, OpenAPI, SDL, `.proto`), so there is no code generation step;
- each protocol service is one file of 190–300 lines, and the orchestrator is three files of about 480 lines in total;
- the contract-first, SOAP/REST/GraphQL/gRPC and orchestration principles are exactly the same.

Heterogeneity is still demonstrated: a Python device kit, a browser client and a Node server all interoperate through the shared contracts.

## 11. CDC traceability

| CDC requirement | Implementation | Evidence |
| --- | --- | --- |
| R1 interoperable connected-hospital and home platform | Virtual ward (hospital-at-home) | demo, `E2E-1`…`E2E-8` |
| R2 ≥4 services, one per protocol | S1 SOAP, S2 REST, S3 GraphQL, S4 gRPC | `services/` |
| R3 single web client | `web/` | screens for patients, practitioners (nurse, physician) and administrators |
| R4 practitioners, patients, administrators | Keycloak roles PATIENT, NURSE, PHYSICIAN, ADMIN; one menu per role | `E2E-9`, demo scenario steps 4 and 12 |
| R5.1–R5.4 protocol roles | sections 2.1–2.4 above | contracts + tests |
| R6 orchestrated business process | WF-1 saga, WF-2 escalation | `E2E-1`…`E2E-8` |
| R7.1 API gateway | Envoy, only published ports | `gateway/envoy.yaml`, compose |
| R7.2 client through the gateway | same origin; gRPC-Web | browser network tab |
| R8 Docker per microservice | 8 Dockerfiles + compose | repository |
| R9 OpenAPI, WSDL, SDL, .proto | `contracts/` (loaded at runtime) | `/api/docs`, `/soap/legacy?wsdl`, GraphiQL at `/graphql`, `contracts/proto/telemetry.proto` |

## 12. Known limitations

- Readings are kept in memory in the hub (profiles and alerts are persisted); a time-series database is out of scope.
- Sign-in uses the direct grant (the app's own form, as in the reference project); production would use the authorization code flow with PKCE, which the Keycloak client already allows.
- No query depth or complexity limit on GraphQL yet (planned in the design); a Yoga plugin would add one.
- No circuit breaker: timeouts and limited retries cover the demo, and the plan lists a breaker per service as a SHOULD.
- If the orchestrator crashes in the middle of an admission, the admission is marked FAILED but its compensations are not replayed (the undo list is kept in memory), so an administrator must clean up. Escalations are safe to re-run: the alert stays unacknowledged and is replayed, and the visit and case calls are idempotent per alert.
- Clinical thresholds are illustrative and configurable, not clinical advice.
- The legacy decision rules are simulated; real CNAM interfaces are not public.
