// The two business processes of the project (CDC Part A).
//   WF-1 admission : SOAP (coverage) -> REST (patient, visits) -> GraphQL (episode) -> gRPC (monitoring)
//   WF-2 escalation: gRPC (alert) -> SOAP (coverage) -> REST (urgent visit) -> GraphQL (case for the doctor)
// Every step is saved in the database so the web client can show the progress.
const crypto = require('node:crypto');

// CNAM chronic-condition code for each condition
const APCI_CODE = { HEART_FAILURE: 'APCI-CARDIOPATHIE', COPD: 'APCI-INSUF-RESP', DIABETES: 'APCI-DIABETE' };

const toDay = (value) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createEngine(db, clients, cfg, log) {
  const { callSoap, callRest, callGraphql, callGrpc } = clients;
  const now = () => new Date().toISOString();

  // ---------- saving workflows and steps ----------
  function start(type, input, alertId = null) {
    const prefix = type === 'ADMISSION' ? 'WF1' : 'WF2';
    const wf = { id: prefix + '-' + crypto.randomUUID().slice(0, 8), type, input, stepCount: 0, flags: [] };
    db.prepare('INSERT INTO workflows VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(wf.id, type, 'RUNNING', JSON.stringify(input), '{}', '[]', null, alertId, now(), now());
    return wf;
  }

  function finish(wf, status, result, error = null) {
    db.prepare('UPDATE workflows SET status = ?, result = ?, flags = ?, error = ?, updatedAt = ? WHERE workflowId = ?')
      .run(status, JSON.stringify(result), JSON.stringify(wf.flags), error, now(), wf.id);
    log('workflow finished', { workflowId: wf.id, status });
  }

  // Runs one call to a service and records it as a step (name, service, protocol, status, detail).
  async function step(wf, name, service, protocol, action, describe) {
    wf.stepCount += 1;
    const seq = wf.stepCount;
    db.prepare('INSERT INTO steps VALUES (?,?,?,?,?,?,?,?,?,?)').run(wf.id, seq, name, service, protocol, 'RUNNING', 1, now(), null, null);
    try {
      const result = await action();
      const detail = describe ? describe(result) : null;
      db.prepare("UPDATE steps SET status = 'DONE', endedAt = ?, detail = ? WHERE workflowId = ? AND seq = ?").run(now(), detail, wf.id, seq);
      return result;
    } catch (error) {
      db.prepare("UPDATE steps SET status = 'FAILED', endedAt = ?, detail = ? WHERE workflowId = ? AND seq = ?").run(now(), error.message, wf.id, seq);
      throw error;
    }
  }

  // ===================== WF-1: admit a patient leaving the hospital =====================
  async function admission(wf) {
    const input = wf.input;
    try {
      // 1. SOAP: certified discharge summary from the hospital system
      const summary = await step(wf, 'Compte rendu de sortie certifié', 'legacy-bridge', 'SOAP',
        () => callSoap('obtenirCompteRenduSortieCertifie', { identifiantUnique: input.identifiantUnique, numeroSejour: input.numeroSejour }),
        (r) => r.compteRendu.serviceHospitalier);
      const report = summary.compteRendu;
      report.diagnostics = [].concat(report.diagnostics);

      // "Certified" data: check the signature computed by the hospital system
      const signedText = [report.numeroSejour, report.assure.identifiantUnique, toDay(report.dateSortie),
        report.diagnostics.map((d) => d.codeCIM10).join(',')].join('|');
      const expected = crypto.createHmac('sha256', cfg.certSecret).update(signedText).digest('hex');
      if (report.signature.empreinte !== expected) throw new Error('discharge summary signature is invalid');

      // 2. SOAP: is the chronic condition recognised by CNAM?
      const apci = await step(wf, 'Vérification APCI (CNAM)', 'legacy-bridge', 'SOAP',
        () => callSoap('consulterStatutAPCI', { identifiantUnique: input.identifiantUnique, codeAffection: APCI_CODE[input.condition] }),
        (r) => r.statut + ', ' + r.tauxPriseEnCharge + '%');

      // 3. SOAP: ask CNAM for a prior authorization (30 days of home care)
      let authorization = await step(wf, 'Demande d’accord préalable', 'legacy-bridge', 'SOAP',
        () => callSoap('demanderAccordPrealable', {
          identifiantUnique: input.identifiantUnique,
          typePriseEnCharge: 'HOSPITALISATION_A_DOMICILE',
          codeAffection: APCI_CODE[input.condition],
          codeCIM10: report.diagnostics[0].codeCIM10,
          dateDebut: toDay(new Date()),
          dateFin: toDay(new Date(Date.now() + 30 * 86400000)),
          actes: [
            { lettreCle: 'AMI', coefficient: 3, quantite: 12, nature: 'PROGRAMME' },
            { lettreCle: 'V', coefficient: 1, quantite: 2, nature: 'PROGRAMME' },
          ],
        }),
        (r) => r.numeroAccord + ': ' + r.decision);

      if (authorization.decision === 'REFUSE') {
        return finish(wf, 'REJECTED', { numeroAccord: authorization.numeroAccord }, 'coverage refused: ' + authorization.motif);
      }
      // Under review: ask again every 1.5 s (at most 6 times)
      for (let i = 0; i < 6 && authorization.decision === 'EN_ETUDE'; i++) {
        await sleep(1500);
        authorization = await step(wf, 'Suivi de l’accord en étude', 'legacy-bridge', 'SOAP',
          () => callSoap('consulterAccordPrealable', { numeroAccord: authorization.numeroAccord }), (r) => r.decision);
      }
      if (authorization.decision === 'EN_ETUDE') {
        return finish(wf, 'PENDING_COVERAGE', { numeroAccord: authorization.numeroAccord }, 'authorization still under review');
      }
      if (authorization.decision !== 'ACCORDE') {
        return finish(wf, 'REJECTED', { numeroAccord: authorization.numeroAccord }, 'authorization ' + authorization.decision);
      }

      // 4. REST: create the patient in the portal
      const patientId = crypto.randomUUID();
      await step(wf, 'Création du dossier patient', 'homecare-portal', 'REST', () => callRest('PUT', '/patients/' + patientId, {
        identifiantUnique: input.identifiantUnique,
        firstName: report.assure.prenom,
        lastName: report.assure.nom,
        birthDate: toDay(report.assure.dateNaissance),
        zone: input.zone,
        preferredLanguage: 'fr',
        ...(input.phone ? { phone: input.phone } : {}),
      }), () => patientId);

      if (input.caregiver) {
        await step(wf, 'Enregistrement de l’aidant', 'homecare-portal', 'REST',
          () => callRest('POST', '/patients/' + patientId + '/caregivers', input.caregiver));
      }

      // 5. GraphQL: create the care episode (the care plan comes from the condition)
      const created = await step(wf, 'Création de l’épisode de soins', 'virtual-ward', 'GraphQL', () => callGraphql(
        `mutation($i: CreateCareEpisodeInput!) { createCareEpisode(input: $i) { id
          carePlan { samplingSeconds monitoringRules { ruleId metric type threshold windowSeconds severity description } }
          careTeam { id role } } }`,
        { i: {
          patientId,
          condition: input.condition,
          zone: input.zone,
          authorizationNumber: authorization.numeroAccord,
          coverageRate: authorization.tauxPriseEnCharge,
          dischargeDiagnoses: report.diagnostics.map((d) => ({ code: d.codeCIM10, label: d.libelle })),
        } }), (r) => r.createCareEpisode.id);
      const episode = created.createCareEpisode;

      // 6. gRPC: start monitoring the patient's vital signs with the plan's rules
      await step(wf, 'Activation de la télésurveillance', 'telemetry-hub', 'gRPC', () => callGrpc('UpsertMonitoringProfile', {
        patientId,
        insuredId: input.identifiantUnique,
        episodeId: episode.id,
        condition: input.condition,
        zone: input.zone,
        samplingSeconds: episode.carePlan.samplingSeconds,
        rules: episode.carePlan.monitoringRules,
      }), (r) => r.ruleCount + ' règles de surveillance');

      // 7. REST: book the device installation and the first two nurse visits
      const nurse = episode.careTeam.find((member) => member.role === 'NURSE');
      const visits = await step(wf, 'Planification des premières visites', 'homecare-portal', 'REST', async () => {
        const booked = [];
        const installSlots = await callRest('GET', '/visit-slots?zone=' + input.zone + '&type=DEVICE_INSTALLATION');
        if (installSlots.length === 0) throw new Error('no installation slot available');
        booked.push(await callRest('POST', '/visits', {
          patientId, type: 'DEVICE_INSTALLATION', slotId: installSlots[0].slotId, episodeId: episode.id, authorizationNumber: authorization.numeroAccord,
        }));

        // Nurse visits start the day after the installation, one per day
        const nextDay = new Date(Date.parse(installSlots[0].startAt) + 86400000);
        nextDay.setUTCHours(0, 0, 0, 0);
        const nurseSlots = await callRest('GET', '/visit-slots?zone=' + input.zone + '&type=NURSE_VISIT&staffId=' + nurse.id + '&from=' + encodeURIComponent(nextDay.toISOString()));
        const usedDays = [];
        for (const slot of nurseSlots) {
          const day = slot.startAt.slice(0, 10);
          if (usedDays.includes(day)) continue;
          usedDays.push(day);
          booked.push(await callRest('POST', '/visits', {
            patientId, type: 'NURSE_VISIT', slotId: slot.slotId, episodeId: episode.id, authorizationNumber: authorization.numeroAccord,
          }));
          if (usedDays.length === 2) break;
        }
        return booked;
      }, (list) => list.length + ' visites planifiées');

      // 8. GraphQL: activate the episode and publish the patient on the doctors' board
      const age = Math.floor((Date.now() - Date.parse(toDay(report.assure.dateNaissance))) / (365.25 * 86400000));
      await step(wf, 'Publication sur le tableau de bord', 'virtual-ward', 'GraphQL', () => callGraphql(
        `mutation($id: ID!, $p: ID!, $s: PatientSummaryInput!) {
          activateEpisode(id: $id) { status }
          updatePatientSummary(patientId: $p, input: $s) { updatedAt } }`,
        { id: episode.id, p: patientId, s: {
          displayName: report.assure.prenom + ' ' + report.assure.nom,
          age,
          zone: input.zone,
          coverageStatus: authorization.decision + ' ' + authorization.tauxPriseEnCharge + '% (' + authorization.numeroAccord + ')',
          nextVisitAt: visits[0].scheduledAt,
        } }));

      // 9. REST: welcome message in the patient's inbox
      await step(wf, 'Message de bienvenue', 'homecare-portal', 'REST', () => callRest('POST', '/patients/' + patientId + '/notifications', {
        audience: 'PATIENT',
        kind: 'WELCOME',
        text: 'Bienvenue sur HomeWard. Votre kit sera installé le ' + visits[0].scheduledAt.slice(0, 16).replace('T', ' ') + ' (UTC).',
      }));

      finish(wf, 'COMPLETED', {
        patientId,
        episodeId: episode.id,
        numeroAccord: authorization.numeroAccord,
        apciStatus: apci.statut,
        visits: visits.map((v) => ({ visitId: v.visitId, type: v.type, scheduledAt: v.scheduledAt })),
      });
    } catch (error) {
      log('admission failed', { workflowId: wf.id, error: error.message });
      finish(wf, 'FAILED', {}, error.message);
    }
  }

  // ===================== WF-2: react to a critical vital sign =====================
  const SEVERITY_RANK = { WATCH: 1, URGENT: 2, CRITICAL: 3 };

  async function escalation(wf) {
    const alert = wf.input;
    const actions = []; // what was done, shown on the doctor's case
    try {
      // 1. gRPC: the alert arrived on the SubscribeAlerts stream
      await step(wf, 'Réception de l’alerte', 'telemetry-hub', 'gRPC', async () => alert,
        () => alert.severity + ' ' + alert.ruleId + ': ' + alert.observedValue);

      // 2. GraphQL: is there already an open case for this patient?
      const open = await step(wf, 'Recherche d’un cas ouvert', 'virtual-ward', 'GraphQL', () => callGraphql(
        'query($p: ID!) { escalations(filter: { patientId: $p, status: OPEN }) { id severity ruleId } }', { p: alert.patientId }),
      (r) => r.escalations.length + ' cas ouvert(s)');
      const sameProblem = open.escalations.find((c) => c.ruleId === alert.ruleId || SEVERITY_RANK[c.severity] >= SEVERITY_RANK[alert.severity]);
      if (sameProblem) {
        // Same problem: add the alert to that case instead of booking a second urgent visit
        await step(wf, 'Rattachement au cas ouvert', 'virtual-ward', 'GraphQL', () => callGraphql(
          'mutation($id: ID!, $a: String!) { updateEscalationCase(id: $id, input: { extraAlertId: $a }) { id } }', { id: sameProblem.id, a: alert.alertId }));
        await step(wf, 'Accusé de réception de l’alerte', 'telemetry-hub', 'gRPC',
          () => callGrpc('AcknowledgeAlert', { alertId: alert.alertId, caseId: sameProblem.id, actor: 'care-orchestrator' }));
        return finish(wf, 'COMPLETED', { caseId: sameProblem.id, attachedToExistingCase: true });
      }

      // 3. GraphQL + REST: load the patient's episode and profile
      const found = await step(wf, 'Lecture de l’épisode de soins', 'virtual-ward', 'GraphQL', () => callGraphql(
        `query($p: ID!) { episodeByPatient(patientId: $p) { id zone authorizationNumber
          carePlan { referralDepartment } careTeam { id role } } }`, { p: alert.patientId }));
      const episode = found.episodeByPatient;
      if (!episode) throw new Error('no care episode for patient ' + alert.patientId);
      const patient = await step(wf, 'Lecture du dossier patient', 'homecare-portal', 'REST', () => callRest('GET', '/patients/' + alert.patientId));

      // 4. The actions depend on how serious the alert is
      async function doAction(type, action) {
        try {
          const reference = await action();
          actions.push({ type, status: 'DONE', reference });
        } catch (error) {
          actions.push({ type, status: 'FAILED', detail: error.message });
          wf.flags.push(type + ' failed: manual follow-up required');
        }
      }

      if (alert.severity === 'WATCH') {
        await doAction('REQUEST_CHECKIN', async () => {
          const n = await step(wf, 'Demande de bilan au patient', 'homecare-portal', 'REST', () => callRest('POST', '/patients/' + alert.patientId + '/notifications',
            { audience: 'PATIENT', kind: 'CHECKIN_REQUEST', text: 'Merci de remplir votre bilan du jour (' + alert.message + ').' }));
          return n.notificationId;
        });
      }

      if (alert.severity === 'URGENT') {
        // SOAP: check that the CNAM authorization is still valid
        await doAction('CHECK_COVERAGE', async () => {
          const auth = await step(wf, 'Vérification de l’accord CNAM', 'legacy-bridge', 'SOAP',
            () => callSoap('consulterAccordPrealable', { numeroAccord: episode.authorizationNumber }), (r) => r.decision);
          if (auth.decision !== 'ACCORDE') wf.flags.push('coverage to regularize: authorization ' + auth.decision);
          return episode.authorizationNumber;
        });
        // REST: book the first free nurse slot as an urgent visit
        await doAction('BOOK_URGENT_VISIT', async () => {
          const visit = await step(wf, 'Réservation d’une visite urgente', 'homecare-portal', 'REST', async () => {
            const slots = await callRest('GET', '/visit-slots?zone=' + episode.zone + '&type=NURSE_VISIT');
            if (slots.length === 0) throw new Error('no nurse slot available');
            return callRest('POST', '/visits', {
              patientId: alert.patientId, type: 'NURSE_VISIT', slotId: slots[0].slotId, priority: 'URGENT',
              episodeId: episode.id, authorizationNumber: episode.authorizationNumber || undefined, notes: alert.message,
            });
          }, (v) => v.staffId + ' ' + v.scheduledAt.slice(0, 16));
          return visit.visitId;
        });
      }

      if (alert.severity === 'CRITICAL') {
        // SOAP: reserve a hospital bed
        await doAction('REQUEST_READMISSION', async () => {
          const bed = await step(wf, 'Réservation d’un lit', 'legacy-bridge', 'SOAP', () => callSoap('demanderReadmission', {
            identifiantUnique: patient.identifiantUnique,
            serviceHospitalier: episode.carePlan.referralDepartment || 'Urgences',
            motif: alert.message,
            niveauUrgence: 'CRITIQUE',
          }), (r) => r.numeroReservation);
          return bed.numeroReservation;
        });
        // REST: immediate teleconsultation with the coordinating physician
        await doAction('TELECONSULTATION_NOW', async () => {
          const physician = episode.careTeam.find((m) => m.role === 'COORDINATING_PHYSICIAN') || { id: 'PHY-01' };
          const visit = await step(wf, 'Téléconsultation immédiate', 'homecare-portal', 'REST', () => callRest('POST', '/visits', {
            patientId: alert.patientId, type: 'TELECONSULTATION', staffId: physician.id, priority: 'URGENT', episodeId: episode.id, notes: alert.message,
          }));
          return visit.visitId;
        });
      }

      if (alert.severity !== 'WATCH') {
        await doAction('NOTIFY_CAREGIVER', async () => {
          const n = await step(wf, 'Information de l’aidant', 'homecare-portal', 'REST', () => callRest('POST', '/patients/' + alert.patientId + '/notifications',
            { audience: 'CAREGIVER', kind: 'ALERT', text: alert.severity + ' : ' + alert.message + '. L\'équipe soignante intervient.' }));
          return n.notificationId;
        });
      }

      // 5. GraphQL: open the case shown on the doctor's dashboard
      const opened = await step(wf, 'Ouverture du cas d’urgence', 'virtual-ward', 'GraphQL', () => callGraphql(
        'mutation($i: CreateEscalationCaseInput!) { createEscalationCase(input: $i) { id } }',
        { i: {
          episodeId: episode.id,
          alertId: alert.alertId,
          ruleId: alert.ruleId,
          metric: alert.metric,
          severity: alert.severity,
          observedValue: alert.observedValue,
          message: alert.message,
          alertRaisedAt: new Date(alert.raisedAtMs).toISOString(),
          actions,
          flags: wf.flags,
        } }), (r) => r.createEscalationCase.id);
      const caseId = opened.createEscalationCase.id;

      // 6. gRPC: tell the hub the alert is taken care of
      await step(wf, 'Accusé de réception de l’alerte', 'telemetry-hub', 'gRPC',
        () => callGrpc('AcknowledgeAlert', { alertId: alert.alertId, caseId, actor: 'care-orchestrator' }));

      finish(wf, wf.flags.length ? 'COMPLETED_WITH_FLAGS' : 'COMPLETED', { caseId, actions });
    } catch (error) {
      log('escalation failed', { workflowId: wf.id, error: error.message });
      finish(wf, 'FAILED', { actions }, error.message);
    }
  }

  // Alerts are handled one after the other, so two alerts for the same problem
  // cannot open two cases at the same time.
  let queue = Promise.resolve();
  function onAlert(alert) {
    queue = queue.then(async () => {
      const alreadyHandled = db.prepare("SELECT 1 FROM workflows WHERE alertId = ? AND status != 'FAILED'").get(alert.alertId);
      if (alreadyHandled) return;
      await escalation(start('ESCALATION', alert, alert.alertId));
    }).catch((error) => log('alert handling error', { error: error.message }));
  }

  return { start, admission, onAlert };
}

module.exports = { createEngine };
