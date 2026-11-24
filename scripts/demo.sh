#!/usr/bin/env bash
# Seed two fake signals and print the exact Telegram payload.
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p .tmp
rm -f .tmp/demo.db .tmp/demo.db-wal .tmp/demo.db-shm

echo "==> build"
npm run build

echo "==> demo"
node dist/src/demo.js
