// Business processes (CDC Part A). A tiny, explicit saga engine: every step is
// persisted (status, attempts, duration), retried only when the error is
// retryable, and paired with a compensation when it creates something.
const crypto = require('node:crypto');
const { ServiceError } = require('./clients');

const APCI_CODE = { HEART_FAILURE: 'APCI-CARDIOPATHIE', COPD: 'APCI-INSUF-RESP', DIABETES: 'APCI-DIABETE' };
const DEFAULT_PROTOCOL = { // used only if the ward board (S3) cannot be read
  WATCH: { actions: ['REQUEST_CHECKIN'], maxResponseMinutes: 720 },
  URGENT: { actions: ['BOOK_URGENT_VISIT', 'NOTIFY_CAREGIVER'], maxResponseMinutes: 240 },
  CRITICAL: { actions: ['TELECONSULTATION_NOW', 'NOTIFY_CAREGIVER'], maxResponseMinutes: 15 },
};
const day = (x) => (x instanceof Date ? x.toISOString() : String(x)).slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const qs = (o) => new URLSearchParams(o).toString();
const business = (msg) => new ServiceError('care-orchestrator', msg, { retryable: false, business: true });

const Q = {
  createEpisode: `mutation($i: CreateCareEpisodeInput!) { createCareEpisode(input: $i) { id
      carePlan { samplingSeconds visitFrequencyPerWeek monitoringRules { ruleId metric type threshold windowSeconds severity description } }
      careTeam { id role } } }`,
  cancelEpisode: 'mutation($id: ID!) { cancelEpisode(id: $id, reason: "admission compensated") { id status } }',
  publish: `mutation($id: ID!, $p: ID!, $s: PatientSummaryInput!) { activateEpisode(id: $id) { status }
      updatePatientSummary(patientId: $p, input: $s) { updatedAt } }`,
  openCases: 'query($p: ID!) { escalations(filter: { patientId: $p, status: OPEN }) { id severity ruleId } }',
  attach: 'mutation($id: ID!, $a: String!) { updateEscalationCase(id: $id, input: { extraAlertId: $a }) { id alertIds } }',
  episodeByPatient: `query($p: ID!) { episodeByPatient(patientId: $p) { id status condition zone authorizationNumber
      carePlan { samplingSeconds referralDepartment escalationProtocol { severity actions maxResponseMinutes }
        monitoringRules { ruleId metric type threshold windowSeconds severity description } }
      careTeam { id role } } }`,
  createCase: 'mutation($i: CreateEscalationCaseInput!) { createEscalationCase(input: $i) { id responseSeconds } }',
};

function createEngine(db, clients, cfg, log) {
  const { legacy, rest, gql, hub } = clients;
  const now = () => new Date().toISOString();

  const save = (wf) => db.prepare(`UPDATE workflows SET status = ?, result = ?, flags = ?, error = ?, updatedAt = ? WHERE workflowId = ?`)
    .run(wf.status, JSON.stringify(wf.result || {}), JSON.stringify(wf.flags), wf.error || null, now(), wf.id);

  function start(type, input, alertId = null) {
    const wf = { id: `${type === 'ADMISSION' ? 'WF1' : 'WF2'}-${crypto.randomUUID().slice(0, 8)}`, type, input, status: 'RUNNING',
      seq: 0, flags: [], undo: [], pivot: false };
    db.prepare('INSERT INTO workflows VALUES (?,?,?,?,?,?,?,?,?,?)').run(wf.id, type, 'RUNNING', JSON.stringify(input), '{}', '[]',
      null, alertId, now(), now());
    return wf;
  }

  // Run one step: persisted, retried with exponential backoff when the error allows it.
  async function step(wf, name, service, protocol, fn, { attempts = 3, detail } = {}) {
    const seq = ++wf.seq;
    db.prepare('INSERT INTO steps VALUES (?,?,?,?,?,?,?,?,?,?)').run(wf.id, seq, name, service, protocol, 'RUNNING', 0, now(), null, null);
    const set = (status, n, d) => db.prepare('UPDATE steps SET status = ?, attempts = ?, endedAt = ?, detail = ? WHERE workflowId = ? AND seq = ?')
      .run(status, n, status === 'RUNNING' ? null : now(), d ?? null, wf.id, seq);
    for (let n = 1; ; n += 1) {
      set('RUNNING', n);
      try {
        const out = await fn();
        set('DONE', n, detail ? detail(out) : null);
        return out;
      } catch (e) {
        if (!e.retryable || n >= attempts) { set('FAILED', n, e.message); throw e; }
        await sleep(300 * 2 ** (n - 1));
      }
    }
  }
  const onUndo = (wf, name, service, protocol, fn) => wf.undo.push({ name, service, protocol, fn });
  async function compensate(wf) {
    for (const u of wf.undo.reverse()) {
      const seq = ++wf.seq;
      db.prepare('INSERT INTO steps VALUES (?,?,?,?,?,?,?,?,?,?)').run(wf.id, seq, `Undo: ${u.name}`, u.service, u.protocol, 'RUNNING', 1, now(), null, null);
      try {
        await u.fn();
        db.prepare("UPDATE steps SET status = 'COMPENSATED', endedAt = ? WHERE workflowId = ? AND seq = ?").run(now(), wf.id, seq);
      } catch (e) {
        db.prepare("UPDATE steps SET status = 'FAILED', endedAt = ?, detail = ? WHERE workflowId = ? AND seq = ?").run(now(), e.message, wf.id, seq);
        wf.flags.push(`compensation failed: ${u.name}`);
      }
    }
  }
  const finish = (wf, status, result, error) => { Object.assign(wf, { status, result, error }); save(wf); log('workflow finished', { workflowId: wf.id, status }); };

  // ===================== WF-1: admission to the virtual ward =====================
  async function admission(wf) {
    const i = wf.input; const cid = wf.id;
    const toRule = (r) => ({ ...r });
    try {
      // 1-3: read and request only, so a refusal leaves nothing to undo.
      const { compteRendu: cr } = await step(wf, 'Get certified discharge summary', 'legacy-bridge', 'SOAP',
        () => legacy('obtenirCompteRenduSortieCertifie', { identifiantUnique: i.identifiantUnique, numeroSejour: i.numeroSejour }, cid),
        { detail: (o) => `${o.compteRendu.serviceHospitalier}; ${[].concat(o.compteRendu.diagnostics).map((d) => d.codeCIM10).join(', ')}` });
      cr.diagnostics = [].concat(cr.diagnostics);
      const canonical = [cr.numeroSejour, cr.assure.identifiantUnique, day(cr.dateSortie), cr.diagnostics.map((d) => d.codeCIM10).join(',')].join('|');
      const expected = crypto.createHmac('sha256', cfg.certSecret).update(canonical).digest('hex');
      if (cr.signature.empreinte !== expected) throw business('discharge summary signature is invalid');

      const apci = await step(wf, 'Check APCI coverage', 'legacy-bridge', 'SOAP',
        () => legacy('consulterStatutAPCI', { identifiantUnique: i.identifiantUnique, codeAffection: APCI_CODE[i.condition] }, cid),
        { detail: (o) => `${o.statut}, ${o.tauxPriseEnCharge}%, rights ${o.droitsOuverts ? 'open' : 'closed'}` });

      const periodStart = new Date(); const periodEnd = new Date(Date.now() + 30 * 864e5);
      let ap = await step(wf, 'Request prior authorization (AP1)', 'legacy-bridge', 'SOAP',
        () => legacy('demanderAccordPrealable', { identifiantUnique: i.identifiantUnique, typePriseEnCharge: 'HOSPITALISATION_A_DOMICILE',
          codeAffection: APCI_CODE[i.condition], codeCIM10: cr.diagnostics[0].codeCIM10, dateDebut: day(periodStart), dateFin: day(periodEnd),
          actes: [{ lettreCle: 'AMI', coefficient: 3, quantite: 12, nature: 'PROGRAMME' }, { lettreCle: 'V', coefficient: 1, quantite: 2, nature: 'PROGRAMME' }] }, cid),
        { attempts: 1, detail: (o) => `${o.numeroAccord}: ${o.decision}` });
      if (ap.decision === 'REFUSE') { finish(wf, 'REJECTED', { numeroAccord: ap.numeroAccord }, `coverage refused: ${ap.motif}`); return; }
      for (let n = 0; ap.decision === 'EN_ETUDE' && n < 6; n += 1) {
        await sleep(1500);
        ap = await step(wf, 'Poll authorization under review', 'legacy-bridge', 'SOAP',
          () => legacy('consulterAccordPrealable', { numeroAccord: ap.numeroAccord }, cid), { detail: (o) => o.decision });
      }
      if (ap.decision === 'EN_ETUDE') { finish(wf, 'PENDING_COVERAGE', { numeroAccord: ap.numeroAccord }, 'authorization still under review'); return; }
      if (ap.decision !== 'ACCORDE') { finish(wf, 'REJECTED', { numeroAccord: ap.numeroAccord }, `authorization ${ap.decision}`); return; }
      onUndo(wf, 'Cancel prior authorization', 'legacy-bridge', 'SOAP',
        () => legacy('annulerAccordPrealable', { numeroAccord: ap.numeroAccord, motif: 'Admission annulee (compensation)' }, cid));

      // 4-6: create the patient in each service, each paired with its undo.
      const patientId = crypto.randomUUID(); // generated here so a retried PUT is idempotent
      await step(wf, 'Create portal profile', 'homecare-portal', 'REST', () => rest('PUT', `/patients/${patientId}`, {
        identifiantUnique: i.identifiantUnique, firstName: cr.assure.prenom, lastName: cr.assure.nom, birthDate: day(cr.assure.dateNaissance),
        zone: i.zone, preferredLanguage: i.preferredLanguage || 'fr', ...(i.phone ? { phone: i.phone } : {}), ...(i.address ? { address: i.address } : {}),
      }, cid), { detail: () => patientId });
      onUndo(wf, 'Deactivate portal profile', 'homecare-portal', 'REST', () => rest('PATCH', `/patients/${patientId}`, { status: 'INACTIVE' }, cid));
      if (i.caregiver) {
        await step(wf, 'Register caregiver', 'homecare-portal', 'REST', () => rest('POST', `/patients/${patientId}/caregivers`, i.caregiver, cid), { attempts: 1 });
      }

      const { createCareEpisode: ep } = await step(wf, 'Create care episode and plan', 'virtual-ward', 'GraphQL', () => gql(Q.createEpisode, { i: {
        patientId, condition: i.condition, zone: i.zone, authorizationNumber: ap.numeroAccord, coverageRate: ap.tauxPriseEnCharge,
        dischargeDiagnoses: cr.diagnostics.map((d) => ({ code: d.codeCIM10, label: d.libelle })) } }, cid), { attempts: 1, detail: (o) => o.createCareEpisode.id });
      onUndo(wf, 'Cancel care episode', 'virtual-ward', 'GraphQL', () => gql(Q.cancelEpisode, { id: ep.id }, cid));

      await step(wf, 'Activate home monitoring', 'telemetry-hub', 'gRPC', () => hub('UpsertMonitoringProfile', {
        patientId, insuredId: i.identifiantUnique, episodeId: ep.id, condition: i.condition, zone: i.zone, samplingSeconds: ep.carePlan.samplingSeconds,
        rules: ep.carePlan.monitoringRules.map(toRule) }, cid), { detail: (o) => `${o.ruleCount} rules` });
      onUndo(wf, 'Stop home monitoring', 'telemetry-hub', 'gRPC', () => hub('DeactivateMonitoringProfile', { patientId }, cid));

      // 7 (pivot): book the installation and the first nurse visits. Idempotency keys make the step safe to retry.
      const nurse = ep.careTeam.find((m) => m.role === 'NURSE');
      const visits = await step(wf, 'Book installation and first nurse visits', 'homecare-portal', 'REST', async () => {
        const booked = [];
        try {
          const [tec] = await rest('GET', `/visit-slots?${qs({ zone: i.zone, type: 'DEVICE_INSTALLATION' })}`, undefined, cid);
          if (!tec) throw business('no installation slot available');
          booked.push(await rest('POST', '/visits', { patientId, type: 'DEVICE_INSTALLATION', slotId: tec.slotId, episodeId: ep.id,
            authorizationNumber: ap.numeroAccord }, cid, { 'Idempotency-Key': `${wf.id}-install` }));
          const from = new Date(Date.parse(tec.startAt) + 864e5); from.setUTCHours(0, 0, 0, 0);
          const slots = await rest('GET', `/visit-slots?${qs({ zone: i.zone, type: 'NURSE_VISIT', staffId: nurse.id, from: from.toISOString() })}`, undefined, cid);
          const firstPerDay = slots.filter((s, k) => k === slots.findIndex((x) => x.startAt.slice(0, 10) === s.startAt.slice(0, 10))).slice(0, 2);
          for (const [k, s] of firstPerDay.entries()) {
            booked.push(await rest('POST', '/visits', { patientId, type: 'NURSE_VISIT', slotId: s.slotId, episodeId: ep.id,
              authorizationNumber: ap.numeroAccord }, cid, { 'Idempotency-Key': `${wf.id}-nurse-${k}` }));
          }
          return booked;
        } catch (e) { // local compensation of a half-done step
          await Promise.allSettled(booked.map((v) => rest('DELETE', `/visits/${v.visitId}`, undefined, cid)));
          throw e;
        }
      }, { detail: (o) => o.map((v) => `${v.type} ${v.scheduledAt.slice(0, 16)}`).join('; ') });
      wf.pivot = true;

      // 8-9: forward only (retried, never compensated).
      const age = Math.floor((Date.now() - Date.parse(day(cr.assure.dateNaissance))) / (365.25 * 864e5));
      await step(wf, 'Publish patient to the ward board', 'virtual-ward', 'GraphQL', () => gql(Q.publish, { id: ep.id, p: patientId, s: {
        displayName: `${cr.assure.prenom} ${cr.assure.nom}`, age, zone: i.zone, coverageStatus: `${ap.decision} ${ap.tauxPriseEnCharge}% (${ap.numeroAccord})`,
        nextVisitAt: visits[0].scheduledAt } }, cid), { attempts: 5 });
      try {
        await step(wf, 'Send welcome message', 'homecare-portal', 'REST', () => rest('POST', `/patients/${patientId}/notifications`, {
          audience: 'PATIENT', kind: 'WELCOME', text: `Welcome to HomeWard. Your device kit will be installed on ${visits[0].scheduledAt.slice(0, 16).replace('T', ' ')} UTC.` }, cid), { attempts: 1 });
      } catch (e) { wf.flags.push('welcome message not sent'); }

      finish(wf, wf.flags.length ? 'COMPLETED_WITH_FLAGS' : 'COMPLETED', {
        patientId, episodeId: ep.id, numeroAccord: ap.numeroAccord, coverageRate: ap.tauxPriseEnCharge, apciStatus: apci.statut,
        visits: visits.map((v) => ({ visitId: v.visitId, type: v.type, scheduledAt: v.scheduledAt })),
        simulatorCommand: `docker compose run --rm simulator --patient ${patientId} --kit ${i.condition}`,
      });
    } catch (e) {
      log('admission failed', { workflowId: wf.id, error: e.message });
      if (!wf.pivot) await compensate(wf);
      finish(wf, e.business && !wf.undo.length ? 'REJECTED' : 'FAILED', {}, e.message);
    }
  }

  // ===================== WF-2: deterioration escalation =====================
  async function escalation(wf) {
    const a = wf.input; const cid = wf.id; const flags = wf.flags; const actions = [];
    try {
      // Correlate: an alert joins an open case of the same rule, or of the same or higher severity,
      // so one deterioration does not book several urgent visits. A more severe alert escalates.
      const RANK = { WATCH: 1, URGENT: 2, CRITICAL: 3 };
      await step(wf, 'Receive alert', 'telemetry-hub', 'gRPC', async () => a,
        { attempts: 1, detail: () => `${a.severity} ${a.ruleId}: ${a.observedValue} (SubscribeAlerts stream)` });
      const { escalations: open } = await step(wf, 'Look for an open case to join', 'virtual-ward', 'GraphQL',
        () => gql(Q.openCases, { p: a.patientId }, cid), { detail: (o) => `${o.escalations.length} open` });
      const match = open.find((c) => c.ruleId === a.ruleId) || open.find((c) => RANK[c.severity] >= RANK[a.severity]);
      if (match) {
        await step(wf, 'Attach alert to the open case', 'virtual-ward', 'GraphQL', () => gql(Q.attach, { id: match.id, a: a.alertId }, cid), { detail: () => match.id });
        await step(wf, 'Acknowledge alert', 'telemetry-hub', 'gRPC', () => hub('AcknowledgeAlert', { alertId: a.alertId, caseId: match.id, actor: 'care-orchestrator' }, cid));
        finish(wf, 'COMPLETED', { caseId: match.id, attachedToExistingCase: true });
        return;
      }

      let ep = null;
      try {
        ({ episodeByPatient: ep } = await step(wf, 'Load care protocol', 'virtual-ward', 'GraphQL', () => gql(Q.episodeByPatient, { p: a.patientId }, cid),
          { detail: (o) => (o.episodeByPatient ? `episode ${o.episodeByPatient.status}` : 'no episode') }));
      } catch (e) { flags.push('ward board unavailable: default protocol used'); }
      if (ep === null && !flags.length) throw business(`no episode for patient ${a.patientId}`);
      const protocol = (ep && ep.carePlan.escalationProtocol.find((s) => s.severity === a.severity)) || DEFAULT_PROTOCOL[a.severity];
      const patient = await step(wf, 'Read patient profile', 'homecare-portal', 'REST', () => rest('GET', `/patients/${a.patientId}`, undefined, cid));
      const physician = ((ep && ep.careTeam) || []).find((m) => m.role === 'COORDINATING_PHYSICIAN') || { id: 'PHY-01' };
      const zone = (ep && ep.zone) || patient.zone;
      const authorization = ep && ep.authorizationNumber;

      // The protocol is data: each action name maps to one protocol call.
      const ACTIONS = {
        async REQUEST_CHECKIN() {
          const n = await step(wf, 'Ask the patient for a check-in', 'homecare-portal', 'REST', () => rest('POST', `/patients/${a.patientId}/notifications`,
            { audience: 'PATIENT', kind: 'CHECKIN_REQUEST', text: `Please complete a symptom check-in (${a.message}).` }, cid), { attempts: 1 });
          return { status: 'DONE', reference: n.notificationId };
        },
        async CHECK_COVERAGE() {
          try {
            const ap = await step(wf, 'Check prior authorization', 'legacy-bridge', 'SOAP', () => legacy('consulterAccordPrealable', { numeroAccord: authorization }, cid),
              { detail: (o) => o.decision });
            if (ap.decision !== 'ACCORDE') { flags.push(`coverage to regularize: authorization ${ap.decision}`); return { status: 'FLAGGED', reference: authorization }; }
            const av = await step(wf, 'Request amendment for an urgent nursing act', 'legacy-bridge', 'SOAP', () => legacy('demanderAvenantAccord', {
              numeroAccord: authorization, actes: [{ lettreCle: 'AMI', coefficient: 3, quantite: 1, nature: 'URGENT' }], motif: `${a.ruleId}: ${a.message}` }, cid),
            { attempts: 1, detail: (o) => `${o.numeroAvenant}: ${o.decision}` });
            if (av.decision !== 'ACCORDE') flags.push('coverage to regularize: amendment refused');
            return { status: av.decision === 'ACCORDE' ? 'DONE' : 'FLAGGED', reference: av.numeroAvenant };
          } catch (e) { // patient safety first: care goes ahead, coverage is regularized later
            flags.push('coverage to regularize: legacy system unavailable');
            return { status: 'FLAGGED', detail: e.message };
          }
        },
        async BOOK_URGENT_VISIT() {
          const v = await step(wf, 'Book urgent nurse visit', 'homecare-portal', 'REST', async () => {
            const [slot] = await rest('GET', `/visit-slots?${qs({ zone, type: 'NURSE_VISIT' })}`, undefined, cid);
            if (!slot) throw business('no nurse slot available');
            if (Date.parse(slot.startAt) > Date.now() + protocol.maxResponseMinutes * 60000) flags.push('first nurse slot is later than the protocol delay');
            return rest('POST', '/visits', { patientId: a.patientId, type: 'NURSE_VISIT', slotId: slot.slotId, priority: 'URGENT',
              episodeId: ep ? ep.id : undefined, authorizationNumber: authorization || undefined, notes: a.message }, cid, { 'Idempotency-Key': `${a.alertId}-visit` });
          }, { detail: (o) => `${o.visitId} ${o.staffId} ${o.scheduledAt.slice(0, 16)}` });
          return { status: 'DONE', reference: v.visitId, detail: v.scheduledAt };
        },
        async REQUEST_READMISSION() {
          const r = await step(wf, 'Request a hospital bed', 'legacy-bridge', 'SOAP', () => legacy('demanderReadmission', {
            identifiantUnique: patient.identifiantUnique, serviceHospitalier: (ep && ep.carePlan.referralDepartment) || 'Urgences',
            motif: a.message, niveauUrgence: 'CRITIQUE' }, cid), { attempts: 1, detail: (o) => `${o.numeroReservation} ${o.serviceHospitalier}` });
          return { status: 'DONE', reference: r.numeroReservation, detail: r.heurePrevue };
        },
        async TELECONSULTATION_NOW() {
          const v = await step(wf, 'Start teleconsultation now', 'homecare-portal', 'REST', () => rest('POST', '/visits', { patientId: a.patientId,
            type: 'TELECONSULTATION', staffId: physician.id, priority: 'URGENT', episodeId: ep ? ep.id : undefined, notes: a.message }, cid,
          { 'Idempotency-Key': `${a.alertId}-tele` }), { detail: (o) => o.visitId });
          return { status: 'DONE', reference: v.visitId };
        },
        async NOTIFY_CAREGIVER() {
          const n = await step(wf, 'Notify caregiver', 'homecare-portal', 'REST', () => rest('POST', `/patients/${a.patientId}/notifications`,
            { audience: 'CAREGIVER', kind: 'ALERT', text: `${a.severity}: ${a.message}. The care team is acting.` }, cid), { attempts: 1 });
          return { status: 'DONE', reference: n.notificationId };
        },
      };
      for (const name of protocol.actions) {
        try { actions.push({ type: name, ...(await ACTIONS[name]()) }); } catch (e) {
          actions.push({ type: name, status: 'FAILED', detail: e.message });
          flags.push(`${name} failed: manual follow-up required`);
        }
      }

      if (!ep) throw new ServiceError('virtual-ward', 'case not opened: ward board unavailable (alert will be replayed)');
      const { createEscalationCase: kase } = await step(wf, 'Open escalation case', 'virtual-ward', 'GraphQL', () => gql(Q.createCase, { i: {
        episodeId: ep.id, alertId: a.alertId, ruleId: a.ruleId, metric: a.metric, severity: a.severity, observedValue: a.observedValue,
        message: a.message, alertRaisedAt: new Date(a.raisedAtMs).toISOString(), actions, flags } }, cid), { detail: (o) => o.createEscalationCase.id });
      await step(wf, 'Acknowledge alert', 'telemetry-hub', 'gRPC', () => hub('AcknowledgeAlert', { alertId: a.alertId, caseId: kase.id, actor: 'care-orchestrator' }, cid));
      if (a.severity !== 'WATCH') {
        await step(wf, 'Intensify monitoring', 'telemetry-hub', 'gRPC', () => hub('UpsertMonitoringProfile', { patientId: a.patientId, episodeId: ep.id,
          condition: ep.condition, zone, samplingSeconds: Math.max(1, Math.floor(ep.carePlan.samplingSeconds / 2)), rules: ep.carePlan.monitoringRules }, cid),
        { detail: (o) => o.message });
      }
      finish(wf, flags.length ? 'COMPLETED_WITH_FLAGS' : 'COMPLETED', { caseId: kase.id, actions });
    } catch (e) {
      log('escalation failed', { workflowId: wf.id, error: e.message });
      finish(wf, 'FAILED', { actions }, e.message); // the alert stays NEW in the hub and is replayed later
    }
  }

  // Alerts for one patient are handled one at a time; an alert already handled is skipped.
  const queues = new Map();
  function onAlert(alert) {
    const done = db.prepare("SELECT workflowId FROM workflows WHERE alertId = ? AND status != 'FAILED'").get(alert.alertId);
    if (done) return;
    const prev = queues.get(alert.patientId) || Promise.resolve();
    const next = prev.then(() => {
      if (db.prepare("SELECT 1 FROM workflows WHERE alertId = ? AND status != 'FAILED'").get(alert.alertId)) return null;
      return escalation(start('ESCALATION', alert, alert.alertId));
    }).catch((e) => log('queue error', { error: e.message }));
    queues.set(alert.patientId, next);
  }

  return { start, admission, onAlert };
}

module.exports = { createEngine };
