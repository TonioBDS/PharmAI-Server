#!/usr/bin/env bash
# Mise à jour de PharmAI Cloud : sauvegarde, code du dépôt, image, redémarrage, vérification.
#   ./mettre-a-jour.sh            version du dépôt (package.json de main)
#   ./mettre-a-jour.sh 0.7.0      version précise (aussi pour revenir en arrière)
# Rien n'est changé dans .env tant que la nouvelle image n'est pas téléchargée.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "Fichier .env introuvable dans $(pwd)"; exit 1; }

lire() { sed -n "s/^$1=//p" .env | tail -1; }

echo "1/5 Sauvegarde de la base"
mkdir -p sauvegardes
fichier="sauvegardes/pharmai-avant-maj-$(date +%Y%m%d-%H%M%S).sql.gz"
docker compose exec -T db pg_dump -U pharmai --exclude-table-data=feedback_images pharmai | gzip > "$fichier.tmp"
mv "$fichier.tmp" "$fichier"
echo "    $fichier ($(du -h "$fichier" | cut -f1))"

echo "2/5 Code du dépôt"
git -C ../.. pull --ff-only -q
version="${1:-$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' ../../package.json | head -1)}"
actuelle="$(lire PHARMAI_VERSION)"
echo "    version $actuelle -> $version"

echo "3/5 Téléchargement de l'image $version"
if ! PHARMAI_VERSION="$version" docker compose pull -q server; then
  echo "Image $version introuvable (pas encore publiée ?). Rien n'a été changé : réessayez dans quelques minutes."
  exit 1
fi
sed -i "s/^PHARMAI_VERSION=.*/PHARMAI_VERSION=$version/" .env

echo "4/5 Redémarrage"
docker compose up -d

echo "5/5 Vérification"
port="$(lire LOCAL_PORT)"
for _ in $(seq 1 30); do
  if etat="$(curl -fsS "http://127.0.0.1:${port:-8095}/health" 2>/dev/null)" && grep -q "\"version\":\"$version\"" <<<"$etat"; then
    echo "    OK : $etat"
    exit 0
  fi
  sleep 2
done
echo "Le serveur ne répond pas en version $version après 60 s."
echo "Journal : docker compose logs --tail 50 server"
echo "Revenir à la version précédente : ./mettre-a-jour.sh $actuelle"
exit 1
