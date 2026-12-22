#!/usr/bin/env bash
# One-time deploy of SiteSense to your own Atlassian developer site.
# Run from the project folder after `npm install -g @forge/cli` and `forge login`.
# It stops at every Forge prompt so you choose the site and products yourself.
set -euo pipefail

if ! command -v forge >/dev/null; then
  echo "Install the Forge CLI first: npm install -g @forge/cli, then run: forge login"; exit 1
fi

npm install

if grep -q 'app/00000000-0000-0000-0000-000000000000' manifest.yml; then
  echo "== Registering the app (gives it a real app id) =="
  forge register
fi

if [ -z "${SITESENSE_INGEST_TOKEN:-}" ]; then
  SITESENSE_INGEST_TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
  echo "Generated an ingest token. Keep it for npm run simulate:"
  echo "  SITESENSE_INGEST_TOKEN=$SITESENSE_INGEST_TOKEN"
fi
ENV="${1:-development}"
forge variables set -e "$ENV" --encrypt SITESENSE_INGEST_TOKEN "$SITESENSE_INGEST_TOKEN"

forge lint
forge deploy -e "$ENV"
echo "== Install into Jira, then run this script's last step again for Confluence =="
forge install -e "$ENV"
echo "Now run: forge install -e $ENV   (pick Confluence this time)"
echo "Then:    forge webtrigger create -e $ENV   (pick sitesense-ingest, copy the URL)"
