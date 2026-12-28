# PharmAI Server

Serveur de synchronisation **chiffrée de bout en bout** pour l'application PharmAI :
il relaie les modifications entre les appareils d'un foyer (famille, aidant) sans pouvoir
les lire. Le contenu des armoires est chiffré sur les téléphones ; le serveur ne voit que
des blocs opaques, des identifiants d'appareils et des jetons hachés.

Licence **AGPL-3.0** : vous pouvez l'héberger vous-même, le modifier et le redistribuer ;
si vous proposez une version modifiée à d'autres via un réseau, vous devez en publier le code.

## Démarrer chez soi (Docker)

Vous avez Home Assistant OS ? Voir plutôt [Sur Home Assistant](#sur-home-assistant-app).

**Guide pas à pas (port, pare-feu, sauvegarde, mise à jour) : [docs/DEPLOIEMENT.md](docs/DEPLOIEMENT.md).**

Un seul conteneur, base **SQLite** dans un volume : convient à un Raspberry Pi, un NAS ou un mini-PC.

```bash
curl -O https://raw.githubusercontent.com/TonioBDS/PharmAI-Server/main/docker-compose.yml
docker compose up -d          # image publiée : ghcr.io/toniobds/pharmai-server
curl http://localhost:8080/health
```

Ou depuis le code : `git clone` de ce dépôt, puis `docker compose up -d --build`.

Dans l'app : Réglages → Partage → « Créer un partage », avec l'adresse du serveur
(ex. `http://192.168.1.20:8080`). Une fois votre foyer créé, passez `ALLOW_REGISTRATION=false`
(fichier `.env`) : plus personne ne peut créer de foyer, seules les invitations validées fonctionnent.

- **Réseau local seulement** : c'est un mode normal. Donnez à l'app l'adresse locale du serveur ;
  hors de chez vous elle garde les modifications et les envoie d'elle-même au retour sur le Wi-Fi.
- **Hors de chez vous** : utilisez un tunnel chiffré (Tailscale, WireGuard) ou un proxy HTTPS,
  plutôt que d'ouvrir un port sur votre box. En HTTP simple, les jetons d'appareil circulent en
  clair sur le réseau (le contenu des armoires, lui, reste chiffré de bout en bout).
  **Guide : [docs/ACCES-DISTANT.md](docs/ACCES-DISTANT.md)** (Tailscale pas à pas, WireGuard,
  proxy HTTPS). Choisissez l'adresse définitive avant de créer le partage.
- **Sauvegarde** : copiez le volume `data` (fichier `pharmai.db`).
- **PostgreSQL** (plusieurs foyers, service hébergé) : `docker compose -f docker-compose.postgres.yml up -d --build`.
- **PharmAI Cloud** (service hébergé par LET US GEEK, HTTPS, sauvegardes) : [docs/CLOUD.md](docs/CLOUD.md).

> **Données de santé.** Héberger ce serveur pour votre propre foyer ne pose pas de difficulté.
> L'ouvrir à d'autres personnes revient, en France, à héberger des données de santé pour
> le compte de tiers, ce qui impose en principe un hébergeur certifié HDS.

## Sur Home Assistant (app)

Ce dépôt est aussi un **dépôt d'apps Home Assistant** (anciennement « add-ons ») : sur un
Home Assistant OS (mini-PC, Raspberry Pi 4/5), le serveur s'installe et se met à jour depuis
l'interface, sans Docker Compose.

[![Ajouter le dépôt à mon Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2FTonioBDS%2FPharmAI-Server)

1. Cliquez sur le bouton ci-dessus, ou dans Home Assistant : **Paramètres › Apps › Boutique
   d'apps**, menu **⋮ › Dépôts**, ajoutez `https://github.com/TonioBDS/PharmAI-Server`.
2. Installez **PharmAI Server**, puis **Démarrer**. L'app redémarre avec Home Assistant et
   est relancée si elle ne répond plus.
3. Dans l'app PharmAI : Réglages › Partage › « Créer un partage », adresse
   `<IP de Home Assistant>:8080` (Paramètres › Système › Réseau).
4. Partage créé : onglet **Configuration** de l'app, désactivez « Autoriser la création de
   partages ».

Mises à jour proposées par Home Assistant ; la base du serveur est incluse dans les
sauvegardes de Home Assistant. Hors de chez vous, utilisez l'app Tailscale de Home Assistant
(l'accès à distance Nabu Casa ne transmet pas ce serveur) : voir
[docs/ACCES-DISTANT.md](docs/ACCES-DISTANT.md#tailscale-recommandé). Détails : [documentation de
l'app](home-assistant/pharmai-server/DOCS.md). Architectures : amd64 et aarch64.

## Ajouter un téléphone, rôles, révocation

1. Un **administrateur** crée une invitation (QR code ou lien, valable 24 h, à usage unique).
   Le lien ne contient pas la clé du foyer.
2. Le nouveau téléphone dépose une **demande** avec sa clé publique.
3. L'administrateur compare le **code de vérification** affiché sur les deux écrans, choisit un
   rôle et valide : son téléphone chiffre la clé du foyer pour le nouveau. Le serveur relaie ce
   bloc sans pouvoir l'ouvrir.

| Rôle | Lire | Modifier | Inviter, valider, révoquer, changer un rôle |
| --- | --- | --- | --- |
| `admin` | oui | oui | oui |
| `member` | oui | oui | non |
| `viewer` (lecture seule) | oui | non | non |

Un administrateur peut changer le rôle d'un membre ou d'un lecteur, et les retirer. Il ne peut ni
rétrograder ni retirer un **autre administrateur** : chacun ne peut que se rétrograder ou partir
lui-même, tant qu'il en reste un autre. Exception : un administrateur qui ne s'est pas connecté
depuis **8 jours** (téléphone perdu, app supprimée sans quitter le partage) peut être retiré par un
autre administrateur ; s'il se reconnecte avant, il est de nouveau protégé. Le dernier appareil qui quitte le partage efface le foyer.

### Clé du foyer et révocation

Chaque téléphone a sa propre paire de clés ; le contenu, lui, est chiffré avec une clé commune au
foyer (sinon les téléphones ne pourraient pas se lire entre eux). Quand un appareil est retiré ou
quitte le partage, le serveur demande un **renouvellement** : le téléphone d'un administrateur crée
une nouvelle clé (nouvelle « époque ») et la dépose chiffrée séparément pour chaque appareil restant.
Les autres la récupèrent à leur synchronisation suivante, sans intervention. L'appareil parti garde
ce qu'il avait déjà reçu, mais ne peut rien lire de la suite, même en obtenant une copie de la base.

Les clés publiques utilisées pour ce renouvellement ne sont pas fournies par le serveur : elles
circulent entre téléphones dans le journal chiffré. Limite connue : à l'ajout d'un téléphone, c'est
l'administrateur qui vérifie le nouveau (code de vérification) ; le nouveau, lui, fait confiance au
serveur pour lui remettre le trousseau scellé par l'administrateur.

### Kit de secours

À la création d'un partage, l'app propose un **kit de secours** : un code (et son QR code)
à imprimer ou garder dans un gestionnaire de mots de passe. Il sert si le dernier téléphone
administrateur est perdu : sur un nouveau téléphone, « Restaurer avec le kit de secours »
redonne un administrateur et toute l'armoire.

Le téléphone dérive du code deux choses : un jeton (le serveur n'en garde que le haché) et
une paire de clés, dont la clé publique sert à sceller le trousseau du foyer. Le serveur
garde cette enveloppe sans pouvoir l'ouvrir. À la restauration, les anciens administrateurs
sont retirés (le téléphone perdu ne peut plus rien faire) et la clé du foyer est renouvelée.
Un nouveau kit rend l'ancien inutilisable.

### Photos

Les photos (produits, ordonnances) sont envoyées chiffrées, sous un identifiant opaque
(`MAX_BLOB_BYTES`, 3 Mo par défaut). Elles ne sont pas encore effacées du serveur quand une photo est remplacée.

## Développement

```bash
npm ci
npm run typecheck
npm test                                                                  # SQLite en mémoire
TEST_DATABASE_URL=postgres://user@localhost:5432/pharmai_test npm test   # + PostgreSQL (base jetable : elle est vidée)
npm run dev                                                               # SQLite dans ./data
```

Variables : `DATABASE_URL` (`postgres://…` ou `sqlite:/chemin/fichier.db` ; par défaut SQLite dans `DATA_DIR`),
`DATA_DIR` (`./data`, `/data` dans l'image), `PORT` (8080), `HOST` (0.0.0.0), `ALLOW_REGISTRATION` (true),
`MAX_CHANGE_BYTES` (262144), `MAX_BLOB_BYTES` (3145728), `INVITE_TTL_HOURS` (24), `PUBLIC_RATE_LIMIT` (20 par minute et par adresse), `INACTIVE_DAYS` (0 : jamais ; sinon les partages sans aucune connexion depuis ce nombre de jours sont effacés du serveur, les téléphones gardant leurs données), `LOG_LEVEL` (info).

Recherche d'images pour la photo des produits (facultative) : `BRAVE_SEARCH_KEY` (clé de l'API
[Brave Search](https://api-dashboard.search.brave.com), vide par défaut : recherche désactivée),
`IMAGE_SEARCH_PUBLIC` (false : réservée aux téléphones des foyers du serveur ; true : relais ouvert
sans jeton, par exemple pour les téléphones sans partage), `IMAGE_SEARCH_RATE_LIMIT` (30 par minute et
par adresse), `IMAGE_SEARCH_MONTHLY_LIMIT` (900 recherches transmises à Brave par mois, pour rester dans
le crédit offert de 5 $ ; 0 : sans plafond). Le nom cherché passe dans le corps de la requête (jamais
dans les journaux), n'est pas enregistré et n'est gardé en mémoire que 24 h, pour ne pas payer deux
fois la même recherche.

La même clé sert à retrouver le nom d'un produit de parapharmacie par son code-barres quand les bases
libres Open Facts ne le connaissent pas (recherche web du code, noms tirés des titres des pages de
boutiques). Mêmes accès et même confidentialité ; le plafond mensuel est commun aux deux recherches.

Service sur abonnement (PharmAI Cloud, inutile pour un serveur personnel) : `SUBSCRIPTIONS` (false),
`SUBSCRIPTION_GRACE_DAYS` (30). Chaque foyer a alors une date de fin d'abonnement ; la recherche
d'images est réservée aux abonnements en cours, un foyer abonné n'est jamais effacé pour inactivité,
et un partage dont l'abonnement est terminé depuis plus que le délai de grâce est effacé du serveur
(les téléphones gardent leurs données). Voir [docs/CLOUD.md](docs/CLOUD.md).

Codes d'homéopathie partagés (serveur central seulement) : `CODE_CONTRIBUTIONS` (false), `CODE_MIN_VOTES` (2).
Les codes des tubes d'homéopathie unitaire (34001… à 34005…) ne sont pas dans la base officielle des
médicaments. Avec l'accord de l'utilisateur, un téléphone qui a reconnu un tube envoie le couple
« code → fiche officielle (CIS) et dilution », sans compte ni foyer ; seul le haché d'un identifiant tiré
au hasard pour cet usage permet de compter des téléphones différents. Un couple est confirmé quand au
moins `CODE_MIN_VOTES` téléphones donnent la même réponse, majoritaire pour ce code ; PharmAI-Data
récupère chaque semaine les couples confirmés pour le catalogue signé.

Retours des utilisateurs (serveur central seulement) : `FEEDBACK_REPO`, `FEEDBACK_GITHUB_TOKEN` (vides : désactivé),
`PUBLIC_URL`, `FEEDBACK_RETENTION_DAYS` (90), `FEEDBACK_DAILY_LIMIT` (200). Chaque message envoyé depuis l'app devient
un ticket dans un dépôt GitHub privé ; le texte et l'e-mail sont alors effacés du serveur. Les captures d'écran
restent sur le serveur, derrière un lien secret, jusqu'à la fin du délai. Voir [docs/CLOUD.md](docs/CLOUD.md).

## API v1

Authentification : `Authorization: Bearer <deviceToken>`. Un appareil n'accède qu'à son foyer.

| Méthode | Chemin | Qui | Rôle |
| --- | --- | --- | --- |
| GET | `/health` | tous | État du serveur et de la base ; `imageSearch` : `false`, `devices` ou `public` ; `subscriptions` |
| POST | `/v1/codes/contribute` | tous (si `CODE_CONTRIBUTIONS`) | Code d'homéopathie reconnu `{code, cis, dilution?, contributor}` → `204` ; `404` si désactivé |
| GET | `/v1/codes/confirmed` | tous (si `CODE_CONTRIBUTIONS`) | Couples confirmés → `codes: [{code, cis, dilution, votes}]` |
| POST | `/v1/feedback` | tous (si `FEEDBACK_REPO`) | Retour d'utilisateur `{id, kind, message, email?, context, images?}` (3 JPEG au plus, en base64) → `204` ; `404` si désactivé, `429` au-delà des plafonds |
| GET | `/v1/feedback/images/:key` | lien secret | Capture d'écran jointe à un retour (JPEG) |
| POST | `/v1/images/search` | appareils (ou tous si `IMAGE_SEARCH_PUBLIC`) | Recherche d'images `{q, lang?}` → `images: [{thumbnail, url, width?, height?, source?}]` ; `404` sans clé, `429` au-delà des plafonds, `402` sans abonnement en cours (si `SUBSCRIPTIONS`) |
| POST | `/v1/products/lookup` | comme `/v1/images/search` | Nom d'un produit par son code-barres `{ean, lang?}` → `names: [{name, source?}]` (le plus sûr d'abord, vide si rien) ; mêmes réponses d'erreur, plafond commun |
| POST | `/v1/households` | sans jeton | Crée un foyer et son premier appareil (administrateur), si `ALLOW_REGISTRATION` |
| DELETE | `/v1/households/:id` | admin | Arrête le partage : efface le foyer du serveur |
| GET | `/v1/households/:id/subscription` | tous | Abonnement : `enabled` (serveur sur abonnement), `status` (`active`, `grace`, `expired`, `none`), `paidUntil`, `deleteAfter` |
| POST | `/v1/households/:id/invites` | admin | Crée un code d'invitation à usage unique |
| POST | `/v1/invites/join` | sans jeton | Dépose une demande d'ajout `{inviteCode, deviceName, publicKey}` → `requestId`, `deviceToken` (inactif jusqu'à validation) |
| PUT | `/v1/households/:id/recovery` | admin | Enregistre le kit de secours `{token, envelope}` (haché du jeton ; trousseau scellé pour la clé de secours) |
| POST | `/v1/recover` | sans jeton | Restaure un administrateur avec le kit `{token, deviceName}` → `householdId`, `deviceToken`, `envelope` ; retire les anciens administrateurs |
| GET | `/v1/join-requests/:requestId` | demandeur | État de sa demande ; une fois validée : `deviceId`, `role`, `sealedKey` |
| GET | `/v1/households/:id/join-requests` | admin | Demandes en attente (nom, clé publique) |
| POST | `/v1/households/:id/join-requests/:requestId/approve` | admin | Valide `{role, sealedKey, scopes?}` (`scopes` : personnes partagées, `null` = tout le foyer) |
| POST | `/v1/households/:id/join-requests/:requestId/reject` | admin | Refuse |
| GET | `/v1/households/:id/devices` | tous | Appareils du foyer, leurs rôles et `scopes` ; `keyEpoch`, `rekeyNeeded`, `recovery` (kit enregistré), `deleteAfter` (date d'effacement sans nouvelle connexion, si `INACTIVE_DAYS`) |
| PATCH | `/v1/households/:id/devices/:deviceId` | soi-même (nom), admin (nom, rôle, `scopes`) | Renomme, change le rôle ou les personnes partagées |
| DELETE | `/v1/households/:id/devices/:deviceId` | soi-même, admin | Quitte le partage, ou révoque un appareil (un autre administrateur : seulement après 8 jours sans connexion, voir `removableAt` dans la liste des appareils) |
| POST | `/v1/households/:id/keys` | admin | Dépose la clé renouvelée `{epoch, envelopes: [{deviceId, sealedKey}], recoveryEnvelope?}` pour tous les appareils restants (et le kit de secours) |
| GET | `/v1/households/:id/keys` | tous | Enveloppes destinées à cet appareil, par époque |
| POST | `/v1/households/:id/changes` | admin, member | Envoie jusqu'à 500 modifications chiffrées `{epoch, changes: [{id, scope?, nonce, ciphertext}]}` ; un `id` déjà reçu est ignoré ; `403 forbidden_scope` hors des personnes partagées ; `409 stale_epoch` si la clé a été renouvelée |
| GET, PUT, DELETE | `/v1/households/:id/blobs/:blobId` | lecture : tous ; écriture : admin, member | Fichier chiffré `{epoch, scope?, nonce, ciphertext}` |
| GET | `/v1/households/:id/blobs` | tous | Identifiants des fichiers présents |
| GET | `/v1/households/:id/changes?since=<seq>&limit=<n>` | tous | Lit le journal après le curseur `since` (seulement le commun et les personnes partagées) → `changes`, `cursor`, `hasMore` ; `scopes=<a,b>` ou `*` et `until=<seq>` pour rattraper des personnes nouvellement partagées |

**Personnes partagées.** Une modification qui concerne une personne du foyer (prise, traitement, ordonnance) porte une `scope` : une empreinte opaque de 32 caractères calculée par les téléphones. Le serveur ne sait pas à qui elle correspond ; il se contente de ne transmettre à chaque appareil que le commun et les portées que l'administrateur lui a ouvertes. Au premier appareil restreint, le serveur note où commence le journal « avec portées » (`scopedSince`, renvoyé avec la liste des appareils ; `snapshotNeeded` à la validation) : un appareil restreint ne lit rien d'antérieur, et l'administrateur renvoie alors tout le foyer, cette fois avec portées.

## Licence

[GNU Affero General Public License v3.0](LICENSE) — Copyright (c) 2026 TonioBDS.
