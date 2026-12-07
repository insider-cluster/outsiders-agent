#!/usr/bin/env bash
# Run the offline agent decision demo: candidates, triage, news, decision, weights.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> build"
npm run build

echo "==> demo:agent"
node dist/src/demo-agent.js
