#!/usr/bin/env bash
# Typecheck, test, build, boot a mock server on a free port and verify the API.
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p .tmp
SERVER_PID=""

cleanup() {
  if [[ -n "${SERVER_PID}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  rm -f .tmp/smoke.db .tmp/smoke.db-wal .tmp/smoke.db-shm
}
trap cleanup EXIT

echo "==> typecheck"
npm run typecheck

echo "==> test"
npm test

echo "==> build"
npm run build

PORT="$(node -e '
const net = require("node:net");
const server = net.createServer();
server.listen(0, "127.0.0.1", () => {
  console.log(server.address().port);
  server.close();
});
')"

echo "==> boot on port ${PORT}"
PORT="${PORT}" DB_PATH=".tmp/smoke.db" MOCK_MODE=true LOG_LEVEL=info \
  node dist/src/main.js > .tmp/smoke.log 2>&1 &
SERVER_PID=$!

READY=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${PORT}/healthz" > .tmp/smoke-health.json 2>/dev/null; then
    READY=1
    break
  fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    break
  fi
  sleep 0.2
done

if [[ "${READY}" -ne 1 ]]; then
  echo "server did not become healthy" >&2
  cat .tmp/smoke.log >&2 || true
  exit 1
fi

curl -fsS "http://127.0.0.1:${PORT}/" > /dev/null
curl -fsS "http://127.0.0.1:${PORT}/api/signals?limit=10" > .tmp/smoke-signals.json

node -e '
const fs = require("node:fs");
const health = JSON.parse(fs.readFileSync(".tmp/smoke-health.json", "utf8"));
const body = JSON.parse(fs.readFileSync(".tmp/smoke-signals.json", "utf8"));
if (health.status !== "ok") throw new Error("healthz status is not ok");
if (health.mock_mode !== true) throw new Error("expected MOCK_MODE=true");
if (!Array.isArray(body.signals) || body.signals.length < 2) {
  throw new Error(`expected at least 2 seeded signals, got ${body.signals?.length ?? "none"}`);
}
const ids = new Set(body.signals.map((signal) => signal.event_id));
if (ids.size !== body.signals.length) throw new Error("duplicate signal ids in seed");
console.log(`healthz ok, mock_mode=true, signals=${body.signals.length}`);
'

kill "${SERVER_PID}" 2>/dev/null || true
wait "${SERVER_PID}" 2>/dev/null || true
SERVER_PID=""

echo "smoke ok"
