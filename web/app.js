// HomeWard single web client (CDC: one web client, consuming every service through the gateway).
// No framework and no build step: one module per concern, plain fetch for REST/GraphQL/SOAP,
// gRPC-Web for the telemetry hub, Server-Sent Events for the GraphQL subscription.
import { init as initGrpc, call as grpc } from './grpc-web.js';

// ---------- one small helper per protocol (same origin = the gateway) ----------
async function rest(method, path, body) {
  const r = await fetch(`/api/v1${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 204) return null;
  const d = await r.json();
  if (!r.ok) throw new Error(`REST ${r.status}: ${d.message}`);
  return d;
}
async function gql(query, variables = {}) {
  const r = await fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  const d = await r.json();
  if (d.errors) throw new Error(`GraphQL: ${d.errors[0].message}`);
  return d.data;
}
async function orch(method, path, body) {
  const r = await fetch(`/orchestrator/v1${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(`Orchestrator ${r.status}: ${d.message}`);
  return d;
}
// SOAP by hand, so the envelope and the WS-Security header are visible (read-only desk account).
const WSSE = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd';
const PWTEXT = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText';
async function soap(operation, fields) {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://homeward.tn/legacy/v1">
  <soapenv:Header>
    <wsse:Security xmlns:wsse="${WSSE}">
      <wsse:UsernameToken><wsse:Username>guichet</wsse:Username><wsse:Password Type="${PWTEXT}">guichet-demo</wsse:Password></wsse:UsernameToken>
    </wsse:Security>
  </soapenv:Header>
  <soapenv:Body>
    <tns:${operation}>${Object.entries(fields).map(([k, v]) => `<tns:${k}>${esc(v)}</tns:${k}>`).join('')}</tns:${operation}>
  </soapenv:Body>
</soapenv:Envelope>`;
  const r = await fetch('/soap/legacy', { method: 'POST', body: xml,
    headers: { 'content-type': 'text/xml; charset=utf-8', SOAPAction: `http://homeward.tn/legacy/v1/${operation}` } });
  const text = await r.text();
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const fault = doc.getElementsByTagNameNS('*', 'Fault')[0];
  const msg = fault && (fault.getElementsByTagNameNS('*', 'message')[0] || fault.getElementsByTagNameNS('*', 'faultstring')[0] || fault);
  return { request: xml, response: text.replace(/></g, '>\n<'), status: r.status, doc, fault: msg ? msg.textContent : null };
}

// ---------- tiny view helpers ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')).toString();
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '');
const ACRONYMS = { COPD: 'COPD', SPO2: 'SpO2' };
const label = (s) => esc(ACRONYMS[s] || String(s || '').toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const badge = (s) => `<span class="badge ${esc(s)}">${esc(s)}</span>`;
const P = (p) => `<span class="proto ${p}">${p}</span>`;
const btn = (text, act, data = {}, cls = 'small') => `<button class="btn ${cls}" data-act="${act}" ${Object.entries(data)
  .map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>${text}</button>`;
const opts = (values, selected, labels = {}) => values.map((v) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(labels[v] || v)}</option>`).join('');
const today = () => new Date().toISOString().slice(0, 10);
function table(rows, cols, actions, click) {
  if (!rows.length) return '<p class="muted">Nothing to show yet.</p>';
  return `<table><tr>${cols.map(([h]) => `<th>${h}</th>`).join('')}${actions ? '<th></th>' : ''}</tr>${rows.map((r) => `<tr${click
    ? ` class="click" data-act="${click.act}" data-id="${esc(click.id(r))}"` : ''}>${cols.map(([, f]) => `<td>${f(r)}</td>`).join('')}${actions ? `<td>${actions(r)}</td>` : ''}</tr>`).join('')}</table>`;
}
function spark(vals) {
  if (vals.length < 2) return '';
  const w = 140; const h = 28; const mn = Math.min(...vals); const mx = Math.max(...vals); const rg = mx - mn || 1;
  const pts = vals.map((v, i) => `${((i / (vals.length - 1)) * w).toFixed(1)},${(h - 2 - ((v - mn) / rg) * (h - 4)).toFixed(1)}`).join(' ');
  return `<span style="white-space:nowrap"><svg class="spark" width="${w}" height="${h}"><polyline points="${pts}" fill="none" stroke="#1f6feb" stroke-width="1.5"/></svg> <span class="muted">${mn.toFixed(1)}–${mx.toFixed(1)}</span></span>`;
}
function toast(text, err = false) {
  const d = document.createElement('div'); d.textContent = text; if (err) d.className = 'err';
  $('toast').appendChild(d); setTimeout(() => d.remove(), err ? 7000 : 4000);
}
const show = (html) => { $('view').innerHTML = html; };

// ---------- state ----------
const S = { role: 'patient', who: '', tab: '', patients: {}, episodeId: '', bookType: 'NURSE_VISIT', moving: null, tourDate: today(),
  boardFilter: { status: 'OPEN_EPISODES' } };
let live = []; // AbortControllers / EventSources of the current view
const stopLive = () => { live.forEach((x) => (x.abort ? x.abort() : x.close())); live = []; };
const patientName = (pid) => { const p = S.patients[pid]; return p ? esc(`${p.firstName} ${p.lastName}`) : `<span class="mono">${esc(pid.slice(0, 8))}</span>`; };
async function loadPatients() { (await rest('GET', '/patients')).forEach((p) => { S.patients[p.patientId] = p; }); }

const TABS = {
  patient: [['care', 'My care'], ['book', 'Book a visit'], ['checkin', 'Daily check-in'], ['supplies', 'Supplies'], ['readings', 'My readings']],
  nurse: [['tour', 'My tour'], ['board', 'Ward board'], ['alerts', 'Live alerts'], ['p360', 'Patient 360']],
  physician: [['board', 'Ward board'], ['escalations', 'Escalations'], ['alerts', 'Live alerts'], ['p360', 'Patient 360']],
  admin: [['admit', 'New admission'], ['workflows', 'Workflows'], ['coverage', 'Coverage desk'], ['capacity', 'Capacity']],
};
const INSURED = [ // synthetic people known to the legacy system (S1)
  ['1000000001', 'HIS-2026-000101', 'HEART_FAILURE', 'Mohamed Ben Salah: heart failure, APCI recognized'],
  ['1000000002', 'HIS-2026-000102', 'DIABETES', 'Amira Trabelsi: diabetes, APCI recognized'],
  ['1000000003', 'HIS-2026-000103', 'COPD', 'Hedi Gharbi: COPD, APCI under review'],
  ['1000000004', 'HIS-2026-000104', 'HEART_FAILURE', 'Sana Mejri: rights closed (refusal)'],
];
const ZONES = ['TUNIS-NORD', 'TUNIS-SUD', 'ARIANA'];

// ---------- live vitals (gRPC-Web server streaming) ----------
function liveVitals(containerId, patientId) {
  const series = {};
  const draw = () => {
    const el = $(containerId); if (!el) return;
    const rows = Object.entries(series).map(([m, pts]) => ({ m, pts }));
    el.innerHTML = rows.length ? table(rows, [['Metric', (r) => label(r.m)], ['Latest', (r) => `<b>${r.pts.at(-1).v}</b> ${esc(r.pts.at(-1).u)}`],
      ['Last 30 readings', (r) => spark(r.pts.map((p) => p.v))], ['Measured (simulated time)', (r) => fmt(new Date(r.pts.at(-1).t).toISOString())]])
      : '<p class="muted">Waiting for readings. Start the device simulator for this patient (command shown after admission).</p>';
  };
  const ac = new AbortController(); live.push(ac);
  grpc('WatchVitals', 'WatchRequest', 'Reading', { patientId }, { signal: ac.signal, onMessage: (r) => {
    (series[r.metric] ||= []).push({ v: r.value, u: r.unit, t: r.measuredAtMs });
    if (series[r.metric].length > 30) series[r.metric].shift();
    draw();
  } }).catch((e) => e.name !== 'AbortError' && toast(`gRPC-Web: ${e.message}`, true));
  draw();
}

// ---------- views ----------
const V = {
  // ----- patient -----
  async care() {
    const [visits, inbox] = await Promise.all([rest('GET', `/visits?${qs({ patientId: S.who })}`), rest('GET', `/patients/${S.who}/notifications`)]);
    const open = visits.filter((v) => ['REQUESTED', 'CONFIRMED'].includes(v.status));
    show(`<div class="grid2"><section class="panel"><h2>Upcoming home visits ${P('REST')}</h2>${table(open, [['When', (v) => fmt(v.scheduledAt)],
      ['Type', (v) => label(v.type)], ['Staff', (v) => esc(v.staffId)], ['Status', (v) => `${badge(v.status)} ${v.priority === 'URGENT' ? badge('URGENT') : ''}`]],
    (v) => (v.status === 'REQUESTED' ? btn('Confirm', 'visit-set', { id: v.visitId, s: 'CONFIRMED' }) : '')
      + (v.slotId ? btn('Move', 'visit-move', { id: v.visitId, type: v.type }, 'small ghost') : '') + btn('Cancel', 'visit-cancel', { id: v.visitId }, 'small ghost'))}</section>
      <section class="panel"><h2>Inbox ${P('REST')}</h2>${table(inbox, [['When', (n) => fmt(n.createdAt)], ['For', (n) => badge(n.audience)],
      ['Message', (n) => `${n.read ? '' : '<b>New</b> '}${esc(n.text)}`]], (n) => (n.read ? '' : btn('Mark read', 'notif-read', { id: n.notificationId }, 'small ghost')))}</section></div>`);
  },
  async book() {
    const p = S.patients[S.who];
    const slots = await rest('GET', `/visit-slots?${qs({ zone: p.zone, type: S.bookType })}`);
    show(`<section class="panel"><h2>${S.moving ? 'Move a visit' : 'Book a home visit'} ${P('REST')} <span class="muted">zone ${esc(p.zone)}</span></h2>
      <form data-form="book-type"><label>Visit type<select name="type" onchange="this.form.requestSubmit()">${opts(['NURSE_VISIT', 'PHYSICIAN_HOME_VISIT', 'DEVICE_INSTALLATION'], S.bookType)}</select></label>
      ${S.moving ? btn('Stop moving', 'move-cancel', {}, 'small ghost') : ''}</form>
      ${table(slots.slice(0, 40), [['Start', (s) => fmt(s.startAt)], ['End', (s) => fmt(s.endAt).slice(-5)], ['Staff', (s) => esc(s.staffId)]],
    (s) => btn(S.moving ? 'Move here' : 'Book', 'slot-book', { id: s.slotId }))}</section>`);
  },
  async checkin() {
    const reps = await rest('GET', `/patients/${S.who}/symptom-reports`);
    show(`<section class="panel"><h2>Daily check-in ${P('REST')}</h2><form data-form="checkin">${['breathlessness', 'swelling', 'fatigue']
      .map((k) => `<label>${k} (0–10)<input type="number" name="${k}" min="0" max="10" value="2" required></label>`).join('')}
      <label>Comment<input name="comment" maxlength="500" size="30"></label><button class="btn">Send</button></form></section>
      <section class="panel"><h2>History</h2>${table(reps, [['Date', (r) => r.date], ['Breathlessness', (r) => r.breathlessness], ['Swelling', (r) => r.swelling],
      ['Fatigue', (r) => r.fatigue], ['Comment', (r) => esc(r.comment)]], (r) => btn('Delete', 'report-del', { id: r.reportId }, 'small ghost'))}</section>`);
  },
  async supplies() {
    const reqs = await rest('GET', `/patients/${S.who}/supply-requests`);
    show(`<section class="panel"><h2>Request supplies ${P('REST')}</h2><form data-form="supply"><label>Item<select name="item">${opts(['TEST_STRIPS', 'DRESSINGS', 'BATTERIES', 'OXYGEN_TUBING', 'OTHER'])}</select></label>
      <label>Quantity<input type="number" name="quantity" min="1" max="50" value="1"></label><label>Note<input name="note" maxlength="300"></label><button class="btn">Request</button></form></section>
      <section class="panel"><h2>My requests</h2>${table(reqs, [['Date', (r) => fmt(r.createdAt)], ['Item', (r) => label(r.item)], ['Qty', (r) => r.quantity], ['Status', (r) => badge(r.status)]],
      (r) => (r.status === 'REQUESTED' ? btn('Withdraw', 'supply-del', { id: r.requestId }, 'small ghost') : ''))}</section>`);
  },
  async readings() {
    show(`<section class="panel"><h2>My readings, live ${P('gRPC-Web')} <span class="muted">server-streaming WatchVitals</span></h2><div id="vitals"></div></section>`);
    liveVitals('vitals', S.who);
  },
  // ----- nurse -----
  async tour() {
    const visits = await rest('GET', `/visits?${qs({ staffId: S.who, date: S.tourDate })}`);
    show(`<section class="panel"><h2>Tour of ${esc(S.who)} ${P('REST')}</h2><form data-form="tour-date"><label>Day (UTC)<input type="date" name="date" value="${S.tourDate}" onchange="this.form.requestSubmit()"></label></form>
      ${table(visits, [['Time', (v) => fmt(v.scheduledAt)], ['Type', (v) => label(v.type)], ['Patient', (v) => patientName(v.patientId)],
      ['Priority', (v) => badge(v.priority)], ['Status', (v) => badge(v.status)], ['Notes', (v) => esc(v.notes)]],
    (v) => (v.status === 'REQUESTED' ? btn('Confirm', 'visit-set', { id: v.visitId, s: 'CONFIRMED' })
      : v.status === 'CONFIRMED' ? btn('Done', 'visit-set', { id: v.visitId, s: 'DONE' }) + btn('Missed', 'visit-set', { id: v.visitId, s: 'MISSED' }, 'small ghost') : ''))}</section>`);
  },
  // ----- clinicians -----
  async board() {
    const f = S.boardFilter;
    show(`<section class="panel"><h2>Virtual ward ${P('GraphQL')} <span class="muted">one query: KPIs + filtered episodes; live via subscription (Server-Sent Events)</span></h2>
      <form data-form="board-filter"><label>Status<select name="status">${opts(['OPEN_EPISODES', 'ADMITTING', 'CLOSED', 'CANCELLED'], f.status, { OPEN_EPISODES: 'Active + escalated' })}</select></label>
      <label>Condition<select name="condition"><option value="">All</option>${opts(['HEART_FAILURE', 'COPD', 'DIABETES'], f.condition)}</select></label>
      <label>Risk<select name="riskLevel"><option value="">All</option>${opts(['HIGH', 'MEDIUM', 'LOW'], f.riskLevel)}</select></label>
      <label>Zone<select name="zone"><option value="">All</option>${opts(ZONES, f.zone)}</select></label>
      ${S.role === 'nurse' ? `<label>Mine only<select name="mine">${opts(['no', 'yes'], f.mine || 'no')}</select></label>` : ''}<button class="btn">Apply</button></form>
      <div id="board-body"></div></section>`);
    const es = new EventSource(`/graphql?query=${encodeURIComponent('subscription { escalationOpened { id severity message patientId } }')}`);
    es.addEventListener('next', (ev) => { const c = JSON.parse(ev.data).data.escalationOpened; toast(`New ${c.severity} case: ${c.message}`); loadBoard(); });
    live.push(es);
    await loadBoard();
  },
  async p360() {
    const list = (await gql('{ episodes(first: 100, filter: { status: [ACTIVE, ESCALATED, CLOSED] }) { items { id status condition summary { displayName } } } }')).episodes.items;
    if (!S.episodeId && list.length) S.episodeId = list[0].id;
    const picker = `<form data-form="pick-episode"><label>Patient<select name="id" onchange="this.form.requestSubmit()">${list.map((e) => `<option value="${e.id}" ${e.id === S.episodeId ? 'selected' : ''}>${esc(e.summary && e.summary.displayName || e.id.slice(0, 8))} · ${e.condition} · ${e.status}</option>`).join('')}</select></label></form>`;
    if (!S.episodeId) return show('<section class="panel"><p class="muted">No episode yet. Admit a patient as Administrator.</p></section>');
    const { episode: e } = await gql(`query($id: ID!) { episode(id: $id) { id patientId condition status riskLevel zone authorizationNumber coverageRate admittedAt
      dischargeDiagnoses { code label } summary { displayName age coverageStatus nextVisitAt }
      carePlan { goals visitFrequencyPerWeek samplingSeconds referralDepartment monitoringRules { ruleId metric type threshold windowSeconds severity description }
        escalationProtocol { severity actions maxResponseMinutes } }
      careTeam { id name role } notes { author text createdAt }
      escalations { id severity ruleId message status openedAt responseSeconds flags actions { type status reference } } } }`, { id: S.episodeId });
    show(`<section class="panel">${picker}</section>
      <div class="grid2"><section class="panel"><h2>${esc(e.summary && e.summary.displayName)} ${badge(e.status)} ${badge(e.riskLevel)} ${P('GraphQL')}</h2>
        <p>${label(e.condition)} · zone ${esc(e.zone)} · age ${e.summary && e.summary.age} · admitted ${fmt(e.admittedAt)}<br>
        Coverage ${esc(e.summary && e.summary.coverageStatus)} · next visit ${fmt(e.summary && e.summary.nextVisitAt)}<br>
        Diagnoses: ${e.dischargeDiagnoses.map((d) => `<span class="mono">${esc(d.code)}</span> ${esc(d.label)}`).join('; ')}<br>
        Team: ${e.careTeam.map((m) => `${esc(m.name)} (${label(m.role)})`).join(', ')}</p></section>
      <section class="panel"><h2>Live vitals ${P('gRPC-Web')}</h2><div id="vitals"></div></section></div>
      <div class="grid2"><section class="panel"><h2>Care plan: monitoring rules ${P('GraphQL')}</h2>${table(e.carePlan.monitoringRules, [['Rule', (r) => `<span class="mono">${esc(r.ruleId)}</span>`],
      ['Meaning', (r) => esc(r.description)], ['Severity', (r) => badge(r.severity)]])}
        <p class="muted">Escalation protocol: ${e.carePlan.escalationProtocol.map((s) => `${s.severity} → ${s.actions.join(', ')} (≤ ${s.maxResponseMinutes} min)`).join(' · ')}</p></section>
      <section class="panel"><h2>Escalation cases</h2>${table(e.escalations, [['Opened', (c) => fmt(c.openedAt)], ['Case', (c) => `${badge(c.severity)} ${esc(c.message)}`],
      ['Actions', (c) => c.actions.map((a) => `${label(a.type)} ${badge(a.status)} <span class="mono">${esc(a.reference)}</span>`).join('<br>') + (c.flags.length ? `<br><b>Flags:</b> ${c.flags.map(esc).join('; ')}` : '')],
      ['Status', (c) => badge(c.status)]])}</section></div>
      <section class="panel"><h2>Clinical notes ${P('GraphQL')}</h2><form data-form="note"><label>Note<input name="text" size="60" required></label><button class="btn">Add</button></form>
        ${table(e.notes, [['When', (n) => fmt(n.createdAt)], ['Author', (n) => esc(n.author)], ['Note', (n) => esc(n.text)]])}</section>`);
    liveVitals('vitals', e.patientId);
  },
  async alerts() {
    show(`<section class="panel"><h2>Live alert feed ${P('gRPC-Web')} <span class="muted">server-streaming SubscribeAlerts; unacknowledged alerts are replayed first</span></h2><div id="alert-list"><p class="muted">Listening…</p></div></section>`);
    const items = []; S.alertItems = items;
    S.alertDraw = () => { const el = $('alert-list'); if (el) el.innerHTML = table(items, [['Raised', (a) => fmt(new Date(a.raisedAtMs).toISOString())], ['Severity', (a) => badge(a.severity)],
      ['Patient', (a) => patientName(a.patientId)], ['Rule', (a) => `<span class="mono">${esc(a.ruleId)}</span><br>${esc(a.message)}`], ['Value', (a) => a.observedValue],
      ['Status', (a) => `${badge(a.status)} <span class="mono">${esc(a.caseId)}</span>`]], (a) => (a.status !== 'HANDLED' ? btn('Mark handled', 'alert-handled', { id: a.alertId }) : '')); };
    const ac = new AbortController(); live.push(ac);
    grpc('SubscribeAlerts', 'AlertSubscription', 'Alert', { includeUnacknowledged: true }, { signal: ac.signal, onMessage: (a) => { items.unshift(a); S.alertDraw(); } })
      .catch((e) => e.name !== 'AbortError' && toast(`gRPC-Web: ${e.message}`, true));
  },
  async escalations() {
    const { escalations } = await gql('{ escalations(filter: { status: OPEN }) { id episodeId patientId severity ruleId message openedAt responseSeconds flags actions { type status reference } } }');
    show(`<section class="panel"><h2>Open escalation cases ${P('GraphQL')}</h2>${table(escalations, [['Opened', (c) => fmt(c.openedAt)], ['Patient', (c) => patientName(c.patientId)],
      ['Case', (c) => `${badge(c.severity)} ${esc(c.message)}<br><span class="muted">alert to case: ${c.responseSeconds}s</span>`],
      ['Actions done by WF-2', (c) => c.actions.map((a) => `${label(a.type)} ${badge(a.status)}`).join('<br>') + (c.flags.length ? `<br><b>Flags:</b> ${c.flags.map(esc).join('; ')}` : '')]],
    (c) => btn('Open patient', 'open-episode', { id: c.episodeId }, 'small ghost') + btn('Resolve', 'case-resolve', { id: c.id }))}</section>`);
  },
  // ----- administrator -----
  async admit() {
    show(`<section class="panel"><h2>Admit a discharged patient (WF-1) ${P('Orchestrator')} <span class="muted">the orchestrator then calls SOAP, REST, GraphQL and gRPC</span></h2>
      <form data-form="admit"><label>Insured person (legacy system)<select name="who">${INSURED.map((x, k) => `<option value="${k}">${esc(x[3])}</option>`).join('')}</select></label>
      <label>Zone<select name="zone">${opts(ZONES)}</select></label><label>Phone<input name="phone" value="+216 98 000 000"></label>
      <label>Caregiver name<input name="cgName" value="Family member"></label><label>Relation<input name="cgRelation" value="daughter"></label>
      <label>Caregiver phone<input name="cgPhone" value="+216 20 000 000"></label><button class="btn">Start admission</button></form></section>
      <section class="panel" id="wf-panel"><p class="muted">The saga's step log appears here, one line per service call.</p></section>`);
  },
  async workflows() {
    const list = await orch('GET', '/workflows?limit=60');
    show(`<section class="panel"><h2>Workflow monitor ${P('Orchestrator')}</h2>${table(list, [['Started', (w) => fmt(w.createdAt)], ['Id', (w) => `<span class="mono">${esc(w.workflowId)}</span>`],
      ['Type', (w) => label(w.type)], ['Status', (w) => badge(w.status)], ['Subject', (w) => esc(w.type === 'ADMISSION' ? `${w.input.identifiantUnique} ${w.input.condition}` : `${w.input.severity} ${w.input.ruleId}`)],
      ['Error / flags', (w) => esc(w.error || w.flags.join('; '))]], null, { act: 'open-workflow', id: (w) => w.workflowId })}</section><section class="panel" id="wf-panel"></section>`);
  },
  async coverage() {
    show(`<div class="grid2"><section class="panel"><h2>APCI status ${P('SOAP')} <span class="mono">consulterStatutAPCI</span></h2>
      <form data-form="apci"><label>Insured ID<input name="id" value="1000000001"></label><label>Condition<select name="code">${opts(['APCI-CARDIOPATHIE', 'APCI-DIABETE', 'APCI-INSUF-RESP'])}</select></label><button class="btn">Ask CNAM</button></form><div id="apci-out"></div></section>
      <section class="panel"><h2>Prior authorization ${P('SOAP')} <span class="mono">consulterAccordPrealable</span></h2>
      <form data-form="accord"><label>Authorization number<input name="num" value="AP1-${new Date().getFullYear()}-000001"></label><button class="btn">Look up</button></form><div id="accord-out"></div></section></div>
      <p class="muted">The desk uses the read-only WS-Security account <span class="mono">guichet</span>; write operations are refused with a typed SOAP fault.</p>`);
  },
  async capacity() {
    const [slots, data] = await Promise.all([rest('GET', '/visit-slots'), gql('{ careTeam { id name role zone } episodes(first: 100, filter: { status: [ACTIVE, ESCALATED] }) { items { id summary { displayName } } } }')]);
    show(`<div class="grid2"><section class="panel"><h2>Publish a slot ${P('REST')}</h2><form data-form="slot"><label>Staff<select name="staffId">${opts(data.careTeam.map((m) => m.id))}</select></label>
      <label>Zone<select name="zone">${opts(ZONES)}</select></label><label>Type<select name="type">${opts(['NURSE_VISIT', 'PHYSICIAN_HOME_VISIT', 'DEVICE_INSTALLATION'])}</select></label>
      <label>Start<input type="datetime-local" name="start" required></label><label>Minutes<input type="number" name="minutes" value="45" min="15" max="240"></label><button class="btn">Publish</button></form></section>
      <section class="panel"><h2>Care team ${P('GraphQL')}</h2><form data-form="assign"><label>Episode<select name="episodeId">${data.episodes.items.map((e) => `<option value="${e.id}">${esc(e.summary && e.summary.displayName || e.id)}</option>`).join('')}</select></label>
      <label>Member<select name="memberId">${opts(data.careTeam.map((m) => m.id), '', Object.fromEntries(data.careTeam.map((m) => [m.id, `${m.id} ${m.name}`])))}</select></label><button class="btn">Assign</button></form>
      ${table(data.careTeam, [['Id', (m) => esc(m.id)], ['Name', (m) => esc(m.name)], ['Role', (m) => label(m.role)], ['Zone', (m) => esc(m.zone || 'all')]])}</section></div>
      <section class="panel"><h2>Next free slots ${P('REST')}</h2>${table(slots.slice(0, 30), [['Start', (s) => fmt(s.startAt)], ['Staff', (s) => esc(s.staffId)], ['Zone', (s) => esc(s.zone)], ['Type', (s) => label(s.type)]],
      (s) => btn('Withdraw', 'slot-del', { id: s.slotId }, 'small ghost'))}</section>`);
  },
};

async function loadBoard() {
  const f = S.boardFilter;
  const filter = { status: f.status === 'OPEN_EPISODES' ? ['ACTIVE', 'ESCALATED'] : [f.status] };
  ['condition', 'riskLevel', 'zone'].forEach((k) => { if (f[k]) filter[k] = f[k]; });
  if (S.role === 'nurse' && f.mine === 'yes') filter.nurseId = S.who;
  const d = await gql(`query($filter: EpisodeFilter) {
    wardStats { activeEpisodes openEscalations escalationsLast24h medianAlertToCaseSeconds deviceAdherenceRate byRisk { key count } }
    episodes(filter: $filter, first: 50) { total items { id condition status riskLevel zone
      summary { displayName age coverageStatus nextVisitAt lastAlertAt lastAlertSeverity } escalations(status: OPEN) { id } } } }`, { filter });
  const s = d.wardStats; const el = $('board-body'); if (!el) return;
  const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
  el.innerHTML = `<div class="kpis"><div class="kpi"><b>${s.activeEpisodes}</b><span>active episodes</span></div><div class="kpi"><b>${s.openEscalations}</b><span>open cases</span></div>
    <div class="kpi"><b>${s.escalationsLast24h}</b><span>cases in 24 h</span></div><div class="kpi"><b>${s.medianAlertToCaseSeconds ?? '–'} s</b><span>median alert → case</span></div>
    <div class="kpi"><b>${pct(s.deviceAdherenceRate)}</b><span>device adherence</span></div><div class="kpi"><b>${s.byRisk.map((r) => `${r.count} ${r.key[0]}`).join(' / ') || '–'}</b><span>risk H / M / L</span></div></div>
    <p class="muted">${d.episodes.total} episode(s). Click a row to open the patient.</p>
    ${table(d.episodes.items, [['Patient', (e) => esc(e.summary && e.summary.displayName || e.id.slice(0, 8))], ['Condition', (e) => label(e.condition)], ['Zone', (e) => esc(e.zone)],
    ['Status', (e) => badge(e.status)], ['Risk', (e) => badge(e.riskLevel)], ['Open cases', (e) => e.escalations.length], ['Last alert', (e) => (e.summary && e.summary.lastAlertSeverity
      ? `${badge(e.summary.lastAlertSeverity)} ${fmt(e.summary.lastAlertAt)}` : '')], ['Next visit', (e) => fmt(e.summary && e.summary.nextVisitAt)], ['Coverage', (e) => esc(e.summary && e.summary.coverageStatus)]],
    null, { act: 'open-episode', id: (e) => e.id })}`;
}

function renderWorkflow(w) {
  const el = $('wf-panel'); if (!el) return;
  const r = w.result || {};
  el.innerHTML = `<h2>${esc(w.workflowId)} ${badge(w.status)} <span class="muted">${label(w.type)}</span></h2>${w.error ? `<p><b>Error:</b> ${esc(w.error)}</p>` : ''}
    ${w.flags.length ? `<p><b>Flags:</b> ${w.flags.map(esc).join('; ')}</p>` : ''}
    <ol class="steps">${w.steps.map((s) => `<li>${P(s.protocol)} ${badge(s.status)} ${esc(s.name)} <span class="muted">· ${esc(s.service)}${s.attempts > 1 ? ` · ${s.attempts} attempts` : ''}</span>
      ${s.detail ? `<div class="detail mono">${esc(s.detail)}</div>` : ''}</li>`).join('')}</ol>
    ${r.patientId ? `<p>Patient <span class="mono">${esc(r.patientId)}</span> · authorization <span class="mono">${esc(r.numeroAccord)}</span></p>
      <p>Start the home kit (try scenarios hf-decompensation, copd-desaturation, hypoglycemia, offline):</p><pre>${esc(r.simulatorCommand)} --scenario ${({ HEART_FAILURE: 'hf-decompensation', COPD: 'copd-desaturation', DIABETES: 'hypoglycemia' })[w.input.condition] || 'stable'}</pre>` : ''}`;
}
async function trackWorkflow(id) {
  for (;;) {
    const w = await orch('GET', `/workflows/${id}`);
    renderWorkflow(w);
    if (w.status !== 'RUNNING') { if (w.result && w.result.patientId) await loadPatients(); return w; }
    await new Promise((res) => setTimeout(res, 700));
  }
}
function showSoap(target, r) {
  const resp = r.doc.getElementsByTagNameNS('*', 'Body')[0];
  const root = resp && resp.firstElementChild;
  let html = '';
  if (r.fault) html = `<p>${badge('FAILED')} ${esc(r.fault)} <span class="muted">(HTTP ${r.status})</span></p>`;
  else if (root) {
    const simple = [...root.children].filter((c) => !c.children.length);
    const groups = [...root.children].filter((c) => c.children.length);
    html = table(simple, [['Field', (c) => esc(c.localName)], ['Value', (c) => (/^(ACCORDE|RECONNUE|REFUSE|ANNULE|EN_ETUDE|NON_RECONNUE)$/.test(c.textContent) ? badge(c.textContent) : esc(c.textContent))]]);
    const byName = groups.reduce((m, g) => ({ ...m, [g.localName]: [...(m[g.localName] || []), g] }), {});
    Object.entries(byName).forEach(([name, items]) => {
      const cols = [...items[0].children].filter((c) => !c.children.length).map((c) => [c.localName, (it) => esc((it.getElementsByTagNameNS('*', c.localName)[0] || {}).textContent)]);
      html += `<p><b>${esc(name)}</b></p>${table(items, cols)}`;
    });
  }
  $(target).innerHTML = `${html}<details><summary>SOAP request (WS-Security header included)</summary><pre>${esc(r.request)}</pre></details>
    <details><summary>SOAP response</summary><pre>${esc(r.response)}</pre></details>`;
}

// ---------- actions (buttons) and forms ----------
const ACT = {
  'visit-set': async (d) => { await rest('PATCH', `/visits/${d.id}`, { status: d.s }); toast(`Visit ${d.s.toLowerCase()}`); go(S.tab); },
  'visit-cancel': async (d) => { await rest('DELETE', `/visits/${d.id}`); toast('Visit cancelled'); go(S.tab); },
  'visit-move': (d) => { S.moving = d.id; S.bookType = d.type; go('book'); },
  'move-cancel': () => { S.moving = null; go('book'); },
  'slot-book': async (d) => {
    if (S.moving) { await rest('PATCH', `/visits/${S.moving}`, { slotId: d.id }); S.moving = null; toast('Visit moved'); }
    else { await rest('POST', '/visits', { patientId: S.who, type: S.bookType, slotId: d.id }); toast('Visit requested'); }
    go('care');
  },
  'notif-read': async (d) => { await rest('PATCH', `/notifications/${d.id}`, { read: true }); go('care'); },
  'report-del': async (d) => { await rest('DELETE', `/symptom-reports/${d.id}`); go('checkin'); },
  'supply-del': async (d) => { await rest('DELETE', `/supply-requests/${d.id}`); go('supplies'); },
  'slot-del': async (d) => { await rest('DELETE', `/visit-slots/${d.id}`); toast('Slot withdrawn'); go('capacity'); },
  'open-episode': (d) => { S.episodeId = d.id; go('p360'); },
  'open-workflow': async (d) => { renderWorkflow(await orch('GET', `/workflows/${d.id}`)); $('wf-panel').scrollIntoView({ behavior: 'smooth' }); },
  'case-resolve': async (d) => {
    const note = window.prompt('Resolution note'); if (note === null) return;
    await gql('mutation($id: ID!, $n: String) { updateEscalationCase(id: $id, input: { status: RESOLVED, resolutionNote: $n }) { id } }', { id: d.id, n: note });
    toast('Case resolved'); go('escalations');
  },
  'alert-handled': async (d) => {
    const [a] = await grpc('AcknowledgeAlert', 'AlertAck', 'Alert', { alertId: d.id, actor: S.who || 'clinician', handled: true });
    Object.assign(S.alertItems.find((x) => x.alertId === d.id) || {}, a); S.alertDraw(); toast('Alert marked handled (gRPC-Web unary call)');
  },
};
const FORM = {
  'book-type': (d) => { S.bookType = d.type; go('book'); },
  checkin: async (d) => { await rest('POST', `/patients/${S.who}/symptom-reports`, { breathlessness: +d.breathlessness, swelling: +d.swelling, fatigue: +d.fatigue, ...(d.comment ? { comment: d.comment } : {}) }); toast('Check-in sent'); go('checkin'); },
  supply: async (d) => { await rest('POST', `/patients/${S.who}/supply-requests`, { item: d.item, quantity: +d.quantity, ...(d.note ? { note: d.note } : {}) }); toast('Request sent'); go('supplies'); },
  'tour-date': (d) => { S.tourDate = d.date; go('tour'); },
  'board-filter': (d) => { S.boardFilter = d; loadBoard(); },
  'pick-episode': (d) => { S.episodeId = d.id; go('p360'); },
  note: async (d) => { await gql('mutation($e: ID!, $a: String!, $t: String!) { addClinicalNote(episodeId: $e, author: $a, text: $t) { id } }', { e: S.episodeId, a: S.who, t: d.text }); go('p360'); },
  admit: async (d, form) => {
    const [identifiantUnique, numeroSejour, condition] = INSURED[d.who];
    form.querySelector('button').disabled = true;
    try {
      const wf = await orch('POST', '/admissions', { identifiantUnique, numeroSejour, condition, zone: d.zone, ...(d.phone ? { phone: d.phone } : {}),
        ...(d.cgName ? { caregiver: { name: d.cgName, relation: d.cgRelation || 'family', phone: d.cgPhone || '-' } } : {}) });
      const done = await trackWorkflow(wf.workflowId);
      toast(`Admission ${done.status.toLowerCase()}`, !done.status.startsWith('COMPLETED'));
    } finally { form.querySelector('button').disabled = false; }
  },
  apci: async (d) => showSoap('apci-out', await soap('consulterStatutAPCI', { identifiantUnique: d.id, codeAffection: d.code })),
  accord: async (d) => showSoap('accord-out', await soap('consulterAccordPrealable', { numeroAccord: d.num })),
  slot: async (d) => {
    const start = new Date(d.start);
    await rest('POST', '/visit-slots', { staffId: d.staffId, zone: d.zone, type: d.type, startAt: start.toISOString(), endAt: new Date(start.getTime() + d.minutes * 60000).toISOString() });
    toast('Slot published'); go('capacity');
  },
  assign: async (d) => { await gql('mutation($e: ID!, $m: ID!) { assignCareTeamMember(episodeId: $e, memberId: $m) { id } }', { e: d.episodeId, m: d.memberId }); toast('Member assigned'); },
};
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  e.preventDefault();
  try { await ACT[el.dataset.act](el.dataset); } catch (err) { toast(err.message, true); }
});
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('form[data-form]'); if (!f) return;
  e.preventDefault();
  try { await FORM[f.dataset.form](Object.fromEntries(new FormData(f)), f); } catch (err) { toast(err.message, true); }
});

// ---------- navigation ----------
async function fillWho() {
  const sel = $('who'); $('who-wrap').hidden = S.role === 'admin';
  let options = [];
  if (S.role === 'patient') {
    await loadPatients();
    options = Object.values(S.patients).filter((p) => p.status === 'ACTIVE').map((p) => [p.patientId, `${p.firstName} ${p.lastName}`]);
  } else if (S.role !== 'admin') {
    const role = S.role === 'nurse' ? 'NURSE' : 'COORDINATING_PHYSICIAN';
    options = (await gql('{ careTeam { id name role } }')).careTeam.filter((m) => m.role === role).map((m) => [m.id, `${m.id} · ${m.name}`]);
  }
  sel.innerHTML = options.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  S.who = options.length ? options[0][0] : '';
}
async function go(tab) {
  stopLive();
  S.tab = tab;
  $('tabs').innerHTML = TABS[S.role].map(([k, t]) => `<button class="${k === tab ? 'on' : ''}" data-tab="${k}">${t}</button>`).join('');
  if (S.role === 'patient' && !S.who) return show('<section class="panel"><p>No patient in the virtual ward yet. Switch to <b>Administrator</b> and admit one.</p></section>');
  try { await V[tab](); } catch (err) { show(`<section class="panel"><p>${badge('FAILED')} ${esc(err.message)}</p></section>`); }
}
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) go(b.dataset.tab); });
$('role').addEventListener('change', async (e) => { S.role = e.target.value; await fillWho(); go(TABS[S.role][0][0]); });
$('who').addEventListener('change', (e) => { S.who = e.target.value; go(S.tab); });

(async () => {
  initGrpc(await protobuf.load('/proto/telemetry.proto')); // global from vendor/protobuf.min.js
  await fillWho();
  go(TABS[S.role][0][0]);
})().catch((e) => show(`<section class="panel"><p>${badge('FAILED')} ${esc(e.message)}</p></section>`));
