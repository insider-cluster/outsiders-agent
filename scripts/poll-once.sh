#!/bin/sh
# Una chiamata di poll, eseguita dalla Fly Scheduled Machine "poll-cron".
#
# Gira dentro curlimages/curl, non dentro lo Sprite: l'unico compito è fare
# POST su /internal/poll e uscire. Grazie al Task Sprites lo Sprite resta
# acceso finché il poll non ha finito, anche se la macchina esce subito.
#
# Env richieste (impostate nella config della Machine, non nel repository):
#   SPRITE_URL   https://<sprite-url>
#   POLL_SECRET  lo stesso valore del .env dello Sprite
#
# Exit 0 solo su 2xx: con restart policy "on-failure" un errore di rete o un
# 5xx fa riprovare la macchina (max 3 tentativi) invece di passare in silenzio.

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
