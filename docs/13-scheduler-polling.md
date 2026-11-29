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

I task usati dall'app sono tre, con nomi distinti:

| Task | Chi lo prende | Scadenza |
|---|---|---|
| `outsiders-agent-job` | poll/eval (`AgentJobs`) | 5m, rinnovato ogni 60s |
| `outsiders-agent-capture` | backfill `/admin` | 1h, rinnovato ogni 60s |
| `outsiders-agent-command` | comandi Telegram | 2m |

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

Il comando è in [`scripts/poll-once.sh`](../scripts/poll-once.sh), la stessa
sorgente usata per creare la Machine: fa `POST /internal/poll` con
`reason: "external"`, stampa il codice HTTP e non restituisce il body.

Su `2xx` il processo esce con `0`, la macchina si ferma e riparte all'ora
successiva. Su errore di rete o risposta diversa da `2xx` esce con `1` e la
`restart policy: on-failure` (max 3 tentativi) la fa riprovare: i poll sono
idempotenti e single-flight, quindi un retry non duplica lavoro.

### Creazione

Il repository non contiene un `fly.toml`: l'app Fly serve solo a ospitare la
macchina client, non a deployare l'applicazione. La ricetta completa è questa,
eseguita dalla radice del repository.

1. Autenticazione e app contenitore (una volta sola):

```bash
fly auth login
fly apps create outsiders-agent   # salta se l'app esiste già: fly apps list
```

`outsiders-agent` non ha né release né volume: se comparisse una Machine con
l'immagine dell'applicazione, sarebbe un deploy per errore, non questa
procedura.

2. Secret dell'app, letti dallo Sprite e mai stampati a schermo:

```bash
sprite exec --no-stdin -- bash -lc \
  'cd /home/sprite/outsiders-agent &&
   grep -E "^(POLL_SECRET|PUBLIC_BASE_URL)=" .env |
   sed "s|^PUBLIC_BASE_URL=|SPRITE_URL=|"' |
  fly secrets import -a outsiders-agent
```

`POLL_SECRET` è l'unico materiale sensibile; `SPRITE_URL` è pubblico
(`sprite info` → `Auth: public`) ma sta nei secret come l'altro, così la
config della macchina resta vuota. `fly secrets list -a outsiders-agent` mostra
soltanto i digest: i valori non si possono rileggere.

Su questa app `fly secrets deploy` risponde `no machines available to deploy`,
perché non esiste una macchina Fly Launch. Non serve: i secret vengono iniettati
all'avvio della macchina successiva, e la verifica del punto 4 lo dimostra.

3. Creazione della Machine schedulata, senza `-e`:

```bash
fly machine run curlimages/curl:8.10.1 \
  -a outsiders-agent -r fra -n poll-cron \
  --schedule hourly \
  --vm-memory 256 --vm-cpus 1 --vm-cpu-kind shared \
  --entrypoint /bin/sh \
  -- -c "$(cat scripts/poll-once.sh)"
```

`scripts/poll-once.sh` è la sorgente unica del comando: se cambia lo script, la
macchina va ricreata (o va aggiornata la sua `cmd` con `fly machine update`).
La Machine attuale esegue questo file, ha `config.env` vuoto e prende
`SPRITE_URL` e `POLL_SECRET` dai secret dell'app a ogni avvio.

La macchina non resta accesa: esegue lo script, esce e si ferma, e riparte
all'orario schedulato. La config che ne risulta è quella oggi in produzione:
`restart policy: on-failure` con `max_retries: 3`, guest `shared` 1 CPU /
256 MB, `schedule: hourly`, nessun servizio HTTP, nessuna variabile in `env`.
Un eventuale giro immediato alla creazione è innocuo: il poll è single-flight.
Per forzare un giro c'è `/check_now` su Telegram o `POST /internal/poll` a mano.

4. Verifica che la schedule sia registrata e che i secret arrivino:

```bash
fly machine list -a outsiders-agent   # colonna SCHEDULE = hourly
fly machine status <machine-id> -a outsiders-agent   # [env] deve essere vuoto
fly logs -a outsiders-agent --machine <id> | grep "poll http"
```

Con `config.env` vuoto, un log `poll http=202` prova che `SPRITE_URL` e
`POLL_SECRET` sono stati iniettati dai secret: senza di loro lo script esce
subito con `SPRITE_URL is not set`.

Il dettaglio dei log e del campo `jobs.last_reason` è in [Verifica](#verifica).

### Modifiche e rotazione

```bash
# cambio di orario
fly machine update <machine-id> -a outsiders-agent --schedule daily

# rimozione
fly machine destroy <machine-id> -a outsiders-agent
```

`SPRITE_URL` e `POLL_SECRET` sono secret dell'app, non `env` della macchina:
la config della macchina non li espone e `fly secrets list` mostra solo digest.
Restano leggibili da chi può eseguire un processo dentro una macchina dell'app.

Quando `POLL_SECRET` ruota va aggiornato in due posti, altrimenti la macchina
riceve `401` e il poll esterno si ferma:

```bash
# 1. Sprite: nuovo valore nel .env (chmod 600), poi riavvio del servizio
sprite-env services restart outsiders-agent

# 2. app Fly: sovrascrive il secret, senza toccare la macchina
fly secrets set POLL_SECRET="<nuovo-valore>" -a outsiders-agent
```

Il secret nuovo vale dal primo avvio successivo della macchina: nessun
`fly secrets deploy` (fallisce con `no machines available to deploy`) e nessun
`--env` sulla macchina.

Una macchina per l'eval giornaliera si crea con lo stesso comando, cambiando
nome, `--schedule daily` e lo script in `curl -X POST "$SPRITE_URL/internal/eval"`.

### Verifica

```bash
fly machine list -a outsiders-agent
fly logs -a outsiders-agent --machine <id>
curl -sS "https://<sprite-url>/healthz" | jq '.jobs'
```

Il campo `jobs.last_reason` deve diventare `external` a ogni giro. Va letto
subito dopo un'esecuzione: `jobs` è stato in memoria, quindi un riavvio del
servizio sullo Sprite lo azzera (i conteggi in `db` restano). La console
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
