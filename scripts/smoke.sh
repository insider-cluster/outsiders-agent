#!/usr/bin/env bash
# Typecheck, test, build, boot a mock server on a free port and verify the API.
set -euo pipefail

cd "$(dirname "$0")/.."
: "${TEST_DATABASE_URL:?Set TEST_DATABASE_URL to a disposable PostgreSQL database}"
mkdir -p .tmp
SERVER_PID=""

cleanup() {
  if [[ -n "${SERVER_PID}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
}

trap cleanup EXIT

echo "==> typecheck"
npm run typecheck

echo "==> test"
npm test

echo "==> build"
npm run build

echo "==> demo:agent"
DATABASE_URL="${TEST_DATABASE_URL}" npm run demo:agent > .tmp/smoke-demo-agent.log 2>&1
grep -q "Second round" .tmp/smoke-demo-agent.log

PORT="$(node -e '
const net = require("node:net");
const server = net.createServer();
server.listen(0, "127.0.0.1", () => {
  console.log(server.address().port);
  server.close();
});
')"

echo "==> boot on port ${PORT}"
PORT="${PORT}" DATABASE_URL="${TEST_DATABASE_URL}" MOCK_MODE=true LOG_LEVEL=info POLL_SECRET=smoke-local-test \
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
curl -fsS "http://127.0.0.1:${PORT}/favicon.svg" > .tmp/smoke-favicon.svg
curl -fsS "http://127.0.0.1:${PORT}/favicon.ico" > .tmp/smoke-favicon.ico
curl -fsS "http://127.0.0.1:${PORT}/api/signals?limit=10" > .tmp/smoke-signals.json
curl -fsS "http://127.0.0.1:${PORT}/api/decisions?stage=final&limit=10" > .tmp/smoke-decisions.json
curl -fsS "http://127.0.0.1:${PORT}/api/weights" > .tmp/smoke-weights.json
curl -fsS -X POST -H "Content-Type: application/json" -H "Authorization: Bearer smoke-local-test" -d '{}' \
  "http://127.0.0.1:${PORT}/api/feedback/apply" > .tmp/smoke-feedback.json

node -e '
const fs = require("node:fs");
const health = JSON.parse(fs.readFileSync(".tmp/smoke-health.json", "utf8"));
const body = JSON.parse(fs.readFileSync(".tmp/smoke-signals.json", "utf8"));
const decisions = JSON.parse(fs.readFileSync(".tmp/smoke-decisions.json", "utf8"));
const weights = JSON.parse(fs.readFileSync(".tmp/smoke-weights.json", "utf8"));
const feedback = JSON.parse(fs.readFileSync(".tmp/smoke-feedback.json", "utf8"));
const favicon = fs.readFileSync(".tmp/smoke-favicon.svg", "utf8");
const faviconIco = fs.readFileSync(".tmp/smoke-favicon.ico", "utf8");
if (health.status !== "ok") throw new Error("healthz status is not ok");
if (health.mock_mode !== true) throw new Error("expected MOCK_MODE=true");
if (!favicon.includes("<svg")) throw new Error("favicon.svg is not an SVG");
if (!faviconIco.includes("<svg")) throw new Error("favicon.ico does not fall back to the SVG");
if (!Array.isArray(body.signals) || body.signals.length < 2) {
  throw new Error(`expected at least 2 seeded signals, got ${body.signals?.length ?? "none"}`);
}
const ids = new Set(body.signals.map((signal) => signal.event_id));
if (ids.size !== body.signals.length) throw new Error("duplicate signal ids in seed");
if (!Array.isArray(decisions.decisions) || decisions.decisions.length < 1) {
  throw new Error("expected at least one final agent decision");
}
if (!decisions.decisions.some((decision) => decision.action === "alert")) {
  throw new Error("expected an alert decision in the mock seed");
}
if (!Array.isArray(weights.weights) || weights.weights.length !== 7) {
  throw new Error(`expected 7 reason weights, got ${weights.weights?.length ?? "none"}`);
}
if (feedback.horizon !== 20) throw new Error("feedback endpoint returned the wrong horizon");
console.log(
  `healthz ok, mock_mode=true, signals=${body.signals.length}, ` +
  `decisions=${decisions.decisions.length}, weights=${weights.weights.length}, ` +
  `feedback_applied=${feedback.applied}`
);
'

kill "${SERVER_PID}" 2>/dev/null || true
wait "${SERVER_PID}" 2>/dev/null || true
SERVER_PID=""

echo "smoke ok"
