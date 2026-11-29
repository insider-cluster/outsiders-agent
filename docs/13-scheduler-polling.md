# Polling asincrono, Task Sprites e webhook Telegram

Questa pagina descrive il livello di trigger del deployment Sprite.

## Modello

```text
cron esterno / Telegram / admin
        │
        │ POST /internal/poll oppure /check_now
        ▼
AgentJobs
  ├── lock single-flight
  ├── Task Sprites (evita la pausa durante il lavoro)
  └── runPoll() in background
        │
        └── risposta 202 immediata
```

Il `setInterval` interno resta nel codice, ma viene disabilitato su Sprite con:

```env
SCHEDULER_ENABLED=false
```

Su Fly o in locale può restare attivo.

## Endpoint

### `POST /internal/poll`

Protetto da:

```text
Authorization: Bearer <POLL_SECRET>
```

Risposta:

```json
{
  "accepted": true,
  "run_id": "uuid",
  "reason": "started",
  "task_available": true
}
```

Status: `202 Accepted`.

Reason accettate:

```text
external
internal
```

Il body opzionale può essere:

```json
{ "reason": "internal" }
```

### `POST /internal/eval`

Stesso secret. Avvia in background:

```text
loop.evaluateRecent(EVAL_BATCH_SIZE)
```

Status: `202 Accepted`.

Serve a una Fly Scheduled Machine separata, futura, dedicata alla valutazione.

Con:

```env
EVAL_ON_POLL=false
```

il poll non valuta più i rendimenti. Li valuta solo questo endpoint.

### `POST /telegram/webhook`

Verifica:

```text
X-Telegram-Bot-Api-Secret-Token: <TELEGRAM_WEBHOOK_SECRET>
```

Poi passa l’update a `TelegramCommands.handleUpdate()` e risponde subito `200`.

## Comandi Telegram

Nuovi comandi:

| Comando | Effetto |
|---|---|
| `/check_now` | avvia un poll asincrono con reason `telegram` |

Il webhook non si gestisce da Telegram: è configurato da env e registrato
all'avvio.

## Task Sprites

Il Task Sprites non è un processo e non è uno scheduler. È un lease:

```text
POST   /v1/tasks
PUT    /v1/tasks/outsiders-agent
DELETE /v1/tasks/outsiders-agent
```

Viene creato prima di rispondere `202`, così lo Sprite non va in pausa mentre il poll gira. Viene rilasciato alla fine.

La scadenza predefinita è `5m`, rinnovata ogni 60 secondi se il job dura.

Fuori da uno Sprite `/.sprite/api.sock` non esiste: il Task è un no-op.

## Configurazione

```env
SCHEDULER_ENABLED=false
EVAL_ON_POLL=false
POLL_SECRET=<secret>
TELEGRAM_WEBHOOK_URL=https://<sprite-url>/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=<secret>

EDGAR_MAX_DOCUMENTS_PER_POLL=200
EDGAR_MAX_PAGES=10
EVAL_BATCH_SIZE=50
AGENT_TRIAGE_MAX_CANDIDATES=50
```

## Esempio cron esterno

```bash
curl -fsS -X POST "https://<sprite-url>/internal/poll" \
  -H "Authorization: Bearer $POLL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"reason":"external"}'
```

La risposta è immediata; il poll continua nello Sprite grazie al Task.

## Fly Scheduled Machine

La macchina schedulata che triggera il poll vive nell'app Fly
`outsiders-agent` e **non** esegue l'applicazione: è solo un client HTTP.

```text
nome:      poll-cron
image:     curlimages/curl:8.10.1
region:    fra
VM:        shared-cpu-1x, 256 MB
schedule:  hourly
env:       SPRITE_URL, POLL_SECRET
```

Comando:

```bash
curl -fsS -m 30 -X POST "$SPRITE_URL/internal/poll" \
  -H "Authorization: Bearer $POLL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"reason":"external"}'
```

### Una chiamata per ora

L'API accetta solo `hourly`, `daily`, `weekly` e `monthly`; una cron come
`*/10 * * * *` viene rifiutata:

```text
invalid schedule was set */10 * * * *
```

La macchina fa **una sola chiamata per ora** e si ferma subito dopo (circa 2
secondi di vita su 3600).

Il polling orario è sufficiente grazie alla paginazione del feed Atom: il
client legge 10 pagine da 100 voci, quindi fino a 1000 comunicazioni per giro.
Misurato sul feed reale: 1010 voci coprono 45 ore nel finesettimana; in un
giorno di Borsa EDGAR pubblica circa 4.600 filing, quindi 1000 voci valgono
grosso modo 2–5 ore. Un giro all'ora resta dentro la finestra, con margine.

Il solo rischio sono i picchi: se in un'ora vengono superate le 1000
comunicazioni, le più vecchie escono dalla finestra prima del giro successivo.
Per quello la macchina Telegram `/check_now` resta disponibile come trigger
manuale.

```bash
code=$(curl -sS -m 60 -o /dev/null -w '%{http_code}' -X POST "$SPRITE_URL/internal/poll" \
  -H "Authorization: Bearer $POLL_SECRET" \
  -H 'Content-Type: application/json' \
  -d '{"reason":"external"}' 2>/dev/null) || code="err"
echo "poll http=$code at $(date -u +%H:%M:%SZ)"
```

Il processo esce con `0`, la macchina si ferma e riparte all'ora successiva
(`restart policy: on-failure`).

### Creazione

```bash
fly machine run curlimages/curl:8.10.1 \
  -a outsiders-agent -r fra -n poll-cron \
  --schedule hourly \
  -e SPRITE_URL="https://<sprite-url>" \
  -e POLL_SECRET="<POLL_SECRET>" \
  --vm-memory 256 --vm-cpus 1 --vm-cpu-kind shared \
  --entrypoint /bin/sh \
  -- -c "$(cat poll-once.sh)"
```

`POLL_SECRET` e `SPRITE_URL` sono nella config della macchina: chi ha accesso
all'account Fly li può leggere. Se il secret va ruotato, va aggiornato sia nel
`.env` dello Sprite sia nella macchina.

### Verifica

```bash
fly machine list -a outsiders-agent
fly logs -a outsiders-agent --machine <id>
curl -sS "https://<sprite-url>/healthz" | jq '.jobs'
```

Il campo `jobs.last_reason` deve diventare `external` a ogni giro. La console
`/admin` mostra anche `jobs.last_poll_at_by_reason`, cioè l'ultimo poll per
sorgente: `external` (cron), `telegram` (`/check_now`) e `internal` (scheduler
nel processo).

## Webhook Telegram

Impostazione manuale equivalente:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<sprite-url>/telegram/webhook",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>",
    "allowed_updates": ["message"]
  }'
```

In pratica non serve: `TELEGRAM_WEBHOOK_URL` fa registrare il webhook all'avvio.

Verifica:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```

## Limiti

- Un solo job per processo: `poll` ed `eval` non girano insieme.
- Il lock è in-process; per più istanze serve un advisory lock Postgres.
- Con lo Sprite in pausa, il webhook Telegram lo sveglia; il long polling no.
- Il Task non crea lavoro: tiene solo acceso lo Sprite durante il lavoro.
- La macchina schedulata fa una chiamata per ora: con picchi oltre le 1000
  comunicazioni/ora il feed può scavalcare qualche filing.
- La Fly Scheduled Machine per eval non è ancora creata: l'endpoint è pronto.
