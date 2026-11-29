#!/bin/sh
# One poll call, executed by the Fly Scheduled Machine "poll-cron".
#
# It runs inside curlimages/curl, not inside the Sprite: its only job is to
# POST to /internal/poll and exit. Thanks to the Sprites Task, the Sprite stays
# awake until the poll finishes, even if the machine exits immediately.
#
# Required env (set in the Machine config, not in the repository):
#   SPRITE_URL   https://<sprite-url>
#   POLL_SECRET  the same value as the Sprite .env
#
# Exit 0 only on 2xx: with the "on-failure" restart policy, a network error or
# a 5xx makes the machine retry (max 3 attempts) instead of failing silently.

set -u

: "${SPRITE_URL:?SPRITE_URL is not set}"
: "${POLL_SECRET:?POLL_SECRET is not set}"

code=$(curl -sS -m 60 -o /dev/null -w '%{http_code}' \
  -X POST "$SPRITE_URL/internal/poll" \
  -H "Authorization: Bearer $POLL_SECRET" \
  -H 'Content-Type: application/json' \
  -d '{"reason":"external"}' 2>/dev/null) || code="err"

echo "poll http=$code at $(date -u +%H:%M:%SZ)"

case "$code" in
  2??) exit 0 ;;
  *) exit 1 ;;
esac
