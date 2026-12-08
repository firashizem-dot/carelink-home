"""Builds docs/HomeWard-Test-Guide.pdf: the step-by-step workflow to test every scenario.
Run: pip install reportlab && python scripts/build-test-guide.py   (uses the DejaVu fonts of Linux)."""
from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle, Preformatted)

F = "/usr/share/fonts/truetype/dejavu/"
pdfmetrics.registerFont(TTFont("Sans", F + "DejaVuSans.ttf"))
pdfmetrics.registerFont(TTFont("Sans-Bold", F + "DejaVuSans-Bold.ttf"))
pdfmetrics.registerFont(TTFont("Mono", F + "DejaVuSansMono.ttf"))
pdfmetrics.registerFontFamily("Sans", normal="Sans", bold="Sans-Bold", italic="Sans", boldItalic="Sans-Bold")

ACCENT = colors.HexColor("#3651e8"); NAVY = colors.HexColor("#0d1f4f"); SOFT = colors.HexColor("#eef1ff")
LINE = colors.HexColor("#d9deea"); MUTED = colors.HexColor("#5b6478"); CODEBG = colors.HexColor("#f2f4f9")
PROTO = {"SOAP": "#7c4ddb", "REST": "#ea6a1f", "GraphQL": "#d6357f", "gRPC": "#0e9f8a", "gRPC-Web": "#0e9f8a", "Keycloak": "#475569", "Gateway": "#475569"}

body = ParagraphStyle("body", fontName="Sans", fontSize=9.5, leading=13.5, alignment=TA_LEFT)
small = ParagraphStyle("small", parent=body, fontSize=8.5, leading=11.5)
cell = ParagraphStyle("cell", parent=body, fontSize=8.6, leading=11.6)
cellb = ParagraphStyle("cellb", parent=cell, fontName="Sans-Bold")
h1 = ParagraphStyle("h1", fontName="Sans-Bold", fontSize=15, leading=19, textColor=NAVY, spaceBefore=6, spaceAfter=6)
h2 = ParagraphStyle("h2", fontName="Sans-Bold", fontSize=11.5, leading=15, textColor=ACCENT, spaceBefore=10, spaceAfter=4)
note = ParagraphStyle("note", parent=small, textColor=MUTED)
code = ParagraphStyle("code", fontName="Mono", fontSize=7.8, leading=10.5, backColor=CODEBG, borderPadding=(5, 6, 5, 6), leftIndent=6, rightIndent=6, spaceBefore=4, spaceAfter=8)


def P(t, s=body): return Paragraph(t, s)
def C(t): return Preformatted(t, code)
def tag(p): return f'<font color="{PROTO.get(p, "#475569")}"><b>{p}</b></font>'
def tags(*ps): return " · ".join(tag(p) for p in ps)


def steps(rows, widths=(8 * mm, 72 * mm, 83 * mm, 11 * mm)):
    """A test table: # | Action | Expected result | ☐"""
    data = [[P("#", cellb), P("Do this", cellb), P("Expected result", cellb), P("OK", cellb)]]
    for k, (a, e) in enumerate(rows, 1):
        data.append([P(str(k), cell), P(a, cell), P(e, cell), P("☐", cell)])
    t = Table(data, colWidths=widths, repeatRows=1)
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), SOFT), ("VALIGN", (0, 0), (-1, -1), "TOP"),
                           ("LINEBELOW", (0, 0), (-1, -1), 0.4, LINE), ("BOX", (0, 0), (-1, -1), 0.6, LINE),
                           ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4)]))
    return t


def grid(header, rows, widths):
    data = [[P(h, cellb) for h in header]] + [[P(c, cell) for c in r] for r in rows]
    t = Table(data, colWidths=widths, repeatRows=1)
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), SOFT), ("VALIGN", (0, 0), (-1, -1), "TOP"),
                           ("LINEBELOW", (0, 0), (-1, -1), 0.4, LINE), ("BOX", (0, 0), (-1, -1), 0.6, LINE),
                           ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4)]))
    return t


def test(tid, title, meta, intro, rows, after=None):
    block = [P(f"{tid} · {title}", h2), P(meta, note)]
    if intro: block += [Spacer(1, 3), P(intro, small)]
    block += [Spacer(1, 4), steps(rows)]
    if after: block += after
    return [KeepTogether(block)]


def on_page(c, doc):
    c.saveState()
    c.setFillColor(ACCENT); c.rect(0, A4[1] - 8 * mm, A4[0], 8 * mm, stroke=0, fill=1)
    c.setFillColor(colors.white); c.setFont("Sans-Bold", 8.5); c.drawString(18 * mm, A4[1] - 5.4 * mm, "HomeWard · test workflow for all scenarios")
    c.setFillColor(MUTED); c.setFont("Sans", 8)
    c.drawString(18 * mm, 10 * mm, "Synthetic data only · ENICAR ING GINF 3rd year · SOC project")
    c.drawRightString(A4[0] - 18 * mm, 10 * mm, f"Page {doc.page}")
    c.restoreState()


S = []
# ------------------------------------------------------------------ cover
S += [Spacer(1, 10 * mm), P("HomeWard", ParagraphStyle("t", fontName="Sans-Bold", fontSize=30, leading=34, textColor=NAVY)),
      P("Test workflow for all scenarios", ParagraphStyle("t2", fontName="Sans", fontSize=17, leading=22, textColor=ACCENT)),
      Spacer(1, 6),
      P("A step-by-step guide to check the whole platform by hand: sign-in and access rules, the admission workflow (WF-1), "
        "the escalation workflow (WF-2), the daily features of each role, and the four protocols. Each test lists what to do, "
        "what you should see, and a box to tick. The same scenarios also run automatically with <font face='Mono'>scripts/e2e.mjs</font> (Part F)."),
      Spacer(1, 8),
      grid(["Part", "What it checks", "Tests"], [
          ["0", "Setup: start the stack, accounts, time scale", "S1"],
          ["A", "Authentication (Keycloak) and access rules at the gateway and in the services", "A1–A8"],
          ["B", "WF-1 admission saga: approved, refused, under review, pending, compensated", "B1–B5"],
          ["C", "WF-2 escalation (the alert → intervention workflow): URGENT, CRITICAL, WATCH, correlation, legacy down", "C1–C6"],
          ["D", "Daily features per role: patient, nurse, physician, administrator", "D1–D4"],
          ["E", "Protocols and contracts: OpenAPI, WSDL, GraphQL, gRPC, device port", "E1–E5"],
          ["F", "Automated run of the acceptance scenarios and sign-off", "F1"],
      ], [14 * mm, 132 * mm, 28 * mm]),
      Spacer(1, 8),
      P("<b>Legend.</b> Protocols are coloured: " + tags("SOAP", "REST", "GraphQL", "gRPC", "Keycloak") + ". "
        "Commands are for <b>Windows PowerShell</b> in the project folder (they also work in a Linux or macOS shell; there, use <font face='Mono'>curl</font> instead of "
        "<font face='Mono'>curl.exe</font>). Replace <font face='Mono'>&lt;patientId&gt;</font> with the ID shown at the end of an admission.", small),
      Spacer(1, 6),
      P("<b>Simulated time.</b> The platform runs 2,880 times faster than real time: 1 real minute = 2 simulated days, so 24 simulated hours = 30 real seconds. "
        "Trends that take days in real life show up in about a minute.", small)]

# ------------------------------------------------------------------ setup
S += [PageBreak(), P("Part 0 · Setup", h1)]
S += test("S1", "Start the platform", "Roles: none · " + tags("Gateway", "Keycloak"),
          "Close any other program that uses port 8080 first (for example another Docker project).", [
              ("Run <font face='Mono'>docker compose up --build -d</font>.", "All images build; the command returns to the prompt."),
              ("Run <font face='Mono'>docker compose ps</font> (repeat after about 30 s).",
               "8 containers <b>Up</b>: keycloak and the 5 services show <b>(healthy)</b>; web-client and gateway show <b>Up</b>. "
               "The gateway's PORTS column shows <font face='Mono'>0.0.0.0:8080-&gt;8080</font> and <font face='Mono'>0.0.0.0:9090-&gt;9090</font>. "
               "No other container publishes a port."),
              ("Open <font face='Mono'>http://localhost:8080</font> in a browser.", "The HomeWard sign-in page appears with 5 demo accounts."),
          ], after=[Spacer(1, 6), C("docker compose up --build -d\ndocker compose ps\n# if the gateway shows no 0.0.0.0 mapping:  docker compose up -d --force-recreate gateway")])
S += [P("Demo accounts (Keycloak realm <font face='Mono'>homeward</font>)", h2),
      grid(["Username", "Password", "Role", "Who"], [
          ["patient.bensalah", "patient123", "PATIENT", "Mohamed Ben Salah, insured 1000000001 (heart failure)"],
          ["patient.trabelsi", "patient123", "PATIENT", "Amira Trabelsi, insured 1000000002 (diabetes)"],
          ["patient.gharbi", "patient123", "PATIENT", "Hedi Gharbi, insured 1000000003 (COPD)"],
          ["nurse.hamdi", "nurse123", "NURSE", "Rania Hamdi, staff NUR-01 (zone TUNIS-NORD)"],
          ["dr.ayari", "doctor123", "PHYSICIAN", "Dr Nadia Ayari, staff PHY-01"],
          ["admin.ward", "admin123", "ADMIN", "Leila Mansour, ward administrator"],
          ["admin (Keycloak console)", "admin", "Keycloak admin", "http://localhost:8080/auth/admin"],
      ], [38 * mm, 24 * mm, 24 * mm, 88 * mm]),
      Spacer(1, 6),
      P("Insured persons known to the legacy system (S1): 1000000001 Ben Salah (APCI recognized), 1000000002 Trabelsi (APCI recognized), "
        "1000000003 Gharbi (APCI under review, granted after about 4 s), 1000000004 Sana Mejri (rights closed: refusal).", small)]

# ------------------------------------------------------------------ Part A
S += [PageBreak(), P("Part A · Authentication and access rules", h1),
      P("Sign-in works like in the reference project: Keycloak issues a signed token (JWT) with the user's role; the gateway checks the token and the role "
        "on every route; each service then checks fine-grained rules (a patient only reaches their own records). Run Part B, test B1, before A5–A8 so "
        "that two patients exist (admit Ben Salah and Trabelsi).", small)]
S += test("A1", "Sign in and sign out", "Role: any · " + tags("Keycloak"), None, [
    ("On the sign-in page, type <b>nurse.hamdi</b> with a wrong password.", "Red message: <i>Wrong username or password.</i> You stay on the sign-in page."),
    ("Click the demo account <b>nurse.hamdi</b>.", "The dashboard opens: “Good morning/afternoon, Rania”, avatar RH, “Home care nurse · NUR-01”."),
    ("Reload the page (F5).", "You stay signed in (the session is kept for this browser tab)."),
    ("Click the sign-out button (top right).", "Back to the sign-in page with “You are signed out.”"),
])
S += test("A2", "Menus depend on the role", "Roles: all four", None, [
    ("Sign in as <b>patient.bensalah</b>.", "Menu: My care · Book a visit · Check-in · Supplies · My readings."),
    ("Sign in as <b>nurse.hamdi</b>.", "Menu: My tour · Ward board · Live alerts · Patient 360."),
    ("Sign in as <b>dr.ayari</b>.", "Menu: Ward board · Escalations · Live alerts · Patient 360."),
    ("Sign in as <b>admin.ward</b>.", "Menu: Admission · Workflows · Coverage · Capacity."),
])
S += test("A3", "No token, bad token", "Role: none · " + tags("Gateway"), None, [
    ("<font face='Mono'>curl.exe -s -o NUL -w \"%{http_code}\" http://localhost:8080/api/v1/patients</font>", "<b>401</b> (Jwt is missing)."),
    ("Same with <font face='Mono'>-H \"Authorization: Bearer abc.def.ghi\"</font>.", "<b>401</b> (invalid token)."),
    ("Open <font face='Mono'>http://localhost:8080/api/docs</font> and <font face='Mono'>http://localhost:8080/soap/legacy?wsdl</font>.", "Both open without signing in (public documentation)."),
])
S += [P("Get a token in PowerShell (used by A4–A6):", small),
      C("$url = 'http://localhost:8080/auth/realms/homeward/protocol/openid-connect/token'\n"
        "$tok = { param($u, $p)\n"
        "  (Invoke-RestMethod -Method Post $url -Body @{ grant_type = 'password';\n"
        "     client_id = 'homeward-web'; username = $u; password = $p }).access_token }\n"
        "$PAT = & $tok patient.bensalah patient123\n"
        "$NUR = & $tok nurse.hamdi nurse123\n"
        "$ADM = & $tok admin.ward admin123\n"
        "curl.exe -s -o NUL -w \"%{http_code}\" -H \"Authorization: Bearer $PAT\" `\n"
        "  http://localhost:8080/orchestrator/v1/workflows")]
S += test("A4", "Role rules at the gateway", "Roles: patient, nurse, admin · " + tags("Gateway"), None, [
    ("Patient token → <font face='Mono'>GET /orchestrator/v1/workflows</font>", "<b>403</b> (RBAC: access denied). Workflows are for the administrator."),
    ("Patient token → <font face='Mono'>POST /graphql</font> with <font face='Mono'>{\"query\":\"{ wardStats { activeEpisodes } }\"}</font>", "<b>403</b>: the ward board is for the care team."),
    ("Nurse token → the same GraphQL query", "<b>200</b> with data."),
    ("Nurse token → <font face='Mono'>GET /orchestrator/v1/workflows</font>", "<b>403</b>."),
    ("Admin token → <font face='Mono'>GET /orchestrator/v1/workflows</font>", "<b>200</b>."),
    ("Nurse token → <font face='Mono'>POST /soap/legacy</font> (any body)", "<b>403</b>: the SOAP desk is for the administrator."),
])
S += test("A5", "A patient only sees their own records", "Role: patient · " + tags("REST"), "Needs Ben Salah and Trabelsi admitted (B1).", [
    ("Patient token (Ben Salah) → <font face='Mono'>GET /api/v1/patients</font>", "Only Ben Salah's record(s); nurse token returns both patients."),
    ("Patient token → <font face='Mono'>GET /api/v1/patients/&lt;Trabelsi's patientId&gt;</font>", "<b>403</b> “This record belongs to another patient”."),
    ("Patient token → <font face='Mono'>GET /api/v1/visits?patientId=&lt;Trabelsi's id&gt;</font>", "<b>403</b>."),
    ("Patient token → book an <b>URGENT</b> visit (POST /api/v1/visits with \"priority\":\"URGENT\")", "<b>403</b> “Urgent visits are booked by the care team”."),
    ("Patient token → <font face='Mono'>POST /api/v1/visit-slots</font>", "<b>403</b> (slots are published by the administrator)."),
])
S += test("A6", "Forged identity is ignored", "Role: patient · " + tags("Gateway"), None, [
    ("Repeat A5 step 2 adding <font face='Mono'>-H \"x-jwt-payload: &lt;anything claiming ADMIN&gt;\"</font>",
     "Still <b>403</b>: the gateway overwrites this header with the claims of the verified token."),
    ("Send only the forged header, no token", "<b>401</b>."),
])
S += test("A7", "Live vitals are private", "Roles: patient, nurse · " + tags("gRPC-Web"), None, [
    ("As <b>patient.bensalah</b>, open <b>My readings</b> while his kit runs (C1).", "The navy vital card updates live with his readings."),
    ("As <b>patient.trabelsi</b>, open <b>My readings</b>.", "Only her own vitals (or “Waiting for readings”); never Ben Salah's."),
    ("As <b>nurse.hamdi</b>, Patient 360 → Ben Salah.", "Live vitals cards for Ben Salah (the care team sees every patient)."),
])
S += test("A8", "Session end", "Role: any · " + tags("Keycloak"), None, [
    ("Sign in, close the browser tab, open http://localhost:8080 again.", "The sign-in page appears (tokens are kept per tab)."),
    ("Sign in, then in the Keycloak console (Users → the user → Sessions → Sign out) end the session. Keep HomeWard open up to 15 minutes.",
     "When HomeWard tries to renew the token, Keycloak refuses and the sign-in page returns with “Your session has expired”."),
])

# ------------------------------------------------------------------ Part B
S += [PageBreak(), P("Part B · WF-1 admission (saga)", h1),
      P("The administrator starts the admission; the orchestrator calls " + tags("SOAP", "REST", "GraphQL", "gRPC") +
        " in order and shows each step with its protocol, status and duration. Order of steps: certified discharge summary (SOAP) → APCI coverage (SOAP) → "
        "prior authorization AP1 (SOAP) → portal profile and caregiver (REST) → care episode (GraphQL) → home monitoring (gRPC) → installation and nurse visits (REST, pivot) → "
        "publish to the ward board (GraphQL) → welcome message (REST).", small)]
S += test("B1", "Happy path: Ben Salah, heart failure", "Role: admin · " + tags("SOAP", "REST", "GraphQL", "gRPC"), None, [
    ("Sign in as <b>admin.ward</b> → Admission. Choose <i>Mohamed Ben Salah</i>, zone <b>TUNIS-NORD</b>, click <b>Start admission</b>.",
     "The step log fills live: 10 steps, all <b>Done</b>, status <b>Completed</b>; authorization AP1-…; a simulator command with the patientId."),
    ("Repeat for <i>Amira Trabelsi</i>, zone <b>ARIANA</b>.", "Completed."),
    ("Sign in as <b>patient.bensalah</b> → My care.", "3 visits (device installation + 2 nurse visits) and a welcome message in the inbox."),
    ("Sign in as <b>dr.ayari</b> → Ward board.", "Both patients listed, status Active, coverage ACCORDE 100%."),
])
S += test("B2", "Coverage refused: Sana Mejri", "Role: admin · " + tags("SOAP"), None, [
    ("Admission → choose <i>Sana Mejri: rights closed</i> → Start admission.",
     "Status <b>Rejected</b> after the SOAP steps; the reason comes from the insurance fund."),
    ("Ward board (as dr.ayari) and portal patients (nurse).", "No episode, no profile, no visit was created (nothing to undo)."),
])
S += test("B3", "Authorization under review: Hedi Gharbi, COPD", "Role: admin · " + tags("SOAP"), None, [
    ("Admission → <i>Hedi Gharbi</i>, zone TUNIS-SUD.", "Step 3 shows several polls of the prior authorization, then <b>ACCORDE 70%</b>; status Completed."),
])
S += test("B4", "Authorization stays pending", "Role: admin · " + tags("SOAP"), "Makes the insurance review longer than the orchestrator's polling window (6 polls, 1.5 s apart).", [
    ("Run <font face='Mono'>$env:LEGACY_REVIEW_SECONDS=30; docker compose up -d legacy-bridge</font>", "legacy-bridge restarts."),
    ("Admit Hedi Gharbi again.", "Status <b>Pending coverage</b>; nothing created in REST, GraphQL or gRPC."),
    ("Restore: <font face='Mono'>Remove-Item Env:LEGACY_REVIEW_SECONDS; docker compose up -d legacy-bridge</font>", "Back to the 4 s review."),
])
S += test("B5", "Failure and compensation", "Role: admin · " + tags("gRPC", "GraphQL", "REST", "SOAP"), None, [
    ("<font face='Mono'>docker compose stop telemetry-hub</font>", "The hub stops."),
    ("Admit Amira Trabelsi (any zone).", "Step <i>Activate home monitoring</i> fails after retries; then undo steps run in reverse order: "
     "<i>Cancel care episode</i> → <i>Deactivate portal profile</i> → <i>Cancel prior authorization</i>; status <b>Failed</b>."),
    ("<font face='Mono'>docker compose start telemetry-hub</font>", "The hub is back; the next admission completes."),
])

# ------------------------------------------------------------------ Part C
S += [PageBreak(), P("Part C · WF-2 escalation (alert → intervention)", h1),
      P("This is the same workflow as the reference project's intervention workflow, step for step:", small), Spacer(1, 4),
      grid(["Reference project (validated)", "HomeWard WF-2", "Protocol"], [
          ["Receive the alert", "Receive alert (SubscribeAlerts stream)", tag("gRPC")],
          ["Merge alerts of the same patient", "Look for an open case to join; attach if same rule or same/higher severity", tag("GraphQL")],
          ["Patient record", "Load care protocol; read patient profile", tag("GraphQL") + " · " + tag("REST")],
          ["Check CNAM rights", "Check prior authorization; amendment for the urgent act", tag("SOAP")],
          ["Ambulance (CRITIQUE) / urgent appointment (HAUTE)", "Bed request + teleconsultation now (CRITICAL) / urgent nurse visit (URGENT) / check-in request (WATCH)", tag("SOAP") + " · " + tag("REST")],
          ["Sync to the dashboard, consolidated sheet", "Open the escalation case on the ward board (live subscription)", tag("GraphQL")],
          ["Acknowledge the alert", "Acknowledge alert; intensify monitoring (sampling × 2)", tag("gRPC")],
          ["Rule: insurance never blocks an emergency", "Same rule: legacy down → visit still booked, case flagged", "—"],
      ], [55 * mm, 92 * mm, 27 * mm]),
      Spacer(1, 6),
      P("Start a home kit in a second PowerShell window with the command shown after admission (add the scenario):", small),
      C("docker compose run --rm simulator --patient <id> --kit HEART_FAILURE --scenario hf-decompensation\n"
        "docker compose run --rm simulator --patient <id> --kit DIABETES --scenario hypoglycemia\n"
        "docker compose run --rm simulator --patient <id> --kit COPD --scenario copd-desaturation\n"
        "docker compose run --rm simulator --patient <id> --kit HEART_FAILURE --scenario offline")]
S += test("C1", "URGENT: heart failure decompensation", "Roles: nurse, physician, patient · " + tags("gRPC", "GraphQL", "REST", "SOAP"),
          "Keep <b>Live alerts</b> open as dr.ayari, then start the hf-decompensation kit for Ben Salah.", [
              ("Wait about 1 minute.", "Live alerts shows <b>Urgent</b> “Weight +2 kg within 3 days” (gRPC-Web stream); a toast announces the new case on the Ward board."),
              ("Admin → Workflows → open the newest <b>Escalation</b>.", "Steps: Receive alert · Look for an open case · Load care protocol · Read patient profile · Check prior authorization · "
               "Request amendment for an urgent nursing act · Book urgent nurse visit · Notify caregiver · Open escalation case · Acknowledge alert · Intensify monitoring; status Completed."),
              ("Physician → Escalations.", "One open case with actions Check coverage · Book urgent visit · Notify caregiver (Done)."),
              ("Patient (Ben Salah) → My care.", "A new <b>Urgent</b> nurse visit (Confirmed) and a caregiver alert in the inbox."),
              ("Simulator window.", "The line <font face='Mono'>&lt;- hub: sampling every … s (monitoring profile updated)</font> appears: the hub pushed a command down the bidirectional stream, the kit now samples twice as often."),
          ])
S += test("C2", "CRITICAL: severe hypoglycaemia", "Roles: physician · " + tags("gRPC", "SOAP", "REST", "GraphQL"),
          "Start the hypoglycemia kit for Amira Trabelsi.", [
              ("Wait about 1 minute.", "A <b>Critical</b> case for “Glucose below 54 mg/dL” (an Urgent case for “below 70” may open just before it: a more severe alert always opens its own case)."),
              ("Open the Critical escalation workflow.", "Actions: <b>Request a hospital bed</b> (SOAP demanderReadmission) · <b>Start teleconsultation now</b> (REST) · Notify caregiver."),
              ("Ward board.", "Trabelsi's episode is <b>Escalated</b>, risk High."),
          ])
S += test("C3", "WATCH: the device goes silent", "Roles: patient, physician · " + tags("gRPC", "REST"), "Use a patient with no open case (admit Hedi Gharbi or a new admission).", [
    ("Start the <b>offline</b> kit for that patient.", "The kit sends for 20 s and then stops."),
    ("Wait about 30 s more (24 simulated hours).", "A <b>Watch</b> alert “No reading for 24 h”; the WF-2 action is <b>Ask the patient for a check-in</b>."),
    ("Sign in as that patient → My care (patient.gharbi for Gharbi).", "Inbox: “Please complete a symptom check-in…”."),
])
S += test("C4", "Correlation: the same problem alerts again", "Role: admin · " + tags("GraphQL", "gRPC"), "Keep the C1 kit running past the alert cooldown (20 s).", [
    ("Admin → Workflows.", "A second Escalation for HF-WEIGHT-TREND with 4 steps: Receive alert · Look for an open case · <b>Attach alert to the open case</b> · Acknowledge alert."),
    ("Patient → My care.", "Still only one urgent visit (no duplicate)."),
])
S += test("C5", "Legacy system down during an emergency", "Roles: admin, physician · " + tags("SOAP", "REST"), None, [
    ("<font face='Mono'>docker compose stop legacy-bridge</font>, then trigger an URGENT alert (C1 on a newly admitted heart-failure patient).", "WF-2 still books the urgent visit."),
    ("Open the workflow.", "Status <b>Completed with flags</b>; flag “coverage to regularize: legacy system unavailable”."),
    ("<font face='Mono'>docker compose start legacy-bridge</font>", "Back to normal."),
])
S += test("C6", "COPD desaturation", "Roles: nurse · " + tags("gRPC", "REST"), "Start the copd-desaturation kit for Hedi Gharbi.", [
    ("Wait 1 to 2 minutes; watch Live alerts.", "<b>Urgent</b> “SpO2 below 88% for 10 min”, later <b>Critical</b> “SpO2 below 85%”."),
    ("Nurse → Live alerts → <b>Mark handled</b> on one alert.", "Status <b>Handled</b> (gRPC-Web unary AcknowledgeAlert)."),
])

# ------------------------------------------------------------------ Part D
S += [PageBreak(), P("Part D · Daily features per role", h1)]
S += test("D1", "Patient", "Role: patient.bensalah · " + tags("REST", "gRPC-Web"), None, [
    ("Book a visit → choose <i>Nurse visit</i> → click a time.", "Toast “Visit requested”; it appears in My care as <b>Requested</b>."),
    ("My care → <b>Move</b> on that visit → pick another time.", "Toast “Visit moved”; new time shown."),
    ("My care → <b>Cancel</b>.", "The visit disappears from upcoming visits."),
    ("Check-in → move the three sliders, add a comment → Send.", "Toast “Check-in sent”; the row appears in History."),
    ("Supplies → request 2 test strips.", "Row <b>Requested</b>; <b>Withdraw</b> removes it."),
    ("Inbox → Mark read.", "The message loses its bullet."),
    ("My readings (kit running).", "Navy card: big latest value, bars, Latest/Highest/Average/Lowest; the metric buttons switch the metric."),
])
S += test("D2", "Nurse", "Role: nurse.hamdi · " + tags("REST", "GraphQL"), None, [
    ("My tour → click the day pills.", "Visits of NUR-01 for each day (Ben Salah's nurse visits)."),
    ("Click <b>Confirm</b>, then <b>Done</b> on a visit.", "Status Confirmed, then Done."),
    ("Ward board → Mine only = yes → Apply.", "Only episodes where Rania Hamdi is in the care team."),
])
S += test("D3", "Physician", "Role: dr.ayari · " + tags("GraphQL", "gRPC-Web"), None, [
    ("Patient 360 → choose a patient.", "Summary, diagnoses (ICD-10), care plan rules, escalation protocol, cases, live vitals cards."),
    ("Add a clinical note.", "The note appears with the author “Nadia Ayari”."),
    ("Escalations → <b>Resolve</b> → type a note.", "The case leaves the open list; the ward board's open-case count drops."),
])
S += test("D4", "Administrator", "Role: admin.ward · " + tags("SOAP", "REST", "GraphQL"), None, [
    ("Coverage → Ask CNAM for 1000000001.", "Statut <b>Reconnue</b>, rate 100%; the SOAP request (with the WS-Security header) and response can be expanded."),
    ("Coverage → look up an authorization number from B1 (AP1-2026-…).", "Decision ACCORDE with the acts."),
    ("Capacity → publish a slot; then <b>Withdraw</b> it.", "Toasts “Slot published” and “Slot withdrawn”."),
    ("Capacity → assign a care team member to an episode.", "Toast “Member assigned”."),
])

# ------------------------------------------------------------------ Part E
S += [P("Part E · Protocols and contracts", h1)]
S += test("E1", "REST contract (OpenAPI)", tags("REST"), None, [
    ("Open http://localhost:8080/api/docs.", "Swagger UI with an <b>Authorize</b> button (bearer token) and all resources."),
    ("POST /api/v1/visits with an unknown field (nurse token).", "<b>400</b>: the request breaks the OpenAPI contract, rejected before the code runs."),
])
S += test("E2", "SOAP contract (WSDL)", tags("SOAP"), None, [
    ("Open http://localhost:8080/soap/legacy?wsdl.", "The WSDL with 7 operations and the LegacyFault element."),
    ("Coverage desk: the desk account tries a write (any write operation, for example in SoapUI with user guichet).", "SOAP fault <b>NonAutorise</b> (403): the desk account is read-only."),
])
S += test("E3", "GraphQL", tags("GraphQL"), None, [
    ("As dr.ayari, Ward board: change filters (condition, risk, zone).", "One request returns KPIs + the filtered list."),
    ("Keep the board open while C1 runs.", "It refreshes by itself when a case opens (subscription over Server-Sent Events)."),
])
S += test("E4", "gRPC: the four call types", tags("gRPC", "gRPC-Web"), None, [
    ("Unary: Mark handled (D/C6), monitoring profile (B1 step 7).", "Done."),
    ("Client streaming: simulator with <font face='Mono'>--mode stream</font>.", "IngestSummary printed at the end (accepted, rejected, alerts)."),
    ("Server streaming: Live alerts and My readings.", "Messages arrive live."),
    ("Bidirectional: simulator default mode.", "Readings go up, setSampling commands come down."),
])
S += test("E5", "Device port is limited", tags("gRPC", "Gateway"), None, [
    ("Call any method other than StreamReadings or DeviceSession on port 9090 (for example GetLatestReadings with grpcurl).", "<b>UNIMPLEMENTED</b>: the gateway only lets device kits send readings."),
])

# ------------------------------------------------------------------ Part F
S += [PageBreak(), P("Part F · Automated run and sign-off", h1),
      P("The same scenarios run automatically through the gateway, signing in with the demo accounts. Use a fresh stack.", small),
      C("cd scripts\nnpm ci\nnode e2e.mjs            # E2E-1, 2, 4, 5, 6, 8, 9\nnode e2e.mjs --chaos    # adds E2E-3 and E2E-7 (stops and restarts a container)"),
      grid(["ID", "Scenario", "Manual tests"], [
          ["E2E-1", "Admission, happy path", "B1"], ["E2E-2", "Coverage refused", "B2"], ["E2E-3", "Hub down during admission → compensations", "B5"],
          ["E2E-4", "Heart failure +2 kg in 3 days → URGENT, urgent visit", "C1"], ["E2E-5", "Glucose below 54 → CRITICAL, bed + teleconsultation", "C2"],
          ["E2E-6", "Device silent 24 simulated hours → WATCH, check-in request", "C3"], ["E2E-7", "Legacy down during URGENT → visit booked, flagged", "C5"],
          ["E2E-8", "Same problem alerts again → joins the open case", "C4"], ["E2E-9", "Access rules: no token, roles, own records, forged header", "A3–A6"],
      ], [18 * mm, 120 * mm, 36 * mm]),
      Spacer(1, 4), P("Expected final line: <b>9/9 scenarios passed</b> (7/7 without --chaos).", small),
      P("Sign-off", h2),
      grid(["Part", "Result (pass / fail, notes)", "Tester", "Date"], [[x, "", "", ""] for x in
           ["0 Setup", "A Authentication and access", "B WF-1 admission", "C WF-2 escalation", "D Daily features", "E Protocols and contracts", "F Automated run"]],
           [50 * mm, 74 * mm, 28 * mm, 22 * mm])]

doc = SimpleDocTemplate("/home/claude/homeward/docs/HomeWard-Test-Guide.pdf", pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm,
                        topMargin=16 * mm, bottomMargin=16 * mm, title="HomeWard - Test workflow for all scenarios", author="HomeWard team")
doc.build(S, onFirstPage=on_page, onLaterPages=on_page)
print("ok")
