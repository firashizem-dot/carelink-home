# Déroulé de la soutenance — HomeWard

Durée visée : **15 à 20 minutes** de démonstration, puis questions.  
Idée directrice : *on montre d'abord l'application comme un vrai produit (le professeur voit un hôpital qui suit ses patients à domicile), puis on ouvre le capot avec SoapUI, Postman et grpcurl pour prouver chaque protocole du CDC.*

Les rôles « Présentateur A / B / C » sont à répartir dans l'équipe.

---

## 0. Préparation (la veille et 15 min avant)

| Quand | Action |
| --- | --- |
| La veille | Installer **SoapUI** et **Postman** sous Windows ; importer dans Postman `contracts/openapi/homecare-portal.yaml` et `contracts/openapi/care-orchestrator.yaml` ; préparer dans SoapUI le projet à partir de `http://localhost:8080/soap/legacy?wsdl` (voir README §1). |
| La veille | Télécharger les images une fois (`docker compose up --build -d`, puis `docker pull fullstorydev/grpcurl`) pour ne pas dépendre du Wi-Fi le jour J. |
| 15 min avant | Repartir d'une base propre, dans le terminal Ubuntu (WSL) : `docker compose down -v` puis `docker compose up --build -d` ; attendre que `docker compose ps` affiche tout en **healthy**. |
| 10 min avant | Dans Postman, demander un jeton pour `admin.ward` et un pour `dr.ayari` (README, *Prérequis*). Les jetons durent peu : les redemander juste avant la partie « outils » si besoin. |
| 5 min avant | Ouvrir **3 fenêtres** de navigateur (une normale + deux privées) pour se connecter avec 3 comptes en même temps : **admin.ward**, **patient.bensalah**, **dr.ayari**. Ouvrir aussi le terminal Ubuntu à la racine du projet. |

> Astuce : se connecter avec **patient.bensalah avant l'admission**. L'écran affiche « Suivi pas encore activé » et s'ouvre tout seul quand l'admission se termine : effet garanti.

---

## 1. Introduction — 2 min (Présentateur A)

**À dire :**
- Le contexte du CDC : *hôpital connecté et suivi à domicile*. Après une sortie d'hôpital (insuffisance cardiaque, BPCO, diabète), le patient rentre chez lui avec un kit de mesure ; l'équipe le suit à distance (« unité virtuelle »).
- Le problème SOC : l'hôpital doit faire travailler ensemble des systèmes **hétérogènes** :
  - la CNAM / le SI hospitalier, ancien et institutionnel → **SOAP** ;
  - le portail patient grand public → **REST** ;
  - le tableau de bord des soignants, qui a besoin de requêtes flexibles → **GraphQL** ;
  - les capteurs, en temps réel → **gRPC**.
- Un **orchestrateur** enchaîne ces services pour réaliser les processus métier (Partie A), le tout derrière une **API Gateway**, dans des **conteneurs Docker** (Partie B).

**À montrer :** le schéma d'architecture (tableau du README ou un slide) ; l'écran de connexion.

**Point CDC prouvé :** compréhension du thème et des 4 services.

---

## 2. Processus 1 : admission d'un patient — 4 min (Présentateur B)

**Compte :** `admin.ward` → onglet **Admission**.

1. Choisir **Mohamed Ben Salah · N° 1000000001 · Insuffisance cardiaque**, zone `TUNIS-NORD`, lancer l'admission.
2. Les étapes s'affichent une à une. **Commenter chaque étape avec son protocole** (l'interface ne l'affiche volontairement pas, comme une vraie application) :

| Étape à l'écran | Service | Protocole |
| --- | --- | --- |
| Compte rendu de sortie certifié (+ vérification de la signature) | legacy-bridge | SOAP |
| Statut APCI (droits CNAM) | legacy-bridge | SOAP |
| Demande d'accord préalable | legacy-bridge | SOAP |
| Création du dossier patient + aidant | homecare-portal | REST |
| Création de l'épisode de soins | virtual-ward | GraphQL |
| Règles de surveillance du kit | telemetry-hub | gRPC (unaire) |
| Installation du kit + 2 visites infirmières | homecare-portal | REST |
| Activation de l'épisode | virtual-ward | GraphQL |
| Message de bienvenue | homecare-portal | REST |

3. À la fin : « Patient admis — **N° dossier …**, accord CNAM … ». **Copier le N° dossier** (il sert au simulateur).
4. Basculer sur la fenêtre **patient.bensalah** : l'espace s'est ouvert tout seul ; onglet **Mon suivi** → les visites planifiées par l'orchestrateur.

**À dire :** « Une seule action de l'administrateur déclenche un processus qui traverse les quatre services. Si la CNAM refuse, le processus s'arrête : c'est l'orchestration de la Partie A. »

**Cas d'erreur à montrer (30 s) :** relancer une admission avec **Sana Mejri · N° 1000000004** → droits fermés, processus **refusé** à l'étape CNAM, aucun dossier créé.  
Option : **Hedi Gharbi · N° 1000000003** → accord « en étude », l'orchestrateur réinterroge la CNAM puis obtient l'accord.

**Points CDC prouvés :** Partie A (orchestration), Service 1 (droits CNAM), Service 2 (CRUD rendez-vous).

---

## 3. Côté patient — 2 min (Présentateur B)

**Compte :** `patient.bensalah`.

- **Prendre RDV** : réserver un créneau → toast « Visite demandée » (REST `POST /visits`).
- **Bilan du jour** : envoyer un auto-questionnaire (essoufflement, œdèmes, fatigue).
- **Matériel** : demander des consommables.
- **Signes vitaux** : « En attente des mesures du kit à domicile. » → on va brancher le capteur.

**Point CDC prouvé :** Service 2, portail patient REST (création, modification, annulation de rendez-vous).

---

## 4. Processus 2 : télémétrie et alerte — 4 min (Présentateur C)

**Terminal Ubuntu (WSL)**, à la racine du projet :

```bash
docker compose run --rm simulator --patient <N° dossier> --kit HEART_FAILURE --scenario hf-decompensation
```

1. **À dire :** « Ce script Python joue le capteur IoT demandé par le CDC. Il ouvre une session gRPC **bidirectionnelle** avec le hub. Le temps est accéléré : une minute réelle correspond à deux jours. Le scénario simule une décompensation : le patient prend du poids. »
2. Fenêtre **patient.bensalah → Signes vitaux** : les mesures arrivent **en direct** (stream serveur `WatchVitals` en gRPC-Web).
3. Après ~1 min, la règle **« Poids +2 kg en 3 jours »** se déclenche → alerte **URGENTE**.
4. Fenêtre **dr.ayari** :
   - **Alertes** : l'alerte apparaît en temps réel (stream `SubscribeAlerts`) ;
   - **Suivi processus** (côté admin) ou **Urgences** : l'orchestrateur a lancé le processus d'escalade :
     - vérification de la couverture CNAM (SOAP) ;
     - réservation d'une visite urgente (REST) ;
     - notification de l'aidant (REST) ;
     - création d'un cas d'escalade (GraphQL) ;
     - acquittement de l'alerte (gRPC).
5. **Unité virtuelle** : l'épisode de Ben Salah passe en risque élevé.
6. **Urgences** : le médecin **clôture le cas**.

**À dire :** « C'est le processus de bout en bout du CDC : gRPC détecte, l'orchestrateur décide, SOAP vérifie la couverture, REST planifie la visite, GraphQL met à jour le tableau de bord. Si la même alerte revient, elle est rattachée au cas déjà ouvert : pas de deuxième visite. »

Pour arrêter le simulateur : `Ctrl+C`.

**Points CDC prouvés :** Service 4 (télémétrie temps réel, capteur virtuel), Service 3 (tableau de bord), Partie A (workflow gRPC → SOAP → REST → GraphQL).

---

## 5. Le tableau de bord GraphQL — 1 min (Présentateur A)

**Compte :** `dr.ayari` → **Unité virtuelle** puis **Dossier patient** (vue 360 : profil, couverture, visites, mesures, cas).

**À dire :** « Cet écran affiche des données de plusieurs sources. Avec GraphQL, le client demande exactement les champs voulus en **une seule requête** (statistiques + liste filtrée + résumé patient) ; en REST il faudrait plusieurs appels. »

---

## 6. Sous le capot : les outils — 4 min (Présentateurs A, B, C)

On sort de l'interface pour prouver les **contrats** (détails pas à pas dans le README).

| Ordre | Outil | Ce qu'on montre | Ce qu'on dit |
| --- | --- | --- | --- |
| 1 | **SoapUI** | Import du **WSDL** → liste des opérations ; `consulterStatutAPCI` avec WS-Security → `RECONNUE` ; puis le compte `guichet` sur `demanderAccordPrealable` → **SOAP Fault** `NonAutorise`. | « Le WSDL est le contrat : SoapUI génère les requêtes tout seul. Le service est sécurisé à deux niveaux : JWT à la passerelle et WS-Security dans le message. » |
| 2 | **Swagger UI** (`http://localhost:8080/api/docs`) puis **Postman** | Le contrat **OpenAPI** ; `GET /visit-slots`, `POST /visits` → **201** ; un patient qui lit le dossier d'un autre → **403** ; une requête invalide → **400** (validation automatique par le contrat). | « Le serveur valide chaque requête contre le fichier OpenAPI : le contrat n'est pas que de la documentation. » |
| 3 | **Postman (GraphQL)** | `POST /graphql` avec la requête `wardStats` + `episodes` du README. | « Un seul point d'entrée, le client choisit ses champs. Le schéma SDL est dans `contracts/graphql`. » |
| 4 | **grpcurl** (terminal) | Envoi de 2 mesures en **client streaming** sur le port 9090 → `{ "accepted": 2 }` ; les mesures apparaissent dans l'écran du patient. | « grpcurl utilise le fichier `.proto` ; les messages voyagent en Protobuf binaire sur HTTP/2. » |
| 5 | **Postman (orchestrateur)** | `POST /orchestrator/v1/admissions` puis `GET /workflows/{id}` → mêmes étapes que dans l'UI. | « L'orchestrateur est lui-même un service REST : l'interface n'est qu'un client parmi d'autres. » |

**Point CDC prouvé :** contrats OpenAPI / WSDL / SDL / `.proto`, chaque service testable indépendamment.

---

## 7. Architecture et déploiement — 1 min (Présentateur C)

Terminal Ubuntu : `docker compose ps`.

**À dire :**
- Chaque service a **son Dockerfile** et **sa propre base** (SQLite) : vrais microservices, aucun partage de base.
- **Envoy** est l'API Gateway unique : port 8080 pour le navigateur (HTTP, gRPC-Web), port 9090 pour les kits (gRPC natif). Elle vérifie les jetons **Keycloak** et les rôles avant de transmettre.
- Le client web est une seule application (HTML/CSS/JS) qui consomme les 4 services via la passerelle.

**Point CDC prouvé :** Partie B (microservices, API Gateway, client web, Docker).

---

## 8. Conclusion — 30 s (Présentateur A)

- Les 4 services et les 4 protocoles du CDC sont fonctionnels, chacun avec son contrat.
- Deux processus métier orchestrés (admission, escalade d'alerte).
- Limites assumées : données fictives, pas de TLS en local, Keycloak en mode dev, pas de reprise automatique si un service tombe au milieu d'un processus (l'étape est marquée en échec).
- Pistes : vraie intégration CNAM, application mobile pour le patient, notifications SMS.

---

## Questions probables du professeur

**Pourquoi SOAP pour la CNAM et pas REST ?**  
Les systèmes institutionnels (assurance maladie, SI hospitalier) exposent souvent des services SOAP : contrat WSDL strict, typage XML, WS-Security dans le message. On simule ce système existant au lieu de le réécrire.

**Pourquoi GraphQL pour le tableau de bord ?**  
Les écrans des soignants agrègent beaucoup de données différentes. GraphQL évite le sur-chargement (champs inutiles) et le sous-chargement (plusieurs allers-retours) : un écran = une requête.

**Pourquoi gRPC pour la télémétrie ?**  
Flux continus de petites mesures : Protobuf binaire (léger), HTTP/2, et surtout le **streaming** (client, serveur, bidirectionnel), que REST ne gère pas naturellement.

**Quels types d'appels gRPC utilisez-vous ?**  
Les quatre : unaire (`UpsertMonitoringProfile`, `AcknowledgeAlert`), stream client (`StreamReadings`), stream serveur (`WatchVitals`, `SubscribeAlerts`), bidirectionnel (`DeviceSession`).

**Comment le navigateur parle-t-il gRPC ?**  
Les navigateurs ne savent pas faire du gRPC natif. Envoy traduit **gRPC-Web** (envoyé par le navigateur) en gRPC natif vers le service.

**Quelle différence entre orchestration et chorégraphie ? Pourquoi l'orchestration ?**  
En orchestration, un chef d'orchestre (notre `care-orchestrator`) appelle les services dans l'ordre et garde l'état du processus ; en chorégraphie, chaque service réagit à des événements sans coordinateur. L'orchestration rend le processus **visible et traçable** (écran *Suivi processus*), ce qui est important en santé.

**Que se passe-t-il si un service tombe pendant l'admission ?**  
L'étape en cours passe en **échec**, le processus s'arrête avec le statut `FAILED` et l'erreur est visible dans *Suivi processus*. On a volontairement gardé ce comportement simple (pas de reprise automatique ni de compensation) ; c'est une amélioration possible.

**Comment est gérée la sécurité ?**  
Keycloak délivre un jeton JWT ; la passerelle vérifie la signature et le rôle (PATIENT, NURSE, PHYSICIAN, ADMIN) pour chaque route. Les services vérifient en plus les droits fins (un patient ne voit que son dossier). Côté SOAP, WS-Security UsernameToken, avec un compte en lecture seule et un compte en écriture. Le compte rendu de sortie est signé (HMAC) et la signature est vérifiée par l'orchestrateur.

**Où sont les contrats ? Sont-ils vraiment utilisés ?**  
Dans `contracts/`. Ils sont **chargés au démarrage** des services : le serveur REST valide les requêtes avec l'OpenAPI, le serveur SOAP est construit à partir du WSDL, GraphQL à partir du SDL, gRPC à partir du `.proto`. Modifier le contrat change le comportement.

**Pourquoi une base par service ?**  
Principe des microservices : chaque service est propriétaire de ses données et ne communique avec les autres que par son API. On peut redéployer ou remplacer un service sans toucher aux autres.

**Comment avez-vous testé ?**  
Tests manuels avec SoapUI, Postman et grpcurl, plus 7 tests de bout en bout automatiques (`scripts/e2e.mjs`) qui passent tous par la passerelle.

---

## Plan B (si quelque chose ne marche pas le jour J)

| Problème | Solution |
| --- | --- |
| Page blanche / erreur réseau | `docker compose ps` : relancer le service en erreur avec `docker compose up -d <service>`. |
| Connexion impossible | Keycloak démarre lentement : attendre qu'il soit *healthy*. |
| Jeton refusé dans Postman / SoapUI (401) | Le jeton a expiré : en redemander un. |
| Données incohérentes après plusieurs répétitions | `docker compose down -v && docker compose up --build -d` (repart à zéro). |
| L'alerte n'arrive pas | Vérifier que le N° dossier passé au simulateur est celui de l'admission **en cours** (il change après une remise à zéro). |
