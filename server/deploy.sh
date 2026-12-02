#!/bin/bash
# Publishes the site to Cloudflare. First deploy and every later update. See ../DEPLOY.md.
set -euo pipefail
cd "$(dirname "$0")"
WRANGLER="npx wrangler@4.170.0"

if pgrep -f '^node --env-file=server/.env tools/generate' >/dev/null; then
  echo "A batch is writing lessons. Deploy after it finishes."; exit 1
fi
node preflight.mjs
node --env-file=.env secrets.mjs >/dev/null   # stops here if SITE_PASSWORD or MONGODB_URI is missing
read -r -p "Upload the site to Cloudflare now? (yes/no) " answer
[ "$answer" = "yes" ] || { echo "Nothing uploaded."; exit 0; }
$WRANGLER deploy
node --env-file=.env secrets.mjs | $WRANGLER secret bulk
echo
echo "Now check the live site with the workers.dev address printed above:"
echo "  cd $(pwd) && node --env-file=.env smoke.mjs https://..."
