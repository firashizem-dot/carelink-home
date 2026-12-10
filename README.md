# HomeWard — Plateforme hôpital connecté et suivi à domicile

Projet **Service Oriented Computing** (ING GINF, 3ᵉ année, 2026–2027).  
Thème CDC : *Plateforme intelligente d'Hôpital Connecté et Suivi de Santé à Domicile*.

Après une sortie d'hôpital, le patient est suivi à domicile : un kit envoie les signes vitaux, le système détecte une aggravation et enchaîne les actions (couverture CNAM, visite urgente, tableau de bord médecin).

## Conformité au cahier des charges (CDC)

| Exigence CDC | Notre réalisation | Statut |
| --- | --- | --- |
| **4 services, 4 protocoles** (SOAP, REST, GraphQL, gRPC) | `legacy-bridge` (SOAP), `homecare-portal` (REST), `virtual-ward` (GraphQL), `telemetry-hub` (gRPC) | Conforme |
| Service 1 : droits CNAM, actes, historique certifié | Opérations WSDL : `consulterStatutAPCI`, accord préalable, synthèse de sortie signée, nomenclatures CNAM/APCI/CIM-10 | Conforme *(noms d'opérations inspirés du CDC : `verifierDroitsCNAM`, etc.)* |
| Service 2 : portail patient, CRUD rendez-vous | OpenAPI `homecare-portal.yaml` : patients, créneaux, visites, ordonnances, profil | Conforme |
| Service 3 : tableau de bord flexible | SDL GraphQL : épisodes, filtres, `wardStats`, requête patient 360 | Conforme |
| Service 4 : télémétrie temps réel + alertes | `telemetry.proto` : streaming, simulateur Python (capteur IoT virtuel) | Conforme |
| **Partie A** — orchestration d'un processus métier | `care-orchestrator` : admission (WF-1) et escalade alerte (WF-2) : gRPC → SOAP → REST → GraphQL | Conforme |
| **Partie B** — microservices, **API Gateway**, client web, **Docker** par service | Envoy (`gateway/`), client `web/`, `docker-compose.yml`, un Dockerfile par service | Conforme |
| Contrats : OpenAPI, WSDL, SDL GraphQL, `.proto` | Dossier `contracts/` chargé au runtime | Conforme |

**Au-delà du CDC (utile pour la démo, pas obligatoire)** : authentification Keycloak, tests E2E (`scripts/e2e.mjs`), WS-Security sur SOAP. Ces éléments restent dans le code mais ne sont plus exposés dans l'interface comme un « tutoriel technique ».

Justification détaillée : [`docs/SOC-JUSTIFICATION.md`](docs/SOC-JUSTIFICATION.md).

---

## Démarrage rapide

Sur notre machine Windows, Docker est installé **dans WSL (Ubuntu)** : la commande `docker` n'existe pas dans PowerShell. On ouvre donc un terminal Ubuntu :

```bash
wsl -d Ubuntu
cd /mnt/c/Users/wassim/Downloads/ProjetSoc/carelink-home
docker compose up --build -d
docker compose ps        # attendre que tous les services soient "healthy" (~1 min, Keycloak est le plus lent)
```

Ouvrir **http://localhost:8080** dans le navigateur Windows et se connecter avec un compte démo (liste sur l'écran de connexion).

> Après une modification du dossier `web/`, reconstruire le client : `docker compose up --build -d web-client` (les fichiers sont copiés dans l'image).

Guide de soutenance (ordre, quoi cliquer, quoi dire) : [`docs/PRESENTATION.md`](docs/PRESENTATION.md).

### Comptes démo

| Utilisateur | Mot de passe | Rôle | Usage pour la soutenance |
| --- | --- | --- | --- |
| `admin.ward` | `admin123` | Administrateur | Admission, couverture CNAM, processus |
| `patient.bensalah` | `patient123` | Patient | Visites, signes vitaux |
| `nurse.hamdi` | `nurse123` | Infirmier(ère) | Tournée, alertes |
| `dr.ayari` | `doctor123` | Médecin | Unité virtuelle, urgences |

### Scénario de soutenance (≈ 10 min)

1. **admin.ward** → **Admission** : Mohamed Ben Salah (insuffisance cardiaque) → processus terminé avec succès.
2. **patient.bensalah** → **Mon suivi** : visites planifiées.
3. Lancer le **simulateur IoT** (voir ci-dessous).
4. **dr.ayari** → **Alertes** / **Unité virtuelle** : alerte URGENTE (~1 min avec l'accélération temps).
5. **dr.ayari** → **Urgences** : clôturer le cas.
6. Montrer les **contrats** et les tests **SoapUI / Postman** (sections suivantes).

### Simulateur IoT (gRPC)

Le CDC demande un capteur virtuel (script). Il faut l'identifiant du patient (`<patientId>`) : il est affiché à la fin de l'admission (« Patient admis — **N° dossier** … ») et en haut de l'écran **Dossier patient** (compte médecin ou infirmier).

Dans le terminal Ubuntu (WSL) :

```bash
docker compose run --rm simulator --patient <patientId> --kit HEART_FAILURE --scenario hf-decompensation
```

Scénarios : `stable`, `hf-decompensation`, `copd-desaturation`, `hypoglycemia`, `offline`.

Le temps est accéléré (`TIME_SCALE=2880` : 1 minute réelle ≈ 2 jours simulés).

---

## Architecture (résumé)

| Service | Protocole | Port interne | Rôle |
| --- | --- | --- | --- |
| S1 `legacy-bridge` | SOAP | 8081 | CNAM / SI hospitalier |
| S2 `homecare-portal` | REST | 8082 | Portail patient |
| S3 `virtual-ward` | GraphQL | 8083 | Tableau de bord soignants |
| S4 `telemetry-hub` | gRPC | 50051 | Télémétrie et alertes |
| S5 `care-orchestrator` | REST (client) | 8084 | Processus métier |
| Passerelle Envoy | HTTP + gRPC-Web | **8080** (navigateur), **9090** (kit natif) | Point d'entrée unique |

Tout passe par **http://localhost:8080** sauf le gRPC natif du simulateur (**port 9090**).

---

## Tester chaque protocole (guide pas à pas)

Objectif pédagogique : prouver au professeur que chaque service respecte son contrat, **en dehors** de l'interface web (comme dans un vrai projet : l'UI ne montre pas les commandes ni le XML brut).

### Prérequis communs

1. `docker compose up --build -d` et attendre que les services soient `healthy`.
2. Obtenir un **jeton d'accès** pour les routes protégées :
   - **Postman / curl** : `POST http://localhost:8080/auth/realms/homeward/protocol/openid-connect/token`  
     Body `x-www-form-urlencoded` : `grant_type=password`, `client_id=homeward-web`, `username=admin.ward`, `password=admin123`  
     → copier `access_token`.
   - En-tête pour les appels : `Authorization: Bearer <access_token>`.

Les routes SOAP et orchestrateur exigent le rôle **ADMIN** (compte `admin.ward`).

---

### 1. SOAP — SoapUI

**Pourquoi SoapUI ?** Le CDC impose WSDL et un service « institutionnel » ; SoapUI est l'outil standard pour tester SOAP sans écrire de client.

Il y a **deux niveaux de sécurité** : la passerelle vérifie le jeton Keycloak (en-tête HTTP), puis le service SOAP vérifie le **WS-Security UsernameToken** (en-tête SOAP), comme un vrai service institutionnel.

1. Télécharger [SoapUI](https://www.soapui.org/downloads/soapui/) (version Open Source).
2. **File → New SOAP Project** → *Initial WSDL* :  
   `http://localhost:8080/soap/legacy?wsdl` → OK.  
   SoapUI lit le contrat et liste toutes les opérations (le WSDL est public, pas besoin de jeton).
3. Ouvrir **`consulterStatutAPCI` → Request 1** et remplacer tout le XML par :

```xml
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://homeward.tn/legacy/v1">
  <soapenv:Header>
    <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
      <wsse:UsernameToken>
        <wsse:Username>guichet</wsse:Username>
        <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText">guichet-demo</wsse:Password>
      </wsse:UsernameToken>
    </wsse:Security>
  </soapenv:Header>
  <soapenv:Body>
    <tns:consulterStatutAPCI>
      <tns:identifiantUnique>1000000001</tns:identifiantUnique>
      <tns:codeAffection>APCI-CARDIOPATHIE</tns:codeAffection>
    </tns:consulterStatutAPCI>
  </soapenv:Body>
</soapenv:Envelope>
```

4. En bas de la fenêtre de requête, onglet **Headers** → **+** → nom `Authorization`, valeur `Bearer <token admin>` (jeton de `admin.ward`, voir *Prérequis*).
5. Cliquer sur **▶ (Submit)** → réponse XML : `<statut>RECONNUE</statut>`, `<droitsOuverts>true</droitsOuverts>`, `<tauxPriseEnCharge>100</tauxPriseEnCharge>`.

**Démonstrations d'erreur (SOAP Fault)** :
- mauvais mot de passe `guichet-demo` → *Fault* d'authentification ;
- `demanderAccordPrealable` avec `guichet` → *Fault* `NonAutorise` (compte guichet en **lecture seule**) ; avec `orchestrator` / `orchestrator-demo` → accepté (c'est le compte utilisé par l'orchestrateur) ;
- sans l'en-tête `Authorization` → **401** renvoyé par la passerelle, avant même le service.

**Autres opérations** : `consulterAccordPrealable`, `obtenirCompteRenduSortieCertifie` (compte rendu de sortie signé HMAC), `demanderReadmission`, `demanderAvenantAccord`, `annulerAccordPrealable`.

**Fichier contrat** : `contracts/wsdl/legacy-bridge.wsdl`.

---

### 2. REST — Postman (ou Swagger UI)

**Pourquoi Postman ?** Le portail patient est une API REST CRUD ; Postman permet de montrer verbes HTTP, codes de statut et OpenAPI.

**Option A — Swagger dans le navigateur**

1. Ouvrir http://localhost:8080/api/docs (documentation générée).
2. Contrat source : http://localhost:8080/api/v1/openapi.yaml

**Option B — Postman**

1. Importer l'OpenAPI : `contracts/openapi/homecare-portal.yaml` (ou l'URL ci-dessus).
2. Exemple **liste des créneaux** :  
   `GET http://localhost:8080/api/v1/visit-slots?zone=TUNIS-NORD&type=NURSE_VISIT`  
   + `Authorization: Bearer <token>` (n'importe quel rôle connecté).
3. Exemple **créer une visite** (patient) :  
   `POST http://localhost:8080/api/v1/visits`  
   Body JSON : `{ "patientId": "<id>", "type": "NURSE_VISIT", "slotId": "<slotId>" }`  
   avec le token **patient.bensalah** → 201 Created.
4. Montrer un **403** en appelant un autre `patientId` avec le compte patient (contrôle d'accès).

---

### 3. GraphQL — Postman ou GraphiQL

**Pourquoi ?** Le CDC exige des requêtes personnalisées pour le tableau de bord (un seul aller-retour, champs choisis).

1. `POST http://localhost:8080/graphql`
2. Headers : `Content-Type: application/json`, `Authorization: Bearer <token dr.ayari ou nurse.hamdi>`
3. Body :

```json
{
  "query": "query { wardStats { activeEpisodes openEscalations } episodes(first: 5, filter: { status: [ACTIVE, ESCALATED] }) { items { id condition status summary { displayName } } } }"
}
```

4. Expliquer : une requête récupère **statistiques + liste filtrée** ; en REST il faudrait plusieurs endpoints.

**Schéma** : `contracts/graphql/virtual-ward.graphqls`.

---

### 4. gRPC — grpcurl (+ simulateur)

**Pourquoi grpcurl ?** Montre le contrat `.proto` et le streaming ; le simulateur Python joue le rôle du capteur IoT du CDC.

Le port natif **9090** est réservé aux kits à domicile : la passerelle n'y autorise que `StreamReadings` (envoi de mesures) et `DeviceSession` (session bidirectionnelle). Les autres méthodes (`WatchVitals`, `SubscribeAlerts`, `GetLatestReadings`…) sont appelées par le navigateur en gRPC-Web via le port 8080 avec un jeton.

**a) Jouer le capteur à la main avec grpcurl (client streaming)** — pas besoin d'installer grpcurl, on utilise son image Docker. Dans le terminal Ubuntu, à la racine du projet :

```bash
PID=<patientId>
printf '{"deviceId":"demo","patientId":"%s","metric":"HEART_RATE","value":82}\n{"deviceId":"demo","patientId":"%s","metric":"HEART_RATE","value":85}\n' $PID $PID \
  | docker run --rm -i --network host -v "$(pwd)/contracts/proto":/proto fullstorydev/grpcurl \
      -plaintext -import-path /proto -proto telemetry.proto -d @ \
      localhost:9090 homeward.telemetry.v1.TelemetryHub/StreamReadings
```

Résultat attendu : `{ "accepted": 2 }`. Les deux mesures envoyées dans **un seul flux** apparaissent en direct dans **Signes vitaux** (patient) / **Dossier patient** (soignant). Point à expliquer : grpcurl lit le fichier `.proto` (pas de JSON libre comme en REST), et le message est sérialisé en **Protobuf binaire** sur HTTP/2.

**b) Le simulateur Python (scénario complet)** :

```bash
docker compose run --rm simulator --patient <patientId> --kit HEART_FAILURE --scenario hf-decompensation
```

Le simulateur ouvre une session **bidirectionnelle** `DeviceSession` (option `--mode stream` pour `StreamReadings`) et envoie poids, fréquence cardiaque et tension. Le hub applique les règles de surveillance et émet une alerte (stream serveur `SubscribeAlerts`), que l'orchestrateur reçoit et traite (WF-2).

Les 4 types d'appels gRPC sont utilisés : **unaire** (`UpsertMonitoringProfile`, `AcknowledgeAlert`), **stream client** (`StreamReadings`), **stream serveur** (`WatchVitals`, `SubscribeAlerts`), **bidirectionnel** (`DeviceSession`).

**Fichier contrat** : `contracts/proto/telemetry.proto`.

---

### 5. Orchestrateur (processus métier CDC Partie A)

**Pourquoi Postman ?** Ce n'est pas un 5ᵉ protocole imposé : c'est le **service d'orchestration** qui enchaîne SOAP → REST → GraphQL → gRPC.

1. `POST http://localhost:8080/orchestrator/v1/admissions`  
   Header : `Authorization: Bearer <token admin>`  
   Body (exemple) :

```json
{
  "identifiantUnique": "1000000001",
  "numeroSejour": "HIS-2026-000101",
  "condition": "HEART_FAILURE",
  "zone": "TUNIS-NORD"
}
```

2. Réponse : `workflowId` →  
   `GET http://localhost:8080/orchestrator/v1/workflows/<workflowId>`  
   pour voir les étapes (équivalent à l'écran **Suivi processus** dans l'UI).

Contrat : `contracts/openapi/care-orchestrator.yaml`.

---

## Données de test (CNAM)

| N° assuré | Séjour | Personne | Résultat admission |
| --- | --- | --- | --- |
| 1000000001 | HIS-2026-000101 | Mohamed Ben Salah | Couverture OK |
| 1000000002 | HIS-2026-000102 | Amira Trabelsi | Couverture OK |
| 1000000003 | HIS-2026-000103 | Hedi Gharbi | Accord en étude puis accordé |
| 1000000004 | HIS-2026-000104 | Sana Mejri | Droits fermés → refus |

---

## Tests automatiques (optionnel)

Node.js n'étant pas installé sous Windows, on lance les tests dans un conteneur Node (terminal Ubuntu, racine du projet) :

```bash
docker run --rm --network host -v "$(pwd)":/repo -w /repo/scripts node:22-alpine \
  sh -c "npm ci --silent && node e2e.mjs"
```

7 scénarios d'acceptation via la passerelle : admission réussie, refus CNAM, +2 kg en 3 jours → escalade URGENTE, alerte répétée rattachée au cas ouvert, hypoglycémie → CRITIQUE, kit silencieux → WATCH, règles d'accès (jetons, rôles, dossier personnel).

---

## Structure du dépôt

```
contracts/     OpenAPI, WSDL, GraphQL SDL, .proto
services/      5 microservices (Node.js, code lisible niveau débutant++)
gateway/       Configuration Envoy
web/           Client web unique (HTML/CSS/JS, sans framework)
simulator/     Capteur IoT virtuel (Python + gRPC)
keycloak/      Utilisateurs et rôles démo
scripts/       Tests E2E, run-local.sh
docs/          Justification SOC, déroulé de la soutenance (PRESENTATION.md)
```

---

## Limites connues (à mentionner en soutenance)

- Données **fictives** uniquement.
- Pas de TLS en local (démo).
- Keycloak en mode dev (acceptable pour un projet universitaire).
- Le client web consomme les services via la passerelle ; les protocoles se **démonstrent** avec SoapUI, Postman et grpcurl comme ci-dessus.