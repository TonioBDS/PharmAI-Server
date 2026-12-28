# PharmAI Cloud : déployer le serveur hébergé

Ce guide sert à LET US GEEK pour mettre en ligne le serveur de l'offre payante. Pour héberger
votre propre serveur, suivez plutôt [DEPLOIEMENT.md](DEPLOIEMENT.md).

Les fichiers sont dans [`deploy/cloud/`](../deploy/cloud) :

| Fichier | Rôle |
|---|---|
| `docker-compose.yml` | PostgreSQL, serveur PharmAI (image publiée, version figée), Caddy (facultatif), sauvegarde quotidienne |
| `Caddyfile` | HTTPS automatique (Let's Encrypt) ; seules `/health` et `/v1/…` sont transmises au serveur |
| `apache-pharmai-cloud.conf`, `apache-pharmai-cloud-ssl.conf` | Sites Apache HTTP (certificat, redirection) et HTTPS, si la machine a déjà un Apache sur les ports 80 et 443 |
| `.env.example` | Réglages à copier en `.env` (domaine, mot de passe, clé Brave…) |

> **Données de santé.** Le cloud stocke, pour le compte de tiers, des armoires chiffrées de bout
> en bout. En France, l'hébergement de données de santé pour autrui relève en principe de la
> certification HDS ; le chiffrement ne suffit pas forcément à l'écarter. Ne pas ouvrir le
> service au public avant d'avoir tranché ce point (hébergeur certifié HDS ou avis juridique).

## Réglages propres au cloud

- `SUBSCRIPTIONS=true` : chaque foyer a une date de fin d'abonnement (section suivante).
- `ALLOW_REGISTRATION=false` : personne ne crée de partage librement. L'ouverture se fera avec
  l'achat dans l'app (à développer) ; en attendant, ouvrir le temps de créer un partage de test.
- `IMAGE_SEARCH_PUBLIC=false` (forcé) : la recherche d'images n'est servie qu'aux téléphones des
  partages du serveur, donc aux abonnés.
- `INACTIVE_DAYS=0` (forcé) : aucun partage n'est effacé pour inactivité. Un abonné ne l'est de
  toute façon jamais.
- La base n'est jamais exposée. Le serveur n'est joignable que depuis la machine elle-même
  (`127.0.0.1:8095`) ou par Caddy. Il lit l'adresse d'origine transmise par le proxy pour
  limiter les tentatives.

## Abonnements

Un foyer est soit **abonné** (date de fin payée), soit **hors abonnement** (créé à la main, pour
des tests par exemple). États affichés à l'app (`GET /v1/households/:id/subscription`) :

| État | Partage | Recherche d'images | Effacement |
|---|---|---|---|
| `active` (abonnement en cours) | oui | oui | jamais |
| `grace` (terminé depuis moins de `SUBSCRIPTION_GRACE_DAYS`, 30 j) | oui | non | à la fin de la grâce |
| `expired` | effacé au prochain nettoyage quotidien ; les téléphones gardent leurs données | | |
| `none` (hors abonnement) | oui | non | jamais (sauf `INACTIVE_DAYS`) |

En attendant l'achat dans l'app (Google Play, App Store), l'abonnement se fixe à la main :

```bash
docker compose exec server node dist/cli.js foyers                                 # identifiants, téléphones, état
docker compose exec server node dist/cli.js abonner <foyer> 2027-12-31             # payé jusqu'à cette date incluse
docker compose exec server node dist/cli.js sans-abonnement <foyer>
```

## HTTPS : machine dédiée ou Apache existant

- **Machine dédiée** (ports 80 et 443 libres) : mettre `COMPOSE_PROFILES=caddy` dans `.env`.
  Caddy obtient et renouvelle seul le certificat.
- **Apache déjà présent** (autres sites sur la machine) : laisser Caddy désactivé et ajouter
  les sites `apache-pharmai-cloud.conf` puis `apache-pharmai-cloud-ssl.conf` (instructions en
  tête du premier fichier), avec un certificat obtenu par `certbot certonly --webroot`. Les autres sites ne sont pas modifiés.

## Première mise en service

Prérequis : une machine Linux avec Docker et Docker Compose, ports 80 et 443 ouverts, et un nom
de domaine dont l'enregistrement DNS (A, et AAAA si IPv6) pointe vers elle.

```bash
git clone https://github.com/TonioBDS/PharmAI-Server.git
cd PharmAI-Server/deploy/cloud
cp .env.example .env
openssl rand -base64 32        # à coller dans POSTGRES_PASSWORD
nano .env                      # DOMAIN, ACME_EMAIL, POSTGRES_PASSWORD, BRAVE_SEARCH_KEY
docker compose up -d
curl http://127.0.0.1:8095/health
# puis HTTPS (section précédente) : Caddy, ou les sites Apache + certbot
curl https://<domaine>/health  # {"status":"ok",…,"registration":false,"imageSearch":"devices"}
```

Avec Apache, vérifier que le certificat est bien renouvelé : une tâche propre au domaine,
par exemple `/etc/cron.d/pharmai-certbot` :

```
47 4,16 * * * root certbot renew --cert-name <domaine> --quiet
```

puis `certbot renew --cert-name <domaine> --dry-run`.

## Mise à jour

```bash
/opt/pharmai-cloud/deploy/cloud/mettre-a-jour.sh          # version du dépôt (main)
/opt/pharmai-cloud/deploy/cloud/mettre-a-jour.sh 0.7.0    # version précise, ou retour en arrière
```

Le script sauvegarde la base (`sauvegardes/pharmai-avant-maj-…sql.gz`), met à jour le dépôt,
télécharge l'image (sans rien changer si elle n'est pas encore publiée), met à jour
`PHARMAI_VERSION` dans `.env`, redémarre et vérifie que le serveur répond dans la bonne version.
Les migrations de la base s'appliquent seules au démarrage. Une nouvelle version est publiée
quelques minutes après chaque fusion sur main.

## Sauvegardes

Le service `sauvegarde` écrit chaque jour `sauvegardes/pharmai-AAAAMMJJ-HHMM.sql.gz` et garde 14
jours. Ces copies sont sur la même machine : les recopier ailleurs (autre hébergeur, NAS), par
exemple avec une tâche `rsync` ou `rclone` quotidienne. Le contenu des armoires y est chiffré par
les téléphones ; les métadonnées (noms des téléphones, dates de connexion) ne le sont pas, donc
ces fichiers restent confidentiels.

Restauration (remplace toute la base actuelle par la copie choisie) :

```bash
docker compose stop server
docker compose exec db dropdb -U pharmai pharmai
docker compose exec db createdb -U pharmai pharmai
gunzip -c sauvegardes/pharmai-AAAAMMJJ-HHMM.sql.gz | docker compose exec -T db psql -U pharmai pharmai
docker compose start server
```

## Sécurité de la machine

- Accès SSH par clé uniquement, pas de connexion root par mot de passe.
- Pare-feu : seuls 22 (SSH, idéalement restreint), 80 et 443.
- Mises à jour de sécurité automatiques du système (`unattended-upgrades` sur Debian/Ubuntu).
- Le fichier `.env` contient le mot de passe de la base et la clé Brave : ne jamais le publier.

## Retours des utilisateurs

Chaque message envoyé depuis l'app (Réglages › Donner mon avis) devient un ticket dans un dépôt GitHub **privé**.

1. Créer un dépôt privé réservé à cet usage, par exemple `PharmAI-Retours`.
2. GitHub › Settings › Developer settings › Fine-grained tokens : un jeton limité à ce seul dépôt, avec le
   droit « Issues : Read and write » et rien d'autre. Noter sa date d'expiration : passé ce jour, les retours
   attendent sur le serveur (« ticket GitHub refusé » dans le journal) et partent dès que le jeton est remplacé.
3. Dans `.env` : `FEEDBACK_REPO=compte/PharmAI-Retours` et `FEEDBACK_GITHUB_TOKEN=…`, puis `docker compose up -d`.
4. `/health` doit répondre `"feedback":true`.

Le texte et l'e-mail sont effacés du serveur dès que le ticket existe. Les captures d'écran sont effacées au bout
de 90 jours et ne sont pas dans les sauvegardes. Un ticket peut contenir l'e-mail de la personne : le supprimer
si elle le demande.
