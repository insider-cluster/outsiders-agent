#!/usr/bin/env bash
# Run the offline agent decision demo: candidates, triage, news, decision, weights.
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p .tmp
rm -f .tmp/demo-agent.db .tmp/demo-agent.db-wal .tmp/demo-agent.db-shm

echo "==> build"
npm run build

echo "==> demo:agent"
node dist/src/demo-agent.js
