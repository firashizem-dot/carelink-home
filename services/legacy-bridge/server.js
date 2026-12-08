// S1 - Legacy Coverage & Records Bridge (SOAP 1.1, contract-first).
// The WSDL in /contracts is the source of truth: node-soap reads it at runtime,
// so there is no generated code to keep in sync with the contract.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const soap = require('soap');

const PORT = Number(process.env.PORT || 8081);
const WSDL_PATH = process.env.WSDL_PATH || path.join(__dirname, '../../contracts/wsdl/legacy-bridge.wsdl');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'legacy.db');
const CERT_SECRET = process.env.CERT_SECRET || 'demo-his-signing-secret';
const REVIEW_SECONDS = Number(process.env.LEGACY_REVIEW_SECONDS || 4);
// WS-Security accounts: the orchestrator may write, the admin desk may only read.
const ACCOUNTS = {
  [process.env.SOAP_USER || 'orchestrator']: { password: process.env.SOAP_PASSWORD || 'orchestrator-demo', canWrite: true },
  [process.env.SOAP_DESK_USER || 'guichet']: { password: process.env.SOAP_DESK_PASSWORD || 'guichet-demo', canWrite: false },
};

const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'legacy-bridge', msg, ...extra }));

// ---------- database (owned by this service only) ----------
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS assures (identifiant_unique TEXT PRIMARY KEY, nom TEXT, prenom TEXT, date_naissance TEXT,
  qualite TEXT, filiere TEXT, droits_ouverts INTEGER);
CREATE TABLE IF NOT EXISTS apci (identifiant_unique TEXT, code_affection TEXT, statut TEXT, date_debut TEXT, date_fin TEXT,
  PRIMARY KEY (identifiant_unique, code_affection));
CREATE TABLE IF NOT EXISTS sejours (numero_sejour TEXT PRIMARY KEY, identifiant_unique TEXT, service TEXT, date_entree TEXT,
  date_sortie TEXT, diagnostics TEXT, traitement TEXT, recommandations TEXT);
CREATE TABLE IF NOT EXISTS accords (numero_accord TEXT PRIMARY KEY, identifiant_unique TEXT, type TEXT, code_affection TEXT,
  code_cim10 TEXT, decision TEXT, taux INTEGER, date_debut TEXT, date_fin TEXT, motif TEXT, decide_at INTEGER, created_at TEXT);
CREATE TABLE IF NOT EXISTS accord_actes (numero_accord TEXT, lettre_cle TEXT, coefficient REAL, nature TEXT,
  quantite_accordee INTEGER, quantite_utilisee INTEGER DEFAULT 0, PRIMARY KEY (numero_accord, lettre_cle, nature));
CREATE TABLE IF NOT EXISTS avenants (numero_avenant TEXT PRIMARY KEY, numero_accord TEXT, date TEXT, decision TEXT,
  motif TEXT, actes TEXT);
CREATE TABLE IF NOT EXISTS readmissions (numero_reservation TEXT PRIMARY KEY, identifiant_unique TEXT, service TEXT,
  motif TEXT, niveau TEXT, heure_prevue TEXT, statut TEXT, created_at TEXT);
`);

function seed() {
  if (db.prepare('SELECT COUNT(*) AS n FROM assures').get().n > 0) return;
  const today = new Date().toISOString().slice(0, 10);
  const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  // Synthetic people only.
  const people = [
    ['1000000001', 'Ben Salah', 'Mohamed', '1956-03-12', 'ASSURE', 'PUBLIQUE', 1],
    ['1000000002', 'Trabelsi', 'Amira', '1962-07-04', 'ASSURE', 'PRIVEE', 1],
    ['1000000003', 'Gharbi', 'Hedi', '1949-11-20', 'ASSURE', 'REMBOURSEMENT', 1],
    ['1000000004', 'Mejri', 'Sana', '1971-01-30', 'AYANT_DROIT', 'PRIVEE', 0],
  ];
  const insP = db.prepare('INSERT INTO assures VALUES (?,?,?,?,?,?,?)');
  people.forEach((p) => insP.run(...p));
  const insA = db.prepare('INSERT INTO apci VALUES (?,?,?,?,?)');
  insA.run('1000000001', 'APCI-CARDIOPATHIE', 'RECONNUE', daysAgo(400), '2028-12-31');
  insA.run('1000000002', 'APCI-DIABETE', 'RECONNUE', daysAgo(900), '2028-06-30');
  insA.run('1000000003', 'APCI-INSUF-RESP', 'EN_INSTANCE', daysAgo(20), null);
  const insS = db.prepare('INSERT INTO sejours VALUES (?,?,?,?,?,?,?,?)');
  insS.run('HIS-2026-000101', '1000000001', 'Cardiologie', daysAgo(6), today,
    JSON.stringify([['I50.0', 'Insuffisance cardiaque congestive'], ['I10', 'Hypertension essentielle']]),
    JSON.stringify(['Furosemide 40 mg/j', 'Bisoprolol 2,5 mg/j']), 'Pesee quotidienne; regime pauvre en sel');
  insS.run('HIS-2026-000102', '1000000002', 'Endocrinologie', daysAgo(4), today,
    JSON.stringify([['E11.6', 'Diabete de type 2 avec complications']]),
    JSON.stringify(['Insuline glargine 20 UI/j']), 'Glycemies capillaires 4 fois par jour');
  insS.run('HIS-2026-000103', '1000000003', 'Pneumologie', daysAgo(8), today,
    JSON.stringify([['J44.1', 'BPCO avec exacerbation aigue'], ['J96.1', 'Insuffisance respiratoire chronique']]),
    JSON.stringify(['Oxygenotherapie 2 L/min', 'Bronchodilatateur inhale']), 'Saturation 2 fois par jour');
  insS.run('HIS-2026-000104', '1000000004', 'Cardiologie', daysAgo(3), today,
    JSON.stringify([['I50.9', 'Insuffisance cardiaque, sans precision']]), JSON.stringify(['Furosemide 20 mg/j']), 'Controle a J7');
  log('seeded synthetic legacy data');
}
seed();

// ---------- helpers ----------
const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
// node-soap parses xsd:date into Date objects; store plain YYYY-MM-DD strings.
const day = (x) => (x instanceof Date ? x.toISOString().slice(0, 10) : String(x).slice(0, 10));
const fault = (code, message, statusCode = 500) => ({
  Fault: { faultcode: code === 'NonAutorise' || code === 'DemandeInvalide' ? 'soap:Client' : 'soap:Server',
    faultstring: message, detail: { LegacyFault: { code, message } }, statusCode },
});
const nextNumber = (prefix, table) => {
  const year = new Date().getFullYear();
  const n = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n + 1;
  return `${prefix}-${year}-${String(n).padStart(6, '0')}`;
};
const getAssure = (id) => {
  const a = db.prepare('SELECT * FROM assures WHERE identifiant_unique = ?').get(id);
  if (!a) throw fault('AssureInconnu', `Assure ${id} inconnu`);
  return a;
};
const getAccord = (num) => {
  const a = db.prepare('SELECT * FROM accords WHERE numero_accord = ?').get(num);
  if (!a) throw fault('AccordInexistant', `Accord ${num} inexistant`);
  // A pending review is decided after REVIEW_SECONDS (simulates the CNAM medical officer).
  if (a.decision === 'EN_ETUDE' && Date.now() >= a.decide_at) {
    db.prepare("UPDATE accords SET decision = 'ACCORDE', motif = ? WHERE numero_accord = ?")
      .run('Accorde apres etude, ticket moderateur applicable', num);
    return getAccord(num);
  }
  return a;
};
const apciStatus = (id, code) => {
  const r = db.prepare('SELECT * FROM apci WHERE identifiant_unique = ? AND code_affection = ?').get(id, code);
  if (!r) return { statut: 'NON_RECONNUE' };
  if (r.date_fin && r.date_fin < new Date().toISOString().slice(0, 10)) return { ...r, statut: 'EXPIREE' };
  return r;
};
// Certification = HMAC-SHA256 over a canonical string, shared secret with the consumers.
const certify = (cr) => crypto.createHmac('sha256', CERT_SECRET)
  .update([cr.numeroSejour, cr.assure.identifiantUnique, cr.dateSortie, cr.diagnostics.map((d) => d.codeCIM10).join(',')].join('|'))
  .digest('hex');

function guard(headers, req, needsWrite) {
  const user = req.wsUser;
  log('call', { user, correlationId: headers && headers.CorrelationId });
  if (!user) throw fault('NonAutorise', 'WS-Security UsernameToken manquant ou invalide', 401);
  if (needsWrite && !ACCOUNTS[user].canWrite) throw fault('NonAutorise', `Compte ${user} en lecture seule`, 403);
}

// ---------- operations (names and shapes come from the WSDL) ----------
const ops = {
  consulterStatutAPCI(args, cb, headers, req) {
    guard(headers, req, false);
    const a = getAssure(args.identifiantUnique);
    const s = apciStatus(a.identifiant_unique, args.codeAffection);
    return {
      identifiantUnique: a.identifiant_unique, codeAffection: args.codeAffection, statut: s.statut,
      droitsOuverts: Boolean(a.droits_ouverts), filiere: a.filiere, tauxPriseEnCharge: s.statut === 'RECONNUE' ? 100 : 70,
      ...(s.date_debut ? { dateDebut: s.date_debut } : {}), ...(s.date_fin ? { dateFin: s.date_fin } : {}),
    };
  },

  demanderAccordPrealable(args, cb, headers, req) {
    guard(headers, req, true);
    const a = getAssure(args.identifiantUnique);
    const actes = list(args.actes);
    const debut = day(args.dateDebut); const fin = day(args.dateFin);
    if (!actes.length || fin <= debut) throw fault('DemandeInvalide', 'Actes ou periode invalides', 400);
    const apci = apciStatus(a.identifiant_unique, args.codeAffection);
    let decision; let taux; let motif; let decideAt = null;
    if (!a.droits_ouverts) { decision = 'REFUSE'; taux = 0; motif = 'Droits non ouverts a la date de la demande'; }
    else if (apci.statut === 'RECONNUE') { decision = 'ACCORDE'; taux = 100; motif = 'Affection APCI reconnue'; }
    else { decision = 'EN_ETUDE'; taux = 70; motif = 'Dossier transmis au medecin conseil'; decideAt = Date.now() + REVIEW_SECONDS * 1000; }
    const num = nextNumber('AP1', 'accords');
    db.prepare('INSERT INTO accords VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(num, a.identifiant_unique, args.typePriseEnCharge,
      args.codeAffection, args.codeCIM10, decision, taux, debut, fin, motif, decideAt, new Date().toISOString());
    const ins = db.prepare('INSERT INTO accord_actes (numero_accord, lettre_cle, coefficient, nature, quantite_accordee) VALUES (?,?,?,?,?)');
    actes.forEach((x) => ins.run(num, x.lettreCle, Number(x.coefficient), x.nature, Number(x.quantite)));
    log('accord', { num, decision });
    return { numeroAccord: num, decision, tauxPriseEnCharge: taux, dateDebut: debut, dateFin: fin, motif };
  },

  consulterAccordPrealable(args, cb, headers, req) {
    guard(headers, req, false);
    const a = getAccord(args.numeroAccord);
    const actes = db.prepare('SELECT * FROM accord_actes WHERE numero_accord = ?').all(a.numero_accord);
    const avs = db.prepare('SELECT * FROM avenants WHERE numero_accord = ? ORDER BY date').all(a.numero_accord);
    return {
      numeroAccord: a.numero_accord, identifiantUnique: a.identifiant_unique, typePriseEnCharge: a.type, decision: a.decision,
      tauxPriseEnCharge: a.taux, dateDebut: a.date_debut, dateFin: a.date_fin,
      actes: actes.map((x) => ({ lettreCle: x.lettre_cle, coefficient: x.coefficient, nature: x.nature,
        quantiteAccordee: x.quantite_accordee, quantiteUtilisee: x.quantite_utilisee })),
      avenants: avs.map((v) => ({ numeroAvenant: v.numero_avenant, dateAvenant: v.date, decision: v.decision, motif: v.motif,
        actes: JSON.parse(v.actes) })),
      motif: a.motif,
    };
  },

  demanderAvenantAccord(args, cb, headers, req) {
    guard(headers, req, true);
    const a = getAccord(args.numeroAccord);
    const actes = list(args.actes).map((x) => ({ lettreCle: x.lettreCle, coefficient: Number(x.coefficient),
      quantite: Number(x.quantite), nature: x.nature }));
    const expired = a.date_fin < new Date().toISOString().slice(0, 10);
    const ok = a.decision === 'ACCORDE' && !expired;
    const num = `AV-${a.numero_accord}-${db.prepare('SELECT COUNT(*) AS n FROM avenants WHERE numero_accord = ?').get(a.numero_accord).n + 1}`;
    const motif = ok ? `Avenant accorde: ${args.motif}` : `Avenant refuse: accord ${a.decision}${expired ? ' expire' : ''}`;
    db.prepare('INSERT INTO avenants VALUES (?,?,?,?,?,?)').run(num, a.numero_accord, new Date().toISOString(),
      ok ? 'ACCORDE' : 'REFUSE', motif, JSON.stringify(actes));
    if (ok) {
      const up = db.prepare(`INSERT INTO accord_actes (numero_accord, lettre_cle, coefficient, nature, quantite_accordee) VALUES (?,?,?,?,?)
        ON CONFLICT (numero_accord, lettre_cle, nature) DO UPDATE SET quantite_accordee = quantite_accordee + excluded.quantite_accordee`);
      actes.forEach((x) => up.run(a.numero_accord, x.lettreCle, x.coefficient, x.nature, x.quantite));
    }
    return { numeroAccord: a.numero_accord, numeroAvenant: num, decision: ok ? 'ACCORDE' : 'REFUSE', motif };
  },

  annulerAccordPrealable(args, cb, headers, req) {
    guard(headers, req, true);
    const a = getAccord(args.numeroAccord);
    if (a.decision !== 'ANNULE') {
      db.prepare("UPDATE accords SET decision = 'ANNULE', motif = ? WHERE numero_accord = ?").run(args.motif, a.numero_accord);
    }
    return { numeroAccord: a.numero_accord, decision: 'ANNULE', dateAnnulation: new Date().toISOString() };
  },

  obtenirCompteRenduSortieCertifie(args, cb, headers, req) {
    guard(headers, req, false);
    const a = getAssure(args.identifiantUnique);
    const s = db.prepare('SELECT * FROM sejours WHERE numero_sejour = ? AND identifiant_unique = ?').get(args.numeroSejour, a.identifiant_unique);
    if (!s) throw fault('DocumentIndisponible', `Aucun compte rendu pour le sejour ${args.numeroSejour}`);
    const cr = {
      numeroSejour: s.numero_sejour, serviceHospitalier: s.service, dateEntree: s.date_entree, dateSortie: s.date_sortie,
      assure: { identifiantUnique: a.identifiant_unique, nom: a.nom, prenom: a.prenom, dateNaissance: a.date_naissance,
        qualite: a.qualite, filiere: a.filiere },
      diagnostics: JSON.parse(s.diagnostics).map(([codeCIM10, libelle]) => ({ codeCIM10, libelle })),
      traitementSortie: JSON.parse(s.traitement), recommandations: s.recommandations,
    };
    cr.signature = { emetteur: 'SIH-CHU-HOMEWARD-DEMO', horodatage: new Date().toISOString(), algorithme: 'HMAC-SHA256', empreinte: certify(cr) };
    return { compteRendu: cr };
  },

  demanderReadmission(args, cb, headers, req) {
    guard(headers, req, true);
    const a = getAssure(args.identifiantUnique);
    const delayMin = args.niveauUrgence === 'CRITIQUE' ? 30 : 120;
    const num = nextNumber('LIT', 'readmissions');
    const heure = new Date(Date.now() + delayMin * 60000).toISOString();
    db.prepare('INSERT INTO readmissions VALUES (?,?,?,?,?,?,?,?)').run(num, a.identifiant_unique, args.serviceHospitalier,
      args.motif, args.niveauUrgence, heure, 'RESERVE', new Date().toISOString());
    return { numeroReservation: num, serviceHospitalier: args.serviceHospitalier, heurePrevue: heure, statut: 'RESERVE' };
  },
};

// ---------- HTTP + SOAP wiring ----------
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.setHeader('content-type', 'application/json'); return res.end('{"status":"UP"}'); }
  if (!req.url.startsWith('/soap/legacy')) { res.statusCode = 404; res.end(); }
});
const wsdl = fs.readFileSync(WSDL_PATH, 'utf8');
const soapServer = soap.listen(server, '/soap/legacy', { LegacyBridgeService: { LegacyBridgePort: ops } }, wsdl);
// WS-Security: identify the caller; each operation then enforces read/write rights (typed LegacyFault).
soapServer.authenticate = (security, done, req) => {
  const token = security && security.UsernameToken;
  const user = token && token.Username;
  const pw = token && (typeof token.Password === 'object' ? token.Password.$value : token.Password);
  req.wsUser = user && ACCOUNTS[user] && ACCOUNTS[user].password === pw ? user : null;
  return true;
};
server.listen(PORT, () => log(`SOAP endpoint on :${PORT}/soap/legacy (WSDL at ?wsdl)`));
