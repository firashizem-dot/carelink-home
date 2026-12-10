// HomeWard single web client (CDC: one web client, consuming every service through the gateway).
// No framework and no build step: plain fetch for REST/GraphQL/SOAP, gRPC-Web for the telemetry hub,
// Server-Sent Events for the GraphQL subscription. Every call carries the Keycloak access token;
// the role in the token decides the menus, and the gateway and services enforce it again.
import { init as initGrpc, call as grpc } from './grpc-web.js';
import * as auth from './auth.js';

// ---------- one small helper per protocol (same origin = the gateway) ----------
const bearer = () => ({ authorization: `Bearer ${auth.token()}` });
async function send(url, opts, kind) {
  const r = await fetch(url, { ...opts, headers: { ...opts.headers, ...bearer() } });
  if (r.status === 401) { auth.expired(); throw new Error('Session expired: please sign in again'); }
  if (r.status === 204) return null;
  const text = await r.text();
  let d; try { d = JSON.parse(text); } catch { d = { message: text }; }
  if (r.status === 403) throw new Error(`Access denied: ${d.message || 'your role does not allow this'}`);
  if (!r.ok) throw new Error(`${kind} ${r.status}: ${d.message}`);
  return d;
}
const rest = (method, path, body) => send(`/api/v1${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, 'REST');
const orch = (method, path, body) => send(`/orchestrator/v1${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }, 'Orchestrator');
async function gql(query, variables = {}) {
  const d = await send('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) }, 'GraphQL');
  if (d.errors) throw new Error(`GraphQL: ${d.errors[0].message}`);
  return d.data;
}
// GraphQL subscription over Server-Sent Events, read with fetch so the token travels in a header
// (EventSource cannot set headers, and a token in the URL would end up in logs).
function subscribe(query, onData) {
  const ac = new AbortController();
  fetch(`/graphql?query=${encodeURIComponent(query)}`, { headers: { accept: 'text/event-stream', ...bearer() }, signal: ac.signal }).then(async (r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += value;
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
        if (/^event: next/m.test(block) && data) onData(JSON.parse(data));
      }
    }
  }).catch((e) => e.name !== 'AbortError' && toast(`Subscription: ${e.message}`, true));
  return ac;
}
// SOAP by hand, so the envelope and the WS-Security header are visible (read-only desk account).
// The gateway also requires the administrator's token: message-level and transport-level security together.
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
    headers: { 'content-type': 'text/xml; charset=utf-8', SOAPAction: `http://homeward.tn/legacy/v1/${operation}`, ...bearer() } });
  if (r.status === 401) { auth.expired(); throw new Error('Session expired'); }
  const text = await r.text();
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const fault = doc.getElementsByTagNameNS('*', 'Fault')[0];
  const msg = fault && (fault.getElementsByTagNameNS('*', 'message')[0] || fault.getElementsByTagNameNS('*', 'faultstring')[0] || fault);
  return { request: xml, response: text.replace(/></g, '>\n<'), status: r.status, doc, fault: msg ? msg.textContent : (r.ok ? null : text) };
}

// ---------- view helpers ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')).toString();
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '');
const hhmm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const ACRONYMS = { COPD: 'COPD', SPO2: 'SpO₂' };
const label = (s) => esc(ACRONYMS[s] || String(s || '').toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const badge = (s) => `<span class="badge ${esc(s)}">${label(s)}</span>`;
const P = (p) => `<span class="proto ${p}">${p}</span>`;
const btn = (text, act, data = {}, cls = 'small') => `<button class="btn ${cls}" data-act="${act}" ${Object.entries(data)
  .map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>${text}</button>`;
const opts = (values, selected, labels = {}) => values.map((v) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(labels[v] || v)}</option>`).join('');
const today = () => new Date().toISOString().slice(0, 10);
const ICONS = {
  home: 'M3 11l9-7 9 7M5 10v10h14V10', calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4', check: 'M9 4h6v3H9zM7 5H5v16h14V5h-2M9 14l2 2 4-4',
  box: 'M3 7l9-4 9 4-9 4zM3 7v10l9 4 9-4V7M12 11v10', heart: 'M12 20s-7-4.4-9-8.5C1.5 8 3.6 5 6.8 5c2 0 3.4 1.1 5.2 3 1.8-1.9 3.2-3 5.2-3 3.2 0 5.3 3 3.8 6.5C19 15.6 12 20 12 20z',
  route: 'M6 21v-9a4 4 0 0 1 4-4h8M15 5l3 3-3 3M6 3v3', grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  siren: 'M7 17v-5a5 5 0 0 1 10 0v5M5 17h14v3H5zM12 3v2M4.5 6.5l1.5 1.5M19.5 6.5L18 8', user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4 3.6-6 8-6s8 2 8 6',
  flag: 'M5 21V4h11l-2 4 2 4H5', plus: 'M12 5v14M5 12h14', flow: 'M4 4h6v5H4zM14 15h6v5h-6zM7 9v3a3 3 0 0 0 3 3h4',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4', layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10', bell: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 21h4', pulse: 'M3 12h4l3-7 4 14 3-7h4',
  doc: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h7', note: 'M5 4h14v16H5zM9 8h6M9 12h6M9 16h4',
};
const icon = (n) => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[n]}"/></svg>`;
const head = (ic, title, ...end) => `<div class="panel-head"><span class="ico">${icon(ic)}</span><h2>${title}</h2><span class="end">${end.join('')}</span></div>`;
const card = (ic, title, body, end = [], cls = '') => `<section class="panel ${cls}">${head(ic, title, ...end)}${body}</section>`;
function table(rows, cols, actions, click) {
  if (!rows.length) return '<p class="empty">Nothing to show yet.</p>';
  return `<table><tr>${cols.map(([h]) => `<th>${h}</th>`).join('')}${actions ? '<th></th>' : ''}</tr>${rows.map((r) => `<tr${click
    ? ` class="click" data-act="${click.act}" data-id="${esc(click.id(r))}"` : ''}>${cols.map(([, f]) => `<td>${f(r)}</td>`).join('')}${actions ? `<td>${actions(r)}</td>` : ''}</tr>`).join('')}</table>`;
}
const list = (rows, render) => (rows.length ? `<div class="list">${rows.map(render).join('')}</div>` : '<p class="empty">Nothing to show yet.</p>');
// Bar sparkline (the design's "mini bars"); light = for the navy card.
function bars(vals, { w = 120, h = 34, light = false } = {}) {
  if (!vals.length) return '';
  const mn = Math.min(...vals); const mx = Math.max(...vals); const rg = mx - mn || 1; const bw = w / Math.max(vals.length, light ? 30 : 16);
  return `<svg width="${w}" height="${h}" aria-hidden="true">${light ? '<defs><linearGradient id="g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ffb3a8"/><stop offset="1" stop-color="#ff6b6b"/></linearGradient></defs>' : ''}${vals.map((v, i) => {
    const bh = 4 + ((v - mn) / rg) * (h - 6);
    return `<rect x="${(i * bw + 1).toFixed(1)}" y="${((h - bh) / 2).toFixed(1)}" width="${Math.max(1.5, bw - 3).toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="${light ? 'url(#g)' : '#3651e8'}" opacity="${light ? 1 : 0.35 + (0.65 * i) / vals.length}"/>`;
  }).join('')}</svg>`;
}
function toast(text, err = false) {
  const d = document.createElement('div'); d.textContent = text; if (err) d.className = 'err';
  $('toast').appendChild(d); setTimeout(() => d.remove(), err ? 7000 : 4000);
}
const show = (html) => { $('view').innerHTML = html; };

// ---------- state ----------
const S = { user: null, role: '', who: '', tab: '', patients: {}, episodeId: '', bookType: 'NURSE_VISIT', moving: null, tourDate: today(),
  boardFilter: { status: 'OPEN_EPISODES' }, metric: null };
let live = []; // AbortControllers / EventSources of the current view
const stopLive = () => { live.forEach((x) => (x.abort ? x.abort() : x.close())); live = []; };
const patientName = (pid) => { const p = S.patients[pid]; return p ? esc(`${p.firstName} ${p.lastName}`) : `<span class="mono">${esc(pid.slice(0, 8))}</span>`; };
async function loadPatients() { (await rest('GET', '/patients')).forEach((p) => { S.patients[p.patientId] = p; }); }

const TABS = {
  patient: [['care', 'My care', 'home'], ['book', 'Book a visit', 'calendar'], ['checkin', 'Check-in', 'check'], ['supplies', 'Supplies', 'box'], ['readings', 'My readings', 'heart']],
  nurse: [['tour', 'My tour', 'route'], ['board', 'Ward board', 'grid'], ['alerts', 'Live alerts', 'siren'], ['p360', 'Patient 360', 'user']],
  physician: [['board', 'Ward board', 'grid'], ['escalations', 'Escalations', 'flag'], ['alerts', 'Live alerts', 'siren'], ['p360', 'Patient 360', 'user']],
  admin: [['admit', 'Admission', 'plus'], ['workflows', 'Workflows', 'flow'], ['coverage', 'Coverage', 'shield'], ['capacity', 'Capacity', 'layers']],
};
const ROLE_LABEL = { patient: 'Patient', nurse: 'Home care nurse', physician: 'Ward physician', admin: 'Ward administrator' };
const SUBTITLE = { patient: 'Your care at home: visits, check-ins and your live readings.', nurse: 'Your tour, your patients and the alerts that need you.',
  physician: 'Your virtual ward at a glance, updated live.', admin: 'Admissions, workflows, coverage and capacity.' };
const INSURED = [ // synthetic people known to the legacy system (S1)
  ['1000000001', 'HIS-2026-000101', 'HEART_FAILURE', 'Mohamed Ben Salah: heart failure, APCI recognized'],
  ['1000000002', 'HIS-2026-000102', 'DIABETES', 'Amira Trabelsi: diabetes, APCI recognized'],
  ['1000000003', 'HIS-2026-000103', 'COPD', 'Hedi Gharbi: COPD, APCI under review'],
  ['1000000004', 'HIS-2026-000104', 'HEART_FAILURE', 'Sana Mejri: rights closed (refusal)'],
];
const ZONES = ['TUNIS-NORD', 'TUNIS-SUD', 'ARIANA'];
const METRICS = { HEART_RATE: ['Heart rate', 'bpm'], SPO2: ['SpO₂', '%'], SYSTOLIC_BP: ['Systolic BP', 'mmHg'], DIASTOLIC_BP: ['Diastolic BP', 'mmHg'],
  BODY_WEIGHT: ['Weight', 'kg'], GLUCOSE: ['Glucose', 'mg/dL'], RESPIRATORY_RATE: ['Breathing rate', '/min'] };
const MAIN_METRIC = ['HEART_RATE', 'BODY_WEIGHT', 'SPO2', 'GLUCOSE'];
const WHOLE = ['HEART_RATE', 'SPO2', 'SYSTOLIC_BP', 'DIASTOLIC_BP', 'RESPIRATORY_RATE', 'GLUCOSE'];
const num = (v, m) => (WHOLE.includes(m) || Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);

// ---------- live vitals (gRPC-Web server streaming) ----------
// mode 'cards': metric cards (clinicians); mode 'hero': the navy vital card (patient).
function liveVitals(containerId, patientId, mode = 'cards') {
  const series = {};
  const draw = () => {
    const el = $(containerId); if (!el) return;
    const ms = Object.keys(series);
    if (!ms.length) { el.innerHTML = `<p class="empty">Waiting for readings from the home kit. Start the device simulator for this patient (the command is shown after admission).</p>`; return; }
    if (mode === 'hero') { el.innerHTML = hero(series); return; }
    el.innerHTML = `<div class="grid3">${ms.map((m) => {
      const pts = series[m]; const vals = pts.map((p) => p.v); const [name, unit] = METRICS[m] || [label(m), pts.at(-1).u];
      return `<div class="metric"><div class="metric-head">${name}<span class="badge">${esc(unit)}</span></div><div class="metric-box">
        <div class="metric-sub"><span>Last ${vals.length} readings</span><b>${num(Math.min(...vals), m)}–${num(Math.max(...vals), m)}</b></div>
        <div class="metric-row"><span class="v">${num(vals.at(-1), m)}<small>${esc(unit)}</small></span>${bars(vals.slice(-24))}</div></div>
        <div class="metric-time">measured ${fmt(new Date(pts.at(-1).t).toISOString())} (simulated time)</div></div>`;
    }).join('')}</div>`;
  };
  const ac = new AbortController(); live.push(ac);
  grpc('WatchVitals', 'WatchRequest', 'Reading', { patientId }, { signal: ac.signal, onMessage: (r) => {
    (series[r.metric] ||= []).push({ v: r.value, u: r.unit, t: r.measuredAtMs });
    if (series[r.metric].length > 40) series[r.metric].shift();
    draw();
  } }).catch((e) => e.name !== 'AbortError' && toast(`gRPC-Web: ${e.message}`, true));
  draw();
  S.redrawVitals = draw;
}
function hero(series) {
  const ms = Object.keys(series);
  const m = ms.includes(S.metric) ? S.metric : MAIN_METRIC.find((x) => ms.includes(x)) || ms[0];
  const pts = series[m]; const vals = pts.map((p) => p.v); const [name, unit] = METRICS[m] || [label(m), ''];
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return `<div class="vital"><div class="vital-head"><div><h2>${name}</h2><p>Live from your home kit, streamed over gRPC-Web</p></div>
      <div class="vital-tabs">${ms.map((x) => `<button class="${x === m ? 'on' : ''}" data-act="pick-metric" data-m="${x}">${(METRICS[x] || [x])[0]}</button>`).join('')}</div></div>
    <div class="vital-main"><div><div class="vital-value">${num(vals.at(-1), m)}<small>${esc(unit)}</small></div><div style="margin-top:14px">${bars(vals.slice(-30), { w: 260, h: 44, light: true })}</div></div>
      <svg class="vital-heart" viewBox="0 0 24 24" aria-hidden="true"><defs><radialGradient id="hg" cx="40%" cy="35%" r="70%"><stop offset="0" stop-color="#ffd1c4"/><stop offset=".45" stop-color="#ff7a6b"/><stop offset="1" stop-color="#c8283a"/></radialGradient></defs><path d="${ICONS.heart}" fill="url(#hg)"/></svg></div>
    <div class="vital-status"><i>✓</i>Your care team receives these readings and is alerted automatically if they cross your plan's limits.</div>
    <div class="vital-tiles"><div class="vital-tile"><span>Latest</span><b>${num(vals.at(-1), m)}<small>${esc(unit)}</small></b></div>
      <div class="vital-tile"><span>Highest</span><b>${num(Math.max(...vals), m)}<small>${esc(unit)}</small></b></div>
      <div class="vital-tile"><span>Average</span><b>${num(avg, m)}<small>${esc(unit)}</small></b></div>
      <div class="vital-tile"><span>Lowest</span><b>${num(Math.min(...vals), m)}<small>${esc(unit)}</small></b></div></div></div>`;
}

// ---------- views ----------
const visitRow = (v, actions = '') => `<div class="row"><span class="dot">${new Date(v.scheduledAt).getDate()}</span>
  <span class="grow"><b>${label(v.type)}</b><small>${fmt(v.scheduledAt)} · ${esc(v.staffId)}${v.notes ? ` · ${esc(v.notes)}` : ''}</small></span>
  ${v.priority === 'URGENT' ? badge('URGENT') : ''} ${badge(v.status)}<span class="acts">${actions}</span></div>`;
// Each view receives `show`, guarded by go(): a slow view never overwrites the page the user has moved to.
const V = {
  // ----- patient -----
  async care(show) {
    const [visits, inbox] = await Promise.all([rest('GET', `/visits?${qs({ patientId: S.who })}`), rest('GET', `/patients/${S.who}/notifications`)]);
    const open = visits.filter((v) => ['REQUESTED', 'CONFIRMED'].includes(v.status));
    show(`<div class="grid2">${card('calendar', 'Upcoming home visits', list(open, (v) => visitRow(v,
      (v.slotId ? btn('Move', 'visit-move', { id: v.visitId, type: v.type }, 'small ghost') : '') + btn('Cancel', 'visit-cancel', { id: v.visitId }, 'small ghost'))), [P('REST')])}
      ${card('bell', 'Inbox', list(inbox, (n) => `<div class="row"><span class="dot">${icon(n.kind === 'ALERT' ? 'siren' : 'bell')}</span><span class="grow"><b>${n.read ? '' : '• '}${esc(n.text)}</b>
        <small>${fmt(n.createdAt)} · for ${label(n.audience)}</small></span><span class="acts">${n.read ? '' : btn('Mark read', 'notif-read', { id: n.notificationId }, 'small ghost')}</span></div>`), [P('REST')])}</div>`);
  },
  async book(show) {
    const p = S.patients[S.who];
    const slots = await rest('GET', `/visit-slots?${qs({ zone: p.zone, type: S.bookType })}`);
    const byDay = slots.slice(0, 60).reduce((m, s) => { const d = new Date(s.startAt).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }); (m[d] ||= []).push(s); return m; }, {});
    show(card('calendar', S.moving ? 'Move a visit' : 'Book a home visit', `<form data-form="book-type"><label>Visit type<select name="type" onchange="this.form.requestSubmit()">${opts(['NURSE_VISIT', 'PHYSICIAN_HOME_VISIT', 'DEVICE_INSTALLATION'], S.bookType,
      { NURSE_VISIT: 'Nurse visit', PHYSICIAN_HOME_VISIT: 'Physician home visit', DEVICE_INSTALLATION: 'Device installation' })}</select></label>
      ${S.moving ? btn('Stop moving', 'move-cancel', {}, 'small ghost') : ''}</form><p class="muted">Free slots in your zone (${esc(p.zone)}). Urgent visits are booked by your care team.</p>
      <div class="slots">${Object.entries(byDay).map(([d, ss]) => `<div><h3>${esc(d)}</h3><div class="slot-chips">${ss.map((s) => `<button data-act="slot-book" data-id="${esc(s.slotId)}">${hhmm(s.startAt)}<small>${esc(s.staffId)}</small></button>`).join('')}</div></div>`).join('') || '<p class="empty">No free slot.</p>'}</div>`, [P('REST')]));
  },
  async checkin(show) {
    const reps = await rest('GET', `/patients/${S.who}/symptom-reports`);
    const slider = (k, t) => `<label>${t} <output>3</output><input type="range" name="${k}" min="0" max="10" value="3" oninput="this.previousElementSibling.value=this.value"></label>`;
    show(`<div class="grid2">${card('check', 'How do you feel today?', `<form data-form="checkin">${slider('breathlessness', 'Breathlessness')}${slider('swelling', 'Swelling')}${slider('fatigue', 'Fatigue')}
      <label style="flex:1 1 100%">Comment<input name="comment" maxlength="500" placeholder="Anything your nurse should know"></label><button class="btn">Send check-in</button></form>`, [P('REST')])}
      ${card('doc', 'History', table(reps, [['Date', (r) => r.date], ['Breath', (r) => r.breathlessness], ['Swelling', (r) => r.swelling], ['Fatigue', (r) => r.fatigue], ['Comment', (r) => esc(r.comment)]],
    (r) => btn('Delete', 'report-del', { id: r.reportId }, 'small ghost')))}</div>`);
  },
  async supplies(show) {
    const reqs = await rest('GET', `/patients/${S.who}/supply-requests`);
    show(`<div class="grid2">${card('box', 'Request supplies', `<form data-form="supply"><label>Item<select name="item">${opts(['TEST_STRIPS', 'DRESSINGS', 'BATTERIES', 'OXYGEN_TUBING', 'OTHER'])}</select></label>
      <label>Quantity<input type="number" name="quantity" min="1" max="50" value="1" style="width:90px"></label><label style="flex:1">Note<input name="note" maxlength="300"></label><button class="btn">Request</button></form>`, [P('REST')])}
      ${card('doc', 'My requests', list(reqs, (r) => `<div class="row"><span class="dot">${r.quantity}</span><span class="grow"><b>${label(r.item)}</b><small>${fmt(r.createdAt)}${r.note ? ` · ${esc(r.note)}` : ''}</small></span>
        ${badge(r.status)}<span class="acts">${r.status === 'REQUESTED' ? btn('Withdraw', 'supply-del', { id: r.requestId }, 'small ghost') : ''}</span></div>`))}</div>`);
  },
  async readings(show) {
    show(`<div class="grid2"><div id="vitals"></div>${card('pulse', 'How this works', `<p>Your home kit sends each measurement to the telemetry hub over <b>gRPC</b> (bidirectional stream).
      This page subscribes with <b>gRPC-Web</b> (server streaming <span class="mono">WatchVitals</span>) through the gateway, which checks that these vitals are yours.</p>
      <p class="muted">If a reading crosses your plan's limits, an alert starts the escalation workflow: your nurse may call you, book an urgent visit, or start a teleconsultation.</p>`, [P('gRPC-Web')])}</div>`);
    liveVitals('vitals', S.who, 'hero');
  },
  // ----- nurse -----
  async tour(show) {
    const visits = await rest('GET', `/visits?${qs({ staffId: S.who, date: S.tourDate })}`);
    const days = [...Array(7)].map((_, k) => { const d = new Date(); d.setDate(d.getDate() + k - 1); return d.toISOString().slice(0, 10); });
    show(card('route', `Tour of ${esc(S.user.name)} (${esc(S.who)})`, `<div class="days">${days.map((d) => `<button class="${d === S.tourDate ? 'on' : ''}" data-act="tour-day" data-d="${d}">
      <span>${new Date(d).toLocaleDateString('en-GB', { weekday: 'short' })}</span><b>${new Date(d).getDate()}</b></button>`).join('')}</div>
      ${list(visits, (v) => `<div class="row ${v.priority === 'URGENT' ? 'sev-URGENT' : ''}"><span class="dot">${hhmm(v.scheduledAt)}</span><span class="grow"><b>${patientName(v.patientId)}</b>
        <small>${label(v.type)}${v.notes ? ` · ${esc(v.notes)}` : ''}</small></span>${v.priority === 'URGENT' ? badge('URGENT') : ''} ${badge(v.status)}<span class="acts">${v.status === 'REQUESTED'
        ? btn('Confirm', 'visit-set', { id: v.visitId, s: 'CONFIRMED' }) : v.status === 'CONFIRMED' ? btn('Done', 'visit-set', { id: v.visitId, s: 'DONE' }) + btn('Missed', 'visit-set', { id: v.visitId, s: 'MISSED' }, 'small ghost') : ''}</span></div>`)}`, [P('REST')]));
  },
  // ----- clinicians -----
  async board(show) {
    const f = S.boardFilter;
    show(card('grid', 'Virtual ward', `<form data-form="board-filter"><label>Status<select name="status">${opts(['OPEN_EPISODES', 'ADMITTING', 'CLOSED', 'CANCELLED'], f.status, { OPEN_EPISODES: 'Active + escalated' })}</select></label>
      <label>Condition<select name="condition"><option value="">All</option>${opts(['HEART_FAILURE', 'COPD', 'DIABETES'], f.condition)}</select></label>
      <label>Risk<select name="riskLevel"><option value="">All</option>${opts(['HIGH', 'MEDIUM', 'LOW'], f.riskLevel)}</select></label>
      <label>Zone<select name="zone"><option value="">All</option>${opts(ZONES, f.zone)}</select></label>
      ${S.role === 'nurse' ? `<label>Mine only<select name="mine">${opts(['no', 'yes'], f.mine || 'no')}</select></label>` : ''}<button class="btn">Apply</button></form>
      <div id="board-body" style="margin-top:14px"></div>`, [P('GraphQL'), '<span class="chip soft">live: subscription over SSE</span>']));
    const sub = 'subscription { escalationOpened { id severity message patientId } }';
    live.push(subscribe(sub, (d) => { const c = d.data.escalationOpened; toast(`New ${c.severity} case: ${c.message}`); loadBoard(); }));
    await loadBoard();
  },
  async p360(show) {
    const items = (await gql('{ episodes(first: 100, filter: { status: [ACTIVE, ESCALATED, CLOSED] }) { items { id status condition summary { displayName } } } }')).episodes.items;
    if (!S.episodeId && items.length) S.episodeId = items[0].id;
    if (!S.episodeId) return show(card('user', 'Patient 360', '<p class="empty">No episode yet. The ward administrator admits patients.</p>'));
    const picker = `<form data-form="pick-episode"><label>Patient<select name="id" onchange="this.form.requestSubmit()">${items.map((e) => `<option value="${e.id}" ${e.id === S.episodeId ? 'selected' : ''}>${esc(e.summary && e.summary.displayName || e.id.slice(0, 8))} · ${label(e.condition)} · ${label(e.status)}</option>`).join('')}</select></label></form>`;
    const { episode: e } = await gql(`query($id: ID!) { episode(id: $id) { id patientId condition status riskLevel zone authorizationNumber coverageRate admittedAt
      dischargeDiagnoses { code label } summary { displayName age coverageStatus nextVisitAt }
      carePlan { goals visitFrequencyPerWeek samplingSeconds referralDepartment monitoringRules { ruleId metric type threshold windowSeconds severity description }
        escalationProtocol { severity actions maxResponseMinutes } }
      careTeam { id name role } notes { author text createdAt }
      escalations { id severity ruleId message status openedAt responseSeconds flags actions { type status reference } } } }`, { id: S.episodeId });
    const s = e.summary || {};
    show(`<section class="panel">${picker}</section>
      <div class="grid2"><section class="panel">${head('user', `${esc(s.displayName)}`, badge(e.status), badge(e.riskLevel), P('GraphQL'))}
        <div class="kpis"><div class="kpi"><span>Condition</span><b style="font-size:18px">${label(e.condition)}</b></div><div class="kpi"><span>Age</span><b>${s.age ?? '–'}</b></div>
          <div class="kpi"><span>Coverage</span><b style="font-size:15px">${esc(s.coverageStatus || '–')}</b></div><div class="kpi"><span>Next visit</span><b style="font-size:16px">${fmt(s.nextVisitAt) || '–'}</b></div></div>
        <p class="muted">Zone ${esc(e.zone)} · admitted ${fmt(e.admittedAt)} · authorization <span class="mono">${esc(e.authorizationNumber)}</span><br>
        Diagnoses: ${e.dischargeDiagnoses.map((d) => `<span class="mono">${esc(d.code)}</span> ${esc(d.label)}`).join('; ')}<br>Team: ${e.careTeam.map((m) => `${esc(m.name)} (${label(m.role)})`).join(', ')}</p></section>
        ${card('pulse', 'Live vitals', '<div id="vitals"></div>', [P('gRPC-Web')])}</div>
      <div class="grid2">${card('doc', 'Care plan: monitoring rules', `${table(e.carePlan.monitoringRules, [['Rule', (r) => `<span class="mono">${esc(r.ruleId)}</span>`], ['Meaning', (r) => esc(r.description)], ['Severity', (r) => badge(r.severity)]])}
        <p class="muted">Escalation protocol: ${e.carePlan.escalationProtocol.map((x) => `${label(x.severity)} → ${x.actions.map(label).join(', ')} (≤ ${x.maxResponseMinutes} min)`).join(' · ')}</p>`, [P('GraphQL')])}
      ${card('flag', 'Escalation cases', list(e.escalations, (c) => caseRow(c)))}</div>
      ${card('note', 'Clinical notes', `<form data-form="note"><label style="flex:1">Note<input name="text" required placeholder="Write a note for the team"></label><button class="btn">Add note</button></form>
        ${list(e.notes, (n) => `<div class="row"><span class="dot">${esc((n.author || '?').slice(0, 2).toUpperCase())}</span><span class="grow"><b>${esc(n.text)}</b><small>${esc(n.author)} · ${fmt(n.createdAt)}</small></span></div>`)}`, [P('GraphQL')])}`);
    liveVitals('vitals', e.patientId);
  },
  async alerts(show) {
    show(card('siren', 'Live alert feed', '<div id="alert-list"><p class="empty">Listening…</p></div>', [P('gRPC-Web'), '<span class="chip soft">server streaming; unacknowledged alerts replayed first</span>']));
    const items = []; S.alertItems = items;
    S.alertDraw = () => { const el = $('alert-list'); if (el) el.innerHTML = list(items, (a) => `<div class="row sev-${a.severity}"><span class="dot">${num(a.observedValue)}</span>
      <span class="grow"><b>${esc(a.message)}</b><small>${patientName(a.patientId)} · <span class="mono">${esc(a.ruleId)}</span> · ${fmt(new Date(a.raisedAtMs).toISOString())}${a.caseId ? ` · case <span class="mono">${esc(a.caseId)}</span>` : ''}</small></span>
      ${badge(a.severity)} ${a.status !== 'NEW' ? badge(a.status) : ''}<span class="acts">${a.status !== 'HANDLED' ? btn('Mark handled', 'alert-handled', { id: a.alertId }) : ''}</span></div>`); };
    const ac = new AbortController(); live.push(ac);
    grpc('SubscribeAlerts', 'AlertSubscription', 'Alert', { includeUnacknowledged: true }, { signal: ac.signal, onMessage: (a) => { items.unshift(a); S.alertDraw(); } })
      .catch((e) => e.name !== 'AbortError' && toast(`gRPC-Web: ${e.message}`, true));
  },
  async escalations(show) {
    const { escalations } = await gql('{ escalations(filter: { status: OPEN }) { id episodeId patientId severity ruleId message status openedAt responseSeconds flags actions { type status reference } } }');
    show(card('flag', 'Open escalation cases', list(escalations, (c) => caseRow(c, btn('Open patient', 'open-episode', { id: c.episodeId }, 'small ghost') + btn('Resolve', 'case-resolve', { id: c.id }))), [P('GraphQL')]));
  },
  // ----- administrator -----
  async admit(show) {
    show(`<div class="grid2">${card('plus', 'Admit a discharged patient (WF-1)', `<form data-form="admit"><label style="flex:1 1 100%">Insured person (legacy system)<select name="who">${INSURED.map((x, k) => `<option value="${k}">${esc(x[3])}</option>`).join('')}</select></label>
      <label>Zone<select name="zone">${opts(ZONES)}</select></label><label>Phone<input name="phone" value="+216 98 000 000"></label>
      <label>Caregiver name<input name="cgName" value="Family member"></label><label>Relation<input name="cgRelation" value="daughter"></label>
      <label>Caregiver phone<input name="cgPhone" value="+216 20 000 000"></label><button class="btn">Start admission <span class="arrow">→</span></button></form>
      <p class="muted">The orchestrator then calls SOAP (coverage), REST (profile, visits), GraphQL (episode) and gRPC (monitoring), and undoes its steps if one fails.</p>`, [P('Orchestrator')])}
      <section class="panel" id="wf-panel">${head('flow', 'Step log')}<p class="empty">The saga's steps appear here, one line per service call.</p></section></div>`);
  },
  async workflows(show) {
    const rows = await orch('GET', '/workflows?limit=60');
    show(`<div class="grid2">${card('flow', 'Workflow monitor', table(rows, [['Started', (w) => fmt(w.createdAt)], ['Type', (w) => label(w.type)], ['Status', (w) => badge(w.status)],
      ['Subject', (w) => esc(w.type === 'ADMISSION' ? `${w.input.identifiantUnique} ${w.input.condition}` : `${w.input.severity} ${w.input.ruleId}`)]], null, { act: 'open-workflow', id: (w) => w.workflowId }), [P('Orchestrator')])}
      <section class="panel" id="wf-panel">${head('flow', 'Step log')}<p class="empty">Click a workflow to see its steps.</p></section></div>`);
  },
  async coverage(show) {
    show(`<div class="grid2">${card('shield', 'APCI status', `<form data-form="apci"><label>Insured ID<input name="id" value="1000000001"></label><label>Condition<select name="code">${opts(['APCI-CARDIOPATHIE', 'APCI-DIABETE', 'APCI-INSUF-RESP'])}</select></label><button class="btn">Ask CNAM</button></form><div id="apci-out"></div>`, [P('SOAP'), '<span class="mono">consulterStatutAPCI</span>'])}
      ${card('doc', 'Prior authorization', `<form data-form="accord"><label>Authorization number<input name="num" value="AP1-${new Date().getFullYear()}-000001"></label><button class="btn">Look up</button></form><div id="accord-out"></div>`, [P('SOAP'), '<span class="mono">consulterAccordPrealable</span>'])}</div>
      <p class="muted">The desk signs SOAP messages with the read-only WS-Security account <span class="mono">guichet</span> (write operations are refused with a typed SOAP fault), and the gateway also requires your administrator token.</p>`);
  },
  async capacity(show) {
    const [slots, data] = await Promise.all([rest('GET', '/visit-slots'), gql('{ careTeam { id name role zone } episodes(first: 100, filter: { status: [ACTIVE, ESCALATED] }) { items { id summary { displayName } } } }')]);
    show(`<div class="grid2">${card('calendar', 'Publish a slot', `<form data-form="slot"><label>Staff<select name="staffId">${opts(data.careTeam.map((m) => m.id))}</select></label>
      <label>Zone<select name="zone">${opts(ZONES)}</select></label><label>Type<select name="type">${opts(['NURSE_VISIT', 'PHYSICIAN_HOME_VISIT', 'DEVICE_INSTALLATION'])}</select></label>
      <label>Start<input type="datetime-local" name="start" required></label><label>Minutes<input type="number" name="minutes" value="45" min="15" max="240" style="width:90px"></label><button class="btn">Publish</button></form>`, [P('REST')])}
      ${card('user', 'Care team', `<form data-form="assign"><label>Episode<select name="episodeId">${data.episodes.items.map((e) => `<option value="${e.id}">${esc(e.summary && e.summary.displayName || e.id)}</option>`).join('')}</select></label>
      <label>Member<select name="memberId">${opts(data.careTeam.map((m) => m.id), '', Object.fromEntries(data.careTeam.map((m) => [m.id, `${m.id} ${m.name}`])))}</select></label><button class="btn">Assign</button></form>
      ${table(data.careTeam, [['Id', (m) => esc(m.id)], ['Name', (m) => esc(m.name)], ['Role', (m) => label(m.role)], ['Zone', (m) => esc(m.zone || 'all')]])}`, [P('GraphQL')])}</div>
      ${card('layers', 'Next free slots', table(slots.slice(0, 30), [['Start', (s) => fmt(s.startAt)], ['Staff', (s) => esc(s.staffId)], ['Zone', (s) => esc(s.zone)], ['Type', (s) => label(s.type)]],
    (s) => btn('Withdraw', 'slot-del', { id: s.slotId }, 'small ghost')), [P('REST')])}`);
  },
};
const caseRow = (c, actions = '') => `<div class="row sev-${c.severity}"><span class="dot">${icon('flag')}</span><span class="grow"><b>${esc(c.message)}</b>
  <small>${c.patientId ? `${patientName(c.patientId)} · ` : ''}opened ${fmt(c.openedAt)} · alert to case ${c.responseSeconds}s<br>${c.actions.map((a) => `${label(a.type)} ${badge(a.status)}`).join(' · ')}${c.flags.length ? `<br>Flags: ${c.flags.map(esc).join('; ')}` : ''}</small></span>
  ${badge(c.severity)} ${c.status ? badge(c.status) : ''}<span class="acts">${actions}</span></div>`;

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
  el.innerHTML = `<div class="kpis"><div class="kpi"><span>Active episodes</span><b>${s.activeEpisodes}</b></div><div class="kpi"><span>Open cases</span><b>${s.openEscalations}</b></div>
    <div class="kpi"><span>Cases in 24 h</span><b>${s.escalationsLast24h}</b></div><div class="kpi"><span>Median alert → case</span><b>${s.medianAlertToCaseSeconds ?? '–'}<small> s</small></b></div>
    <div class="kpi"><span>Device adherence</span><b>${pct(s.deviceAdherenceRate)}</b></div><div class="kpi"><span>Risk H / M / L</span><b>${['HIGH', 'MEDIUM', 'LOW'].map((k) => (s.byRisk.find((r) => r.key === k) || { count: 0 }).count).join(' / ')}</b></div></div>
    <p class="muted">${d.episodes.total} episode(s). Click a row to open the patient.</p>
    ${table(d.episodes.items, [['Patient', (e) => `<b>${esc(e.summary && e.summary.displayName || e.id.slice(0, 8))}</b>`], ['Condition', (e) => label(e.condition)], ['Zone', (e) => esc(e.zone)],
    ['Status', (e) => badge(e.status)], ['Risk', (e) => badge(e.riskLevel)], ['Open cases', (e) => e.escalations.length], ['Last alert', (e) => (e.summary && e.summary.lastAlertSeverity
      ? `${badge(e.summary.lastAlertSeverity)} ${fmt(e.summary.lastAlertAt)}` : '')], ['Next visit', (e) => fmt(e.summary && e.summary.nextVisitAt)], ['Coverage', (e) => esc(e.summary && e.summary.coverageStatus)]],
    null, { act: 'open-episode', id: (e) => e.id })}`;
}

// Step log of one workflow, like the reference project's intervention timeline: protocol, status, duration.
function renderWorkflow(w) {
  const el = $('wf-panel'); if (!el) return;
  const r = w.result || {};
  const ms = (s) => (s.startedAt && s.endedAt ? `${Math.max(0, Date.parse(s.endedAt) - Date.parse(s.startedAt))} ms` : '');
  const last = w.steps.length - 1;
  el.innerHTML = `${head('flow', `${label(w.type)} workflow`, badge(w.status))}<p class="muted mono">${esc(w.workflowId)}</p>
    ${w.error ? `<p><b>Error:</b> ${esc(w.error)}</p>` : ''}${w.flags.length ? `<p><b>Flags:</b> ${w.flags.map(esc).join('; ')}</p>` : ''}
    <div class="list timeline">${w.steps.map((s, k) => `<div class="row ${w.status === 'RUNNING' && k === last ? 'on' : ''}"><span class="dot">${k + 1}</span>
      <span class="grow"><b>${esc(s.name)}</b><small>${esc(s.service)}${s.attempts > 1 ? ` · ${s.attempts} attempts` : ''}${s.detail ? ` · ${esc(s.detail)}` : ''}</small></span>
      ${P(s.protocol)} ${badge(s.status)}<span class="dur">${ms(s)}</span></div>`).join('')}</div>
    ${r.patientId ? `<p style="margin-top:14px">Patient <span class="mono">${esc(r.patientId)}</span> · authorization <span class="mono">${esc(r.numeroAccord)}</span></p>
      <p class="muted">Start the home kit (scenarios: hf-decompensation, copd-desaturation, hypoglycemia, offline, stable):</p><pre>${esc(r.simulatorCommand)} --scenario ${({ HEART_FAILURE: 'hf-decompensation', COPD: 'copd-desaturation', DIABETES: 'hypoglycemia' })[w.input.condition] || 'stable'}</pre>` : ''}`;
}
async function trackWorkflow(id) {
  for (;;) {
    const w = await orch('GET', `/workflows/${id}`);
    renderWorkflow(w);
    if (w.status !== 'RUNNING') return w;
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
  $(target).innerHTML = `<div style="margin-top:12px">${html}</div><details><summary>SOAP request (WS-Security header included)</summary><pre>${esc(r.request)}</pre></details>
    <details><summary>SOAP response</summary><pre>${esc(r.response)}</pre></details>`;
}

// ---------- actions (buttons) and forms ----------
const ACT = {
  recheck: () => go('care'),
  'visit-set': async (d) => { await rest('PATCH', `/visits/${d.id}`, { status: d.s }); toast(`Visit ${d.s.toLowerCase()}`); go(S.tab); },
  'visit-cancel': async (d) => { await rest('DELETE', `/visits/${d.id}`); toast('Visit cancelled'); go(S.tab); },
  'visit-move': (d) => { S.moving = d.id; S.bookType = d.type; go('book'); },
  'move-cancel': () => { S.moving = null; go('book'); },
  'slot-book': async (d) => {
    if (S.moving) { await rest('PATCH', `/visits/${S.moving}`, { slotId: d.id }); S.moving = null; toast('Visit moved'); }
    else { await rest('POST', '/visits', { patientId: S.who, type: S.bookType, slotId: d.id }); toast('Visit requested'); }
    go('care');
  },
  'tour-day': (d) => { S.tourDate = d.d; go('tour'); },
  'pick-metric': (d) => { S.metric = d.m; if (S.redrawVitals) S.redrawVitals(); },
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
    const [a] = await grpc('AcknowledgeAlert', 'AlertAck', 'Alert', { alertId: d.id, actor: S.user.username, handled: true });
    Object.assign(S.alertItems.find((x) => x.alertId === d.id) || {}, a); S.alertDraw(); toast('Alert marked handled (gRPC-Web unary call)');
  },
};
const FORM = {
  'book-type': (d) => { S.bookType = d.type; go('book'); },
  checkin: async (d) => { await rest('POST', `/patients/${S.who}/symptom-reports`, { breathlessness: +d.breathlessness, swelling: +d.swelling, fatigue: +d.fatigue, ...(d.comment ? { comment: d.comment } : {}) }); toast('Check-in sent'); go('checkin'); },
  supply: async (d) => { await rest('POST', `/patients/${S.who}/supply-requests`, { item: d.item, quantity: +d.quantity, ...(d.note ? { note: d.note } : {}) }); toast('Request sent'); go('supplies'); },
  'board-filter': (d) => { S.boardFilter = d; loadBoard(); },
  'pick-episode': (d) => { S.episodeId = d.id; go('p360'); },
  note: async (d) => { await gql('mutation($e: ID!, $a: String!, $t: String!) { addClinicalNote(episodeId: $e, author: $a, text: $t) { id } }', { e: S.episodeId, a: S.user.name, t: d.text }); go('p360'); },
  admit: async (d, form) => {
    const [identifiantUnique, numeroSejour, condition] = INSURED[d.who];
    form.querySelector('button').disabled = true;
    try {
      const wf = await orch('POST', '/admissions', { identifiantUnique, numeroSejour, condition, zone: d.zone, ...(d.phone ? { phone: d.phone } : {}),
        ...(d.cgName ? { caregiver: { name: d.cgName, relation: d.cgRelation || 'family', phone: d.cgPhone || '-' } } : {}) });
      const done = await trackWorkflow(wf.workflowId);
      toast(`Admission ${done.status.toLowerCase().replace(/_/g, ' ')}`, !done.status.startsWith('COMPLETED'));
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
let navSeq = 0;
async function go(tab) {
  stopLive();
  const mine = ++navSeq;
  const render = (html) => { if (mine === navSeq) show(html); };
  if (S.role === 'patient' && !S.who) await findMyRecord(); // admitted since sign-in?
  if (mine !== navSeq) return;
  const waiting = S.role === 'patient' && !S.who;
  const tabs = waiting ? TABS.patient.slice(0, 1) : TABS[S.role];
  if (!tabs.some(([k]) => k === tab)) tab = tabs[0][0];
  S.tab = tab;
  $('tabs').innerHTML = tabs.map(([k, t, ic]) => `<button class="${k === tab ? 'on' : ''}" data-tab="${k}">${icon(ic)}${t}</button>`).join('');
  if (waiting) return waitForAdmission(render);
  try { await V[tab](render); } catch (err) { render(card('siren', 'Something went wrong', `<p>${badge('FAILED')} ${esc(err.message)}</p>`)); }
}
// A patient's own ACTIVE record (the REST service returns only theirs); it appears when the admission workflow completes.
async function findMyRecord() {
  await loadPatients();
  const mine = Object.values(S.patients).filter((p) => p.status === 'ACTIVE').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  S.who = mine.length ? mine[0].patientId : '';
}
// Not admitted yet: one tab, and the page checks again every 5 s so it opens by itself after the admission.
function waitForAdmission(render) {
  render(card('home', 'Not in the virtual ward yet', `<p class="empty">Your visits, check-ins, supplies and live readings appear here once the ward administrator has admitted you.
    This page checks again every 5 seconds.</p>${btn('Check now', 'recheck')}`));
  const t = setInterval(async () => { try { await findMyRecord(); if (S.who) go('care'); } catch { /* next try */ } }, 5000);
  live.push({ close: () => clearInterval(t) });
}
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) go(b.dataset.tab); });

// ---------- sign-in and session ----------
const DEMO = [['patient.bensalah', 'patient123', 'Patient', 'Mohamed Ben Salah'], ['patient.trabelsi', 'patient123', 'Patient', 'Amira Trabelsi'],
  ['nurse.hamdi', 'nurse123', 'Nurse', 'Rania Hamdi · NUR-01'], ['dr.ayari', 'doctor123', 'Physician', 'Dr Nadia Ayari · PHY-01'], ['admin.ward', 'admin123', 'Administrator', 'Leila Mansour']];
const initials = (name) => name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
function showLogin(message = '') {
  stopLive();
  $('app').hidden = true; $('login').hidden = false; $('login-error').textContent = message;
  $('demo-accounts').innerHTML = DEMO.map(([u, p, r, n]) => `<button type="button" class="demo-row" data-u="${u}" data-p="${p}"><span class="avatar" style="width:30px;height:30px;font-size:11px">${initials(n)}</span>
    <span><b>${u}</b><br><small>${esc(n)}</small></span><span class="badge">${r}</span></button>`).join('');
}
$('demo-accounts').addEventListener('click', (e) => {
  const b = e.target.closest('.demo-row'); if (!b) return;
  const f = $('login-form'); f.username.value = b.dataset.u; f.password.value = b.dataset.p; f.requestSubmit();
});
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target; const b = f.querySelector('button'); b.disabled = true; $('login-error').textContent = '';
  try { await auth.login(f.username.value.trim(), f.password.value); f.reset(); await startApp(); }
  catch (err) { $('login-error').textContent = err.message; }
  finally { b.disabled = false; }
});
$('logout').innerHTML = icon('logout');
$('logout').addEventListener('click', async () => { stopLive(); await auth.logout(); showLogin('You are signed out.'); });

async function startApp() {
  const u = auth.user();
  if (!u.role) { await auth.logout(); return showLogin('This account has no HomeWard role.'); }
  Object.assign(S, { user: u, role: u.role, who: '', episodeId: '', patients: {}, moving: null });
  $('login').hidden = true; $('app').hidden = false;
  $('me-avatar').textContent = initials(u.name); $('me-name').textContent = u.name; $('me-role').textContent = ROLE_LABEL[u.role] + (u.staffId ? ` · ${u.staffId}` : '');
  const h = new Date().getHours();
  $('hello-title').textContent = `Good ${h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening'}, ${u.firstName}`;
  $('hello-sub').textContent = SUBTITLE[u.role];
  $('today').innerHTML = `${icon('calendar')} ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  if (u.role === 'patient') await findMyRecord(); // a patient only receives their own records (checked by the REST service)
  else { await loadPatients(); if (u.role !== 'admin') S.who = u.staffId || ''; }
  go(TABS[S.role][0][0]);
}

(async () => {
  initGrpc(await protobuf.load('/proto/telemetry.proto'), { getToken: auth.token, unauthorized: () => auth.expired() }); // protobuf: global from vendor/
  if (auth.restore(() => showLogin('Your session has expired. Please sign in again.'))) await startApp();
  else showLogin();
})().catch((e) => { $('login').hidden = false; $('login-error').textContent = e.message; });
