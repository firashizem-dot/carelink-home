"""Build docs/HomeWard-Demo-Scenario.pdf and docs/demo-commands.txt from one source.

One scenario (a patient's journey) that shows the professor each element the CDC asks for.
Every command lives in the STEPS data below, so the PDF and the plain-text commands file never differ.

Copy safety: commands are plain ASCII, one command per line, never wrapped (the build fails if a line
does not fit), set in an embedded monospace font, dark on light for clean copying and OCR.

Usage: python scripts/build-demo-scenario.py      (needs reportlab and Pillow)
"""
import os
import re

from PIL import Image as PILImage
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (Flowable, Image, KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table,
                                TableStyle)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONTS = os.path.join(ROOT, "scripts", "fonts")
IMG = os.path.join(ROOT, "docs", "img")
OUT_PDF = os.path.join(ROOT, "docs", "HomeWard-Demo-Scenario.pdf")
OUT_TXT = os.path.join(ROOT, "docs", "demo-commands.txt")

pdfmetrics.registerFont(TTFont("M", os.path.join(FONTS, "Montserrat-Regular.ttf")))
pdfmetrics.registerFont(TTFont("M-SB", os.path.join(FONTS, "Montserrat-SemiBold.ttf")))
pdfmetrics.registerFont(TTFont("M-B", os.path.join(FONTS, "Montserrat-Bold.ttf")))
pdfmetrics.registerFontFamily("M", normal="M", bold="M-SB", italic="M", boldItalic="M-SB")
MONO_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
pdfmetrics.registerFont(TTFont("Mono", MONO_PATH))

# ---------- look ----------
INK = colors.HexColor("#141a2e")
MUTED = colors.HexColor("#5a6178")
ACCENT = colors.HexColor("#3651e8")
SOFT = colors.HexColor("#eef1fd")
RULE = colors.HexColor("#dfe3ee")
CODEBG = colors.HexColor("#f4f6fb")
OKBG = colors.HexColor("#ecf8f1")
OKLINE = colors.HexColor("#1f9d5c")
PROTO = {"SOAP": "#7c3aed", "REST": "#ea580c", "GraphQL": "#db2777", "gRPC": "#0d9488", "gRPC-Web": "#0d9488",
         "Docker": "#2563eb", "Gateway": "#3651e8", "Keycloak": "#475569", "Orchestrator": "#3651e8"}

PAGE_W, PAGE_H = A4
MARGIN = 16 * mm
FRAME_W = PAGE_W - 2 * MARGIN
CODE_SIZE = 8.3
CODE_PAD = 8

body = ParagraphStyle("body", fontName="M", fontSize=9.4, leading=14, textColor=INK)
small = ParagraphStyle("small", parent=body, fontSize=8.4, leading=12, textColor=MUTED)
label = ParagraphStyle("label", parent=body, fontName="M-SB", fontSize=7.6, leading=11, textColor=MUTED)
cell = ParagraphStyle("cell", parent=body, fontSize=8.6, leading=12.4)
cellb = ParagraphStyle("cellb", parent=cell, fontName="M-SB")
h1 = ParagraphStyle("h1", fontName="M-B", fontSize=25, leading=30, textColor=INK)
sub = ParagraphStyle("sub", parent=body, fontSize=11.5, leading=17, textColor=MUTED)
h2 = ParagraphStyle("h2", fontName="M-B", fontSize=14, leading=19, textColor=INK, spaceBefore=4, spaceAfter=6)
act = ParagraphStyle("act", fontName="M-B", fontSize=8, leading=11, textColor=ACCENT)
steptitle = ParagraphStyle("steptitle", fontName="M-B", fontSize=12.2, leading=16, textColor=INK)
cap = ParagraphStyle("cap", fontName="M-SB", fontSize=7.2, leading=10, textColor=MUTED)


def esc(t):
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def code_inline(t):
    return f'<font face="Mono" size="8.2">{esc(t)}</font>'


def fmt(t):
    """Light markup for prose: `code` and **bold**."""
    t = esc(t)
    t = re.sub(r"`([^`]+)`", lambda m: f'<font face="Mono" size="8.2">{m.group(1)}</font>', t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"<b>\1</b>", t)
    return t


def P(t, s=body):
    return Paragraph(fmt(t), s)


def chip(name):
    c = PROTO.get(name, "#475569")
    return f'<font name="M-SB" size="7.6" color="{c}">{esc(name)}</font>'


class CodeBox(Flowable):
    """Monospace lines drawn one by one: no wrapping, no shaping, real spaces, so copy-paste gives the exact text."""

    def __init__(self, lines, caption):
        super().__init__()
        self.lines, self.caption = lines, caption
        self.lh = CODE_SIZE * 1.55
        for ln in lines:
            assert ln.isascii(), f"non-ASCII character in command: {ln!r}"
            w = pdfmetrics.stringWidth(ln, "Mono", CODE_SIZE)
            assert w <= FRAME_W - 2 * CODE_PAD - 4, f"command too long for one line ({w:.0f} pt): {ln}"

    def wrap(self, aw, ah):
        self.width = aw
        self.height = 13 + len(self.lines) * self.lh + 2 * CODE_PAD - 3
        return self.width, self.height

    def draw(self):
        c = self.canv
        box_h = len(self.lines) * self.lh + 2 * CODE_PAD - 3
        c.setFillColor(MUTED)
        c.setFont("M-SB", 7.2)
        c.drawString(0, box_h + 4, self.caption.upper())
        c.setFillColor(CODEBG)
        c.setStrokeColor(RULE)
        c.roundRect(0, 0, self.width, box_h, 4, stroke=1, fill=1)
        c.setFillColor(ACCENT)
        c.rect(0, 0, 2.2, box_h, stroke=0, fill=1)
        c.setFillColor(INK)
        c.setFont("Mono", CODE_SIZE)
        y = box_h - CODE_PAD - CODE_SIZE + 1.5
        for ln in self.lines:
            c.drawString(CODE_PAD + 2, y, ln)
            y -= self.lh


def meta_table(rows):
    data = [[Paragraph(k.upper(), label), Paragraph(v, cell)] for k, v in rows]
    t = Table(data, colWidths=[30 * mm, FRAME_W - 30 * mm])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LINEBELOW", (0, 0), (-1, -2), 0.5, RULE),
                           ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
                           ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 6)]))
    return t


def box(flowables, bg, line, width=None):
    t = Table([[flowables]], colWidths=[width or FRAME_W])
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), bg), ("LINEBEFORE", (0, 0), (0, -1), 2.2, line),
                           ("TOPPADDING", (0, 0), (-1, -1), 7), ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
                           ("LEFTPADDING", (0, 0), (-1, -1), 10), ("RIGHTPADDING", (0, 0), (-1, -1), 10)]))
    return t


def bullets(items, style=cell):
    return [Paragraph(fmt(t), style, bulletText="•") for t in items]


def numbered(items, style=cell):
    return [Paragraph(fmt(t), style, bulletText=f"{i}.") for i, t in enumerate(items, 1)]


def img(name, width):
    path = os.path.join(IMG, name)
    w, h = PILImage.open(path).size
    i = Image(path, width=width, height=width * h / w)
    i.hAlign = "CENTER"
    return i


# ---------- the scenario ----------
GW = "http://localhost:8080"
STEPS = [
    dict(act="Act 1 · The platform", n=1, title="Start the platform", who="PowerShell", protos=["Docker"],
         cdc="Partie B: « Emballez chaque microservice dans un conteneur Docker [...] Créez un Dockerfile pour chaque microservice. »",
         tool="Docker Desktop and Windows PowerShell, in the project folder.",
         where="`docker-compose.yml`; one Dockerfile per service: `services/*/Dockerfile`, `gateway/Dockerfile`, `web/Dockerfile`, `simulator/Dockerfile`.",
         do=["Start Docker Desktop and wait until it says it is running.",
             "In PowerShell window 1, run the two commands below. Run `docker compose ps` again after about 30 seconds."],
         cmds=[("PowerShell window 1 · project folder", ["docker compose up --build -d", "docker compose ps"]),
               ("Only if the gateway shows no 0.0.0.0 port", ["docker compose up -d --force-recreate gateway"])],
         expect=["8 containers: `keycloak`, `legacy-bridge`, `homecare-portal`, `virtual-ward`, `telemetry-hub`, `care-orchestrator`, `web-client`, `gateway`.",
                 "Keycloak and the 5 services show **(healthy)**.",
                 "In the PORTS column, only `gateway` has published ports: `0.0.0.0:8080->8080` and `0.0.0.0:9090->9090`."],
         point="Each microservice runs in its own container, built from its own Dockerfile; only the gateway is reachable from outside."),
    dict(n=2, title="One entry point: the API gateway", who="PowerShell", protos=["Gateway"],
         cdc="Partie B: « Une API Gateway centralisant les accès. »",
         tool="PowerShell with `curl.exe` (type `curl.exe`, not `curl`: in Windows PowerShell, `curl` is another command).",
         where="`gateway/envoy.yaml`: routes per protocol, `jwt_authn` (token check) and `rbac` (role check) filters.",
         do=["Call the REST API without signing in."],
         cmds=[("PowerShell window 1", ["curl.exe -i http://localhost:8080/api/v1/patients"])],
         expect=["`HTTP/1.1 401 Unauthorized`, header `server: envoy`, body `Jwt is missing`.",
                 "The services have no published port (step 1), so this is the only way in: Envoy answers before any service is reached."],
         point="All outside traffic, from the browser and from the home kits, goes through one gateway that checks the Keycloak token."),
    dict(n=3, title="The four contracts", who="Browser", protos=["REST", "SOAP", "GraphQL", "gRPC"],
         cdc="Partie B: « Produire la documentation technique : OpenAPI pour REST, WSDL pour SOAP, SDL pour GraphQL, .proto pour gRPC. »",
         tool="Browser (Swagger UI and the WSDL are public pages) and a code editor for the two other files.",
         where="`contracts/openapi/homecare-portal.yaml`, `contracts/wsdl/legacy-bridge.wsdl`, `contracts/graphql/virtual-ward.graphqls`, `contracts/proto/telemetry.proto`. Each service loads its contract when it starts (for example `services/homecare-portal/server.js`, line `const SPEC`).",
         do=["Open the two addresses below in the browser.",
             "Open the SDL and the .proto file in the editor."],
         cmds=[("Browser addresses", [f"{GW}/api/docs", f"{GW}/soap/legacy?wsdl"])],
         expect=["Swagger UI lists the REST resources: patients, caregivers, visit slots, visits, symptom reports, supply requests, notifications.",
                 "The WSDL shows the CNAM operations, for example `consulterStatutAPCI`, `demanderAccordPrealable`, `obtenirCompteRenduSortieCertifie`.",
                 "The SDL has `Query`, `Mutation` and `Subscription`; the .proto has the `TelemetryHub` service with unary, server-streaming, client-streaming and bidirectional methods."],
         point="Contract-first: the contracts are written first and read by the services at runtime, with no generated code."),
    dict(act="Act 2 · Admission", n=4, title="Sign in: one web client, one menu per role", who="Browser", protos=["Keycloak", "Gateway"],
         cdc="§I: « les exposer via un client web unique [...] permettre aux praticiens, aux patients et aux administrateurs [...] ». Partie B: « Un client Web consommant les services via la Gateway. »",
         tool="Chrome at the address below. Each tab can hold a different user: open new tabs with Ctrl+T and type the address (do not duplicate a tab).",
         where="`web/app.js` (menus per role), `web/auth.js` (sign-in), `keycloak/realm-homeward.json` (users and roles).",
         do=["Open the address and click the demo account **admin.ward** (password `admin123`).",
             "Optional: press F12, tab Network. Every call goes to `localhost:8080`, the gateway."],
         cmds=[("Browser address", [GW])],
         expect=["The sign-in page lists 5 demo accounts (2 patients, a nurse, a physician, an administrator).",
                 "The administrator's menu shows **Admission, Workflows, Coverage, Capacity**. A patient, a nurse or a physician gets a different menu."],
         point="One web client for patients, practitioners and administrators; Keycloak issues the token and the role decides the menu."),
    dict(n=5, title="Admit the patient: workflow WF-1 (saga)", who="admin.ward", protos=["Orchestrator", "SOAP", "REST", "GraphQL", "gRPC"],
         cdc="Partie A: « les services [...] sont orchestrés via un service qui modélise un processus métier [...] un intégrateur qui centralisera les appels aux différents services ».",
         tool="Browser, administrator tab, menu Admission.",
         where="`services/care-orchestrator/workflows.js` (WF-1 and its compensations), `contracts/openapi/care-orchestrator.yaml`.",
         do=["Insured person: **Mohamed Ben Salah: heart failure, APCI recognized**. Zone: **TUNIS-NORD**.",
             "Click **Start admission** and watch the step log fill in.",
             "Keep this tab open: the command at the bottom starts the home kit in step 8."],
         expect=["10 steps, all **Done**, status **Completed**.",
                 "Steps 1 to 3 are **SOAP** (certified discharge summary, APCI coverage, prior authorization `AP1-2026-000001`).",
                 "Then **REST** (portal profile, caregiver), **GraphQL** (care episode and plan), **gRPC** (home monitoring with 4 rules), **REST** (3 visits), **GraphQL** (ward board), **REST** (welcome message).",
                 "Under the log: the patient ID and the home-kit command."],
         point="The orchestrator chains the four protocols in one business process. Each step that creates something registers its undo, so a failure rolls back in reverse order (a saga).",
         img=("demo-05-wf1.png", "side")),
    dict(n=6, title="The SOAP legacy service: insurance rights (CNAM)", who="admin.ward", protos=["SOAP"],
         cdc="§II: « SOAP : données certifiées, assurances ou systèmes legacy existants. » Service 1: « La vérification des droits d'assurance et de la couverture médicale ».",
         tool="Browser, administrator tab, menu Coverage (it shows the raw SOAP messages).",
         where="`contracts/wsdl/legacy-bridge.wsdl`, `services/legacy-bridge/server.js` (WS-Security, typed faults).",
         do=["APCI status: Insured ID `1000000001`, condition `APCI-CARDIOPATHIE`, click **Ask CNAM**.",
             "Open **SOAP request (WS-Security header included)**.",
             "Replace the ID with `9999999999` and click **Ask CNAM** again."],
         expect=["`statut` Reconnue, `droitsOuverts` true, `tauxPriseEnCharge` 100.",
                 "The request carries a `wsse:Security` header with a `UsernameToken` (account `guichet`).",
                 "With `9999999999`: a typed SOAP Fault, code `AssureInconnu`, message « Assure 9999999999 inconnu »."],
         point="A strict WSDL, WS-Security and typed business faults: what an institutional legacy system expects.",
         img=("demo-06-soap.png", "side")),
    dict(act="Act 3 · The patient at home", n=7, title="The patient portal: CRUD on appointments", who="patient.bensalah", protos=["REST"],
         cdc="§II: « REST : service exposant des ressources CRUD (portail & rendez-vous patient). » Service 2: « La consultation des créneaux disponibles et la prise/modification de rendez-vous médicaux (CRUD). »",
         tool="Browser, new tab (Ctrl+T), demo account **patient.bensalah** (password `patient123`). F12, tab Network, filter `visits`.",
         where="`contracts/openapi/homecare-portal.yaml`, `services/homecare-portal/server.js`.",
         do=["**My care**: the 3 visits booked by the admission and the welcome message (read).",
             "**Book a visit**: type Nurse visit, click a free slot (create).",
             "**My care**: click **Move** on that visit and pick another slot (update), then **Cancel** it (delete)."],
         expect=["The list changes after each action.",
                 "Network shows `GET /api/v1/visits` (200), `POST /api/v1/visits` (201), `PATCH /api/v1/visits/{id}` (200), `DELETE /api/v1/visits/{id}` (204).",
                 "Each menu item opens its own page: My care, Book a visit, Check-in, Supplies, My readings."],
         point="A resource API: the four HTTP verbs map to create, read, update and delete, and the OpenAPI contract is checked on every request."),
    dict(act="Act 4 · An alert at home", n=8, title="Start the virtual home kit (gRPC streaming)", who="PowerShell", protos=["gRPC", "gRPC-Web"],
         cdc="§II: « gRPC : service pour communication rapide ou streaming temps réel ». Service 4: « Le streaming continu de données biométriques [...] Ici un capteur IoT virtuel n'est qu'un simple script. »",
         tool="PowerShell window 2 (it stays busy while the kit runs), and the patient tab.",
         where="`simulator/simulate.py` (the virtual sensor, bidirectional `DeviceSession` stream to port 9090), `contracts/proto/telemetry.proto`, `services/telemetry-hub/server.js`.",
         do=["Copy the command shown under the admission result (step 5): it already contains the patient ID. Paste it in PowerShell window 2.",
             "Or type it with the two lines below, after pasting the patient ID between the quotes.",
             "The first run builds the kit's image (about a minute).",
             "In the patient tab, open **My readings**."],
         cmds=[("PowerShell window 2 · alternative to copying from the admission screen",
                ['$ID = "paste-the-patient-ID-here"',
                 "docker compose run --rm simulator --patient $ID --kit HEART_FAILURE --scenario hf-decompensation"])],
         expect=["The kit prints `HEART_FAILURE kit for patient ... -> gateway:9090 (bidi, ...)`, then `<- hub: Monitoring active (4 rules)`.",
                 "Then one line per set of readings, for example `[sim + 9.6 h] BODY_WEIGHT=78.5 HEART_RATE=72.9 ...`. The weight rises: 1 real minute = 2 simulated days.",
                 "**My readings** updates by itself (gRPC-Web server streaming, `WatchVitals`)."],
         point="The sensor is a simple script, as the CDC allows. It streams over native gRPC to the gateway's port 9090; the browser receives the same values through gRPC-Web."),
    dict(n=9, title="The urgent alert reaches the physician", who="dr.ayari", protos=["gRPC-Web"],
         cdc="Service 4: « La détection immédiate et l'envoi d'alertes prioritaires en cas de dépassement de seuils critiques ». Partie A, step 1: « Recevoir une alerte temps réel [...] via gRPC. »",
         tool="Browser, new tab, demo account **dr.ayari** (password `doctor123`), menu Live alerts.",
         where="`services/telemetry-hub/server.js` (thresholds and trends, `SubscribeAlerts` stream), `web/grpc-web.js`.",
         do=["Open **Live alerts** and wait, without reloading the page (about 30 to 60 seconds)."],
         expect=["A new line appears by itself: **Weight +2 kg within 3 days**, Mohamed Ben Salah, rule `HF-WEIGHT-TREND`, badge **Urgent**.",
                 "More lines follow about every 20 seconds while the weight stays high."],
         point="The hub detects the trend in the stream and pushes a priority alert at once, to the physician and to the orchestrator.",
         img=("demo-09-alert.png", "wide")),
    dict(n=10, title="WF-2: the CDC's example workflow, run automatically", who="admin.ward", protos=["Orchestrator", "gRPC", "GraphQL", "REST", "SOAP"],
         cdc="Partie A, the example: « Pour la prise en charge automatisée d'une alerte médicale à domicile » (steps 1 to 4).",
         tool="Browser, administrator tab, menu Workflows; then the patient tab, menu My care.",
         where="`services/care-orchestrator/workflows.js` (WF-2: correlation, protocol per severity, degraded mode).",
         do=["In **Workflows**, click the **Escalation** row just above the Admission row: it is the first alert.",
             "In the patient tab, open **My care**."],
         expect=["11 steps, all **Done**, status **Completed** (the table below maps them to the CDC).",
                 "The Escalation rows above it are the repeated alerts: each joins the open case in 4 steps (receive, look for a case, attach, acknowledge) and books no second visit.",
                 "My care shows a new **Nurse visit**, badges **Urgent** and **Confirmed**, with the reason « Weight +2 kg within 3 days ». The inbox has the message for the caregiver."],
         table=[["CDC Partie A", "HomeWard WF-2 steps", "Protocol"],
                ["1. Recevoir une alerte temps réel via gRPC", "1 Receive alert", "gRPC"],
                ["2. Consulter le dossier patient et la couverture via SOAP", "2 Look for an open case · 3 Load care protocol · 4 Read patient profile · 5 Check prior authorization · 6 Amendment for the urgent act", "GraphQL, REST, SOAP"],
                ["3. Réserver un créneau d'urgence via REST", "7 Book urgent nurse visit · 8 Notify caregiver", "REST"],
                ["4. Afficher la fiche d'intervention sur le tableau de bord via GraphQL", "9 Open escalation case", "GraphQL"],
                ["(added)", "10 Acknowledge alert · 11 Intensify monitoring", "gRPC"]],
         point="No human action between the reading and the booked visit. If the SOAP system is down, the visit is still booked and the case is flagged « coverage to regularize »: an emergency is never blocked by insurance.",
         img=("demo-10-wf2.png", "side")),
    dict(n=11, title="The physician's dashboard (GraphQL)", who="dr.ayari", protos=["GraphQL", "gRPC-Web"],
         cdc="§II: « GraphQL : service permettant des requêtes personnalisées pour le tableau de bord médical. » Service 3: extraction « en une seule requête », « filtrage dynamique des patients par service hospitalier, pathologie ou niveau de risque », « agrégation à la demande ».",
         tool="Browser, physician tab, menus Ward board and Patient 360. F12, tab Network, filter `graphql`, click a request, tab Payload.",
         where="`contracts/graphql/virtual-ward.graphqls` (`episodes(filter)`, `episode`, `wardStats`, subscription `escalationOpened`), `services/virtual-ward/server.js`.",
         do=["**Ward board**: Condition `HEART_FAILURE`, click **Apply**; then try Risk `HIGH` and a Zone.",
             "**Patient 360**: pick Mohamed Ben Salah.",
             "In Network, click the `graphql` request whose Payload starts with `query($id: ID!)`."],
         expect=["The board shows the totals (active episodes, open cases, risk H / M / L) and Ben Salah with risk **High**, last alert **Urgent**.",
                 "Patient 360 shows profile, diagnoses, coverage, care plan and its rules, care team and the escalation case, with live vitals beside them (gRPC-Web).",
                 "The Payload is **one** query, `episode(id: ...) { summary carePlan careTeam notes escalations ... }`: the client asks for exactly the fields the screen needs."],
         point="Filters and totals are computed by the GraphQL service on demand; the board also refreshes itself through a subscription when a case opens.",
         img=("demo-11-board.png", "wide")),
    dict(act="Act 5 · Security", n=12, title="Each role stays in its lane", who="PowerShell", protos=["Gateway", "Keycloak", "REST"],
         cdc="Partie B: « Une API Gateway centralisant les accès ». §I: praticiens, patients et administrateurs.",
         tool="PowerShell window 1, `curl.exe`.",
         where="`gateway/envoy.yaml` (`jwt_authn`, `rbac` per route), `services/homecare-portal/server.js` (`ownPatient`: a patient only reaches his own records), `keycloak/realm-homeward.json`.",
         do=["Sign in as the patient from the command line (first box), then run the three checks (second box)."],
         cmds=[("PowerShell window 1 · sign in as patient.bensalah",
                ['$KC = "http://localhost:8080/auth/realms/homeward/protocol/openid-connect/token"',
                 '$F = "grant_type=password&client_id=homeward-web"',
                 "$R = curl.exe -s $KC -d $F -d username=patient.bensalah -d password=patient123",
                 '$H = "Authorization: Bearer " + ($R | ConvertFrom-Json).access_token']),
               ("PowerShell window 1 · three checks",
                ["(curl.exe -s -H $H http://localhost:8080/api/v1/patients | ConvertFrom-Json).lastName",
                 "curl.exe -s -i -H $H http://localhost:8080/graphql",
                 "curl.exe -s -i -H $H http://localhost:8080/orchestrator/v1/workflows"])],
         expect=["Check 1 prints only `Ben Salah`: the REST service returns this patient's own records.",
                 "Checks 2 and 3 print `HTTP/1.1 403 Forbidden` and `RBAC: access denied`: the ward board is for the care team, workflows for the administrator."],
         point="Three layers: the gateway checks the token (401), then the role (403), and the service checks that the record is the patient's own."),
]

COVERAGE = [  # CDC element, where in the CDC, steps
    ("At least 4 services, one per protocol", "§II Travail demandé", "3, 5, 6, 7, 8, 11"),
    ("SOAP: certified data, insurance, legacy", "§II, Service 1", "5, 6"),
    ("REST: CRUD resources (portal, appointments)", "§II, Service 2", "7"),
    ("GraphQL: custom queries for the dashboard", "§II, Service 3", "11"),
    ("gRPC: real-time streaming, urgent alerts", "§II, Service 4", "8, 9"),
    ("Orchestration of a business process", "Partie A", "5 (WF-1), 10 (WF-2)"),
    ("API gateway centralizing access", "Partie B", "1, 2, 12"),
    ("One web client, through the gateway, for 3 kinds of users", "§I, Partie B", "4, 7, 9, 11"),
    ("A Docker container and a Dockerfile per microservice", "Partie B", "1"),
    ("OpenAPI, WSDL, SDL, .proto", "Partie B", "3"),
]

END_CMDS = [("To stop · PowerShell window 2: press Ctrl+C, then in window 1", ["docker compose down"]),
            ("To replay the demo from zero (also deletes the demo data)", ["docker compose down -v", "docker compose up --build -d"])]

EXTRA = [  # if the professor asks for more
    ("Coverage refused", "Admission of **Sana Mejri: rights closed**.", "Status **Rejected** after the SOAP steps; nothing is created in the other services."),
    ("Authorization under review", "Admission of **Hedi Gharbi: COPD**.", "A step **Poll authorization under review** appears, then the admission completes."),
    ("Saga compensation", "Stop the hub (box below), admit **Amira Trabelsi**, then start the hub again.", "**Activate home monitoring** fails; the steps before it are undone in reverse order (episode cancelled, profile deactivated, authorization cancelled)."),
]
EXTRA_CMDS = [("Saga compensation · PowerShell window 1", ["docker compose stop telemetry-hub", "docker compose start telemetry-hub"])]


# ---------- page furniture ----------
def on_page(c, doc):
    c.saveState()
    c.setStrokeColor(RULE)
    c.setLineWidth(0.6)
    c.line(MARGIN, PAGE_H - 11 * mm, PAGE_W - MARGIN, PAGE_H - 11 * mm)
    c.setFont("M-SB", 7.4)
    c.setFillColor(MUTED)
    c.drawString(MARGIN, PAGE_H - 9.3 * mm, "HOMEWARD · DEMO SCENARIO")
    c.drawRightString(PAGE_W - MARGIN, PAGE_H - 9.3 * mm, "SOC PROJECT · ING GINF 2026-2027")
    c.setFont("M", 7.4)
    c.drawRightString(PAGE_W - MARGIN, 9 * mm, f"{doc.page}")
    c.drawString(MARGIN, 9 * mm, "Commands: docs/demo-commands.txt")
    c.restoreState()


def step_header(s):
    num = Table([[Paragraph(f'<font name="M-B" size="12" color="white">{s["n"]}</font>', ParagraphStyle("n", alignment=TA_CENTER, leading=14))]],
                colWidths=[9 * mm], rowHeights=[9 * mm])
    num.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), ACCENT), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                             ("ROUNDEDCORNERS", [4.5, 4.5, 4.5, 4.5])]))
    chips = " &nbsp; ".join(chip(p) for p in s["protos"])
    right = Paragraph(f'<font name="M-SB" size="7.6" color="#5a6178">{esc(s["who"].upper())}</font><br/>{chips}',
                      ParagraphStyle("r", parent=small, alignment=2, leading=11))
    t = Table([[num, Paragraph(esc(s["title"]), steptitle), right]], colWidths=[12 * mm, FRAME_W - 12 * mm - 62 * mm, 62 * mm])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LEFTPADDING", (0, 0), (-1, -1), 0),
                           ("RIGHTPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 2)]))
    return t


def expected_box(s, width):
    items = [Paragraph("EXPECTED RESULT", ParagraphStyle("eh", parent=label, textColor=OKLINE)), Spacer(1, 2)]
    items += bullets(s["expect"])
    if s.get("point"):
        items += [Spacer(1, 5), Paragraph("POINT TO MAKE", label), Paragraph(fmt(s["point"]), cell)]
    return box(items, OKBG, OKLINE, width)


def map_table(rows):
    data = [[Paragraph(fmt(c), cellb if i == 0 else cell) for c in r] for i, r in enumerate(rows)]
    t = Table(data, colWidths=[62 * mm, FRAME_W - 62 * mm - 28 * mm, 28 * mm])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("BACKGROUND", (0, 0), (-1, 0), SOFT),
                           ("LINEBELOW", (0, 0), (-1, -1), 0.5, RULE), ("TOPPADDING", (0, 0), (-1, -1), 4),
                           ("BOTTOMPADDING", (0, 0), (-1, -1), 4), ("LEFTPADDING", (0, 0), (-1, -1), 5)]))
    return t


def step_flowables(s):
    head = [step_header(s), Spacer(1, 7),
            meta_table([("CDC reference", fmt(s["cdc"])), ("Tool", fmt(s["tool"])), ("Tested in the project", fmt(s["where"]))]),
            Spacer(1, 8), Paragraph("DO", label), Spacer(1, 1)] + numbered(s["do"])
    out = head[:]
    for caption, lines in s.get("cmds", []):
        out += [Spacer(1, 7), CodeBox(lines, caption)]
    out.append(Spacer(1, 9))
    pic = s.get("img")
    if pic and pic[1] == "side":
        left_w = FRAME_W - 74 * mm
        t = Table([[expected_box(s, left_w - 6 * mm), img(pic[0], 70 * mm)]], colWidths=[left_w, 74 * mm])
        t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0),
                               ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))
        out.append(t)
    else:
        out.append(expected_box(s, FRAME_W))
        if pic:
            out += [Spacer(1, 8), img(pic[0], FRAME_W)]
    if s.get("table"):
        out += [Spacer(1, 8), Paragraph("WF-2 NEXT TO THE CDC EXAMPLE", label), Spacer(1, 3), map_table(s["table"])]
    return out


def build_pdf():
    doc = SimpleDocTemplate(OUT_PDF, pagesize=A4, leftMargin=MARGIN, rightMargin=MARGIN, topMargin=17 * mm, bottomMargin=16 * mm,
                            title="HomeWard demo scenario", author="Wassim Kraiem, Firas Hizem", subject="SOC project demo for the CDC")
    S = []
    S += [Spacer(1, 6), Paragraph("HomeWard demo scenario", h1), Spacer(1, 6),
          Paragraph("One patient's journey through the platform, showing each element the CDC asks for", sub), Spacer(1, 4),
          Paragraph("SOC project · ING GINF 3rd year 2026-2027 · Wassim Kraiem and Firas Hizem", small), Spacer(1, 14)]
    story = ("Mohamed Ben Salah, a heart-failure patient, leaves hospital. The administrator admits him to the virtual ward (WF-1), "
             "which checks his insurance over SOAP and sets up his portal, care plan and monitoring. At home he books a visit on "
             "the portal, and his kit starts streaming vital signs. His weight rises, an urgent alert fires, and WF-2 checks his "
             "coverage, books an urgent nurse visit and opens a case on the physician's board, with no one touching a button. "
             "All along, the gateway keeps each role to what it may see.")
    S += [box([Paragraph("THE STORY", label), Spacer(1, 2), Paragraph(story, cell)], SOFT, ACCENT), Spacer(1, 12)]
    S += [Paragraph("Before the demo", h2)]
    S += bullets(["**Docker Desktop** running; **Windows PowerShell** open in the project folder (window 1). A second window is needed from step 8.",
                  "**Chrome**: each tab can hold a different user. Open a new tab with Ctrl+T and type the address; do not duplicate a tab.",
                  "**Copying commands**: each command sits alone on one line in a grey box, in plain ASCII. The same boxes, with the same numbers, "
                  "are in `docs/demo-commands.txt`; copying from that text file is the safest way.",
                  "Type `curl.exe`, not `curl`: in Windows PowerShell, `curl` is another command.",
                  "Duration: about 15 minutes. Accounts: `admin.ward` / `admin123`, `patient.bensalah` / `patient123`, `dr.ayari` / `doctor123`."], body)
    S += [Spacer(1, 12), Paragraph("What the professor will see", h2)]
    data = [[Paragraph("CDC requirement", cellb), Paragraph("In the CDC", cellb), Paragraph("Steps", cellb)]]
    data += [[Paragraph(fmt(a), cell), Paragraph(fmt(b), cell), Paragraph(fmt(c), cell)] for a, b, c in COVERAGE]
    t = Table(data, colWidths=[FRAME_W - 72 * mm, 36 * mm, 36 * mm], repeatRows=1)
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), SOFT), ("LINEBELOW", (0, 0), (-1, -1), 0.5, RULE),
                           ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 4),
                           ("BOTTOMPADDING", (0, 0), (-1, -1), 4), ("LEFTPADDING", (0, 0), (-1, -1), 5)]))
    S += [t, Spacer(1, 12), Paragraph("How to read a step", h2),
          Paragraph("Each step names its <b>CDC reference</b> (quoted from the cahier des charges), the <b>tool</b> used, the place "
                    "<b>tested in the project</b>, what to <b>do</b>, the <b>commands</b> if any, and the <b>expected result</b>, "
                    "with one point to make to the professor.", body)]
    S += [PageBreak()]
    for k, s in enumerate(STEPS):
        lead = [Spacer(1, 18 if k else 0)]
        if s.get("act"):
            lead += [Paragraph(esc(s["act"].upper()), act), Spacer(1, 5)]
        S += [KeepTogether(lead + step_flowables(s))]
    S += [PageBreak(), Paragraph("Stop, or replay from zero", h2)]
    for caption, lines in END_CMDS:
        S += [KeepTogether([CodeBox(lines, caption)]), Spacer(1, 8)]
    S += [Spacer(1, 8), Paragraph("If the professor asks for more", h2)]
    data = [[Paragraph("Case", cellb), Paragraph("Do", cellb), Paragraph("Expected result", cellb)]]
    data += [[Paragraph(fmt(a), cell), Paragraph(fmt(b), cell), Paragraph(fmt(c), cell)] for a, b, c in EXTRA]
    t = Table(data, colWidths=[36 * mm, 62 * mm, FRAME_W - 98 * mm])
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), SOFT), ("LINEBELOW", (0, 0), (-1, -1), 0.5, RULE),
                           ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 4),
                           ("BOTTOMPADDING", (0, 0), (-1, -1), 4), ("LEFTPADDING", (0, 0), (-1, -1), 5)]))
    S += [t, Spacer(1, 10)]
    for caption, lines in EXTRA_CMDS:
        S += [KeepTogether([CodeBox(lines, caption)])]
    S += [Spacer(1, 10), Paragraph(fmt("Every scenario also runs automatically with `node scripts/e2e.mjs --chaos` (needs Node 22 on the computer; see the README)."), small)]
    doc.build(S, onFirstPage=on_page, onLaterPages=on_page)


def build_txt():
    out = ["HomeWard demo scenario - commands",
           "Windows PowerShell, in the project folder. Copy one block at a time.",
           "Lines starting with # are comments. Same numbering as docs/HomeWard-Demo-Scenario.pdf.", ""]
    for s in STEPS:
        for caption, lines in s.get("cmds", []):
            out += [f"# Step {s['n']} - {s['title']} - {caption}".replace("\u00b7", "-")] + lines + [""]
    for caption, lines in END_CMDS + EXTRA_CMDS:
        out += [f"# {caption}".replace("\u00b7", "-")] + lines + [""]
    text = "\n".join(out)
    assert text.isascii(), "the commands file must be plain ASCII"
    with open(OUT_TXT, "w", newline="\r\n") as f:  # Windows line endings: opens cleanly in Notepad
        f.write(text)


if __name__ == "__main__":
    build_txt()
    build_pdf()
    print("wrote", OUT_PDF, "and", OUT_TXT)
