#!/bin/bash
# One timed batch of the rewrite: write and review, then retry failures. Safe to run again after a shutdown.
# Main stacks: mlai Sol writes and mlai Opus reviews while the 100 daily starts last. DeepSeek does the rest.
#   tools/batch.sh        5 hour batch
#   tools/batch.sh 2      2 hour batch
cd "$(dirname "$0")/.." || exit 1
if pgrep -f "node --env-file=server/.env tools/generate.mjs" >/dev/null; then
  echo "A run is already active. Watch it with: tail -f tools/generate.log"; exit 1
fi
export BATCH_END=$(node -p "Date.now() + ${1:-5} * 3600000")
echo "Batch of ${1:-5}h started $(date '+%H:%M'). Keep the Mac plugged in with the lid open."
nohup caffeinate -i bash -c '
  run() { node --env-file=server/.env tools/generate.mjs --concurrency 12 "$@"; }
  run >> tools/generate.log 2>&1
  # second pass retries failures; skipped after an account limit (exit 2)
  [ $? -ne 2 ] && run >> tools/generate.log 2>&1
  echo "batch finished $(date)" >> tools/generate.log
  node --env-file=server/.env tools/generate.mjs --progress >> tools/generate.log 2>&1
  osascript -e "display notification \"Batch finished. Safe to shut down.\" with title \"Java courses\""
' >/dev/null 2>&1 &
sleep 5
node --env-file=server/.env tools/generate.mjs --progress
