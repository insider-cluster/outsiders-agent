# Outsiders Agent

Agent autonomo che legge le comunicazioni **SEC Form 4**, trasforma gli acquisti
degli insider in candidati, li sottopone a triage, cerca notizie, decide se
alertare o mettere in watchlist e pubblica solo gli alert su Telegram. Nasce per
**Hacksgiving 2026** e gira su uno **Sprite** di Fly.io.

Il repository funziona subito in **modalità mock**: nessuna credenziale, nessuna
chiamata di rete, due segnali di esempio già presenti. La modalità reale è
collegata ma inerte finché non si configurano le chiavi e i connettori.

## Cos'è

Outsiders è un prodotto di intelligence su dati pubblici SEC. L'agent:

1. legge i Form 4 depositati alla SEC, con User-Agent obbligatorio e rate limit;
2. normalizza solo acquisti e vendite di azioni ordinarie, ignorando opzioni e
   altri codici;
3. applica le regole di cluster e di singolo grande acquisto già usate dal
   correlator del progetto;
4. salva ogni evento come **candidato** e fa un triage: il modello, o un ranking
   deterministico, sceglie quali approfondire;
5. genera query di ricerca, usa Exa e filtra le notizie pertinenti;
6. decide **alert**, **watchlist** o **silenzio** con una guardia di confidenza e
   un fallback deterministico;
7. consegna solo gli alert su Telegram, con deduplica e split a 4096 caratteri;
8. misura il rendimento a 1, 5, 20 e 60 giorni rispetto a SPY e usa il risultato
   a 20 giorni per aggiornare, in modo trasparente e idempotente, i pesi delle
   motivazioni.

Le regole deterministiche continuano a decidere **se** un evento esiste. Il
livello agentico decide cosa approfondire, quali notizie usare, cosa alertare e
come aggiornare i pesi. Ogni output del modello è JSON validato con Zod; se il
modello manca o sbaglia, entra il fallback deterministico. Il dettaglio è in
[`docs/10-agente-decisionale.md`](docs/10-agente-decisionale.md).

La status page pubblica è volutamente minima e read-only. La console operativa
`/admin`, protetta da HTTP Basic, spiega perché un ciclo non ha prodotto trigger,
mostra i messaggi composti e permette di rieseguire la cattura su un intervallo
di date SEC. La decisione di consegnare su Telegram invece di costruire una PWA
è documentata in [`docs/02-scelte-tecniche.md`](docs/02-scelte-tecniche.md).

## Demo in due minuti

Requisiti: Node 24 o superiore. Nessuna chiave, nessun database esterno.

```bash
npm install
npm run demo       # due segnali finti e payload Telegram
npm run demo:agent # cinque candidati, triage, notizie, decisioni e pesi
npm run dev        # status page + API su http://localhost:3000
```

In un altro terminale:

```bash
curl http://localhost:3000/healthz
curl http://localhost:3000/api/signals
curl "http://localhost:3000/api/decisions?stage=final"
curl http://localhost:3000/api/weights
```

La status page mostra i segnali, le decisioni dell'agente, lo stato dei
connettori e si aggiorna in tempo reale via SSE su `/api/events`.

Per la console operativa imposta `ADMIN_USER` e `ADMIN_PASSWORD` nel `.env`, poi
apri `http://localhost:3000/admin`: il browser chiede le credenziali. Se
`ADMIN_PASSWORD` è vuota, `/admin` e `/api/admin/*` rispondono `503`.

Verifica completa, con typecheck, test, build, avvio su una porta libera e curl:

```bash
bash scripts/smoke.sh
```

## Setup

Tre percorsi: demo locale, deployment sullo Sprite, trigger orario su Fly.

### 1. Locale, modalità mock

Requisiti: Node 24 o superiore. Nessuna chiave, nessun database esterno.

```bash
node --version          # >= 24
npm ci
npm run typecheck
npm test
npm run dev             # http://localhost:3000
```

Non serve `.env`: `MOCK_MODE` vale `true` e nessun connettore viene chiamato.
Per provare la console `/admin` basta aggiungere `ADMIN_USER` e
`ADMIN_PASSWORD` al `.env`.

### 2. Reale sullo Sprite

La procedura completa è in [`docs/05-deploy-sprite.md`](docs/05-deploy-sprite.md).
Il minimo:

```bash
cp .env.example .env
chmod 600 .env
# MOCK_MODE=false, SEC_USER_AGENT, DATABASE_URL, chiavi dei connettori

npm run typecheck && npm test && npm run build
tar -czf /tmp/outsiders-agent.tgz \
  --exclude=.env --exclude=.git --exclude=node_modules \
  --exclude=dist --exclude=data .
sprite file push /tmp/outsiders-agent.tgz /home/sprite/outsiders-agent.tgz
sprite exec --no-stdin -- bash -c \
  'tar -xzf /home/sprite/outsiders-agent.tgz -C /home/sprite/outsiders-agent &&
   cd /home/sprite/outsiders-agent && npm ci && npm run build'
sprite exec --no-stdin -- sprite-env services restart outsiders-agent
```

Lo Sprite va in pausa fra un trigger e l'altro. Il processo resta acceso solo
durante il lavoro, grazie al Task API (`src/sprite/task-hold.ts`). Per questo lo
scheduler interno va spento e il poll arriva da fuori:

| Variabile | Valore | Perché |
|---|---|---|
| `SCHEDULER_ENABLED` | `false` | nessun `setInterval` interno |
| `EVAL_ON_POLL` | `false` | l'eval ha il suo endpoint |
| `POLL_SECRET` | segreto lungo | auth di `/internal/poll` e `/internal/eval` |
| `EDGAR_MAX_DOCUMENTS_PER_POLL` | `200` | documenti per giro |
| `EDGAR_MAX_PAGES` | `10` | pagine Atom, fino a 1000 voci |
| `EVAL_BATCH_SIZE` | `50` | segnali per eval |

`SCHEDULER_ENABLED=true` ha senso solo se l'app gira su una macchina sempre
accesa, non su uno Sprite che dorme.

### 3. Telegram

```env
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat id>
TELEGRAM_ALLOWED_CHAT_IDS=<chat id>
TELEGRAM_WEBHOOK_URL=https://<sprite-url>/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=<segreto>
```

Se `TELEGRAM_WEBHOOK_URL` è presente, all'avvio l'app registra il webhook e non
avvia il long polling. Il webhook tiene sveglio lo Sprite quando arriva un
comando. Comandi disponibili: `/status`, `/signals`, `/watchlist`,
`/decisions`, `/candidates`, `/weights`, `/config`, `/check_now`, `/ping`,
`/help`.

### 4. Trigger orario su Fly

L'app gira sullo Sprite, quindi il repository non contiene un `fly.toml` e non
si deploya con `fly deploy`: su Fly esiste solo la Machine `poll-cron`, un
client HTTP che chiama lo Sprite. La schedulazione è un campo della Machine e si
imposta via CLI o API.

Prerequisiti: `fly auth login` e l'app contenitore `outsiders-agent`
(`fly apps create outsiders-agent`, una volta sola). I due valori stanno nei
secret dell'app, non nella config della macchina: `POLL_SECRET` è l'unico
sensibile, `SPRITE_URL` è pubblico ma viaggia con lui. Dalla radice del
repository:

```bash
sprite exec --no-stdin -- bash -lc \
  'cd /home/sprite/outsiders-agent &&
   grep -E "^(POLL_SECRET|PUBLIC_BASE_URL)=" .env |
   sed "s|^PUBLIC_BASE_URL=|SPRITE_URL=|"' |
  fly secrets import -a outsiders-agent

fly machine run curlimages/curl:8.10.1 \
  -a outsiders-agent -r fra -n poll-cron \
  --schedule hourly \
  --vm-memory 256 --vm-cpus 1 --vm-cpu-kind shared \
  --entrypoint /bin/sh \
  -- -c "$(cat scripts/poll-once.sh)"
```

`scripts/poll-once.sh` è la sorgente unica del comando (POST su
`/internal/poll`, exit `0` solo su `2xx`). La macchina non resta accesa: gira
all'orario schedulato e si ferma subito dopo, con `config.env` vuoto: i due
valori arrivano dai secret a ogni avvio.

Procedura completa, rotazione del secret, modifica della schedule e verifica:
[`docs/13-scheduler-polling.md`](docs/13-scheduler-polling.md).

- Una chiamata per ora; la macchina vive pochi secondi e si ferma.
- Il body è opzionale: senza `reason` l'endpoint usa `external`.
- `hourly` è l'unica granularità utile: l'API rifiuta le cron tipo `*/10 * * * *`.
- `POLL_SECRET` e `SPRITE_URL` sono secret dell'app: `fly secrets list` mostra
  solo i digest e `fly secrets deploy` non si applica (nessuna macchina Fly
  Launch). Valgono dal primo avvio successivo della macchina.
- L'eval non è schedulata: `POST /internal/eval` è pronto per una seconda
  macchina `--schedule daily`.

Se in futuro l'app girasse su una macchina sempre accesa, impostare
`SCHEDULER_ENABLED="false"` nel `.env` per non pollare in parallelo allo
scheduler esterno.

### 5. Admin e CI

```env
ADMIN_USER=admin
ADMIN_PASSWORD=<almeno 8 caratteri>
```

Con `ADMIN_PASSWORD` vuota `/admin` e `/api/admin/*` rispondono `503`.
La console espone diagnosi, messaggi Telegram e replay storico.

La CI è in [`.github/workflows/ci.yml`](.github/workflows/ci.yml): su ogni push
su `main` e su ogni pull request esegue `npm ci`, typecheck, test e build, più
uno smoke test che avvia il server in mock su una porta libera.

### 6. Verifica

```bash
curl -sS https://<sprite-url>/healthz | jq '{status, jobs, prices, connectors}'
```

Controlli rapidi:

- `jobs.running` è `null` fuori da un ciclo;
- `jobs.last_reason` diventa `external` dopo un giro della macchina Fly;
- `prices.enabled` è `true` e `failures` resta basso;
- `connectors.*` sono `ready`;
- dopo un ciclo, `sprite exec --no-stdin -- curl -sS --unix-socket /.sprite/api.sock http://sprite/v1/tasks` restituisce `{"tasks":[]}`.

I log dell'app sono nel file, non in un comando dedicato:

```bash
sprite exec --no-stdin -- tail -n 100 /.sprite/logs/services/outsiders-agent.log
sprite exec --no-stdin -- tail -f /.sprite/logs/services/outsiders-agent.log
```

## Architettura

```text
SEC EDGAR
   │
   ▼
edgar/client.ts ──▶ edgar/form4.ts
                           │
                           ▼
                    rules/cluster.ts ─────────▶ candidates (pending)
                                                        │
                                                        ▼
                                                  agent/triage.ts
                                                   │    │     │
                                     agent/news.ts  │    │  agent/decision.ts
                                      (Exa + LLM)   │    │     (LLM/fallback)
                                                   ▼    ▼     ▼
                                              news_items  signals
                                                           │
                              ┌────────────────────────────┼───────────────┐
                              ▼                            ▼               ▼
                        Telegram (alert)            watchlist         silence
                              │                            │
                              └────────────┬───────────────┘
                                           ▼
                                    eval/returns.ts
                                           │
                                           ▼
                                   agent/weights.ts
                                           │
                                           ▼
                                    Hono / SSE / status page
```

Tutto vive in un solo processo Node: server HTTP, scheduler e agent loop. SQLite
su filesystem persistente dello Sprite conserva candidati, segnali, notizie,
decisioni, transazioni viste, consegne, valutazioni e pesi tra un risveglio e
l'altro. In produzione il database può essere Supabase Postgres: il backend
viene scelto da `DATABASE_URL` quando `MOCK_MODE=false`.

## Flusso di un segnale

1. Il poller EDGAR scarica i Form 4 nuovi.
2. Il parser produce record normalizzati di acquisto (`P`) e vendita (`S`).
3. Le regole calcolano cluster e grandi acquisti, con `event_id` deterministico.
4. Il candidato viene salvato in `candidates` con `base_score`, `weighted_score`,
   `reason_codes` e stato `pending`. Lo stato di correlazione non viene ancora
   toccato.
5. Il triage sceglie fino a `AGENT_TRIAGE_TOP_K` candidati. Gli altri passano a
   `rejected` e non vengono riproposti con lo stesso `event_id`.
6. Per ogni selezionato l'agente genera fino a tre query, cerca notizie con Exa,
   le filtra e salva quelle pertinenti in `news_items`.
7. La decisione finale produce `alert`, `watchlist` o `silence`. Un alert viene
   inserito in `signals`, consegnato su Telegram e valutato; una watchlist viene
   salvata e valutata come controfattuale ma non consegnata; un silence registra
   solo la decisione.
8. Ogni esito terminale aggiorna `correlation_state`, così la deduplica
   deterministica resta valida.
9. Le valutazioni a 20 giorni alimentano `weights` e `weight_history`. I pesi
   cambiano il ranking futuro dei candidati, non la detection.

## Regole

I valori di default coincidono con il correlator esistente.

| Regola | Default | Significato |
|---|---|---|
| `CLUSTER_MIN_INSIDERS` | 2 | insider distinti nella finestra |
| `CLUSTER_DAYS` | 5 | giorni della finestra, estremi inclusi |
| `MIN_BUY_CLUSTER` | 10.000 USD | almeno un acquisto sopra soglia per insider |
| `MIN_TOTAL` | 500.000 USD | totale del cluster |
| `BIG_TRADE` | 1.000.000 USD | soglia del singolo acquisto |
| `STAKE_JUMP_PCT` | 25% | crescita della quota personale |
| `EXPIRE_DAYS` | 10 | scadenza dello stato di deduplica |
| `SINGLE_BIG_ENABLED` | true | abilita la regola del singolo acquisto |

Il singolo grande acquisto richiede la soglia economica e almeno una tra: primo
acquisto da 12 mesi, quota personale aumentata di almeno il 25%, acquisto del
vertice aziendale (CEO, CFO, presidente, chair). Il dettaglio completo, incluso
il calcolo dello score, è in [`docs/03-segnali-sec.md`](docs/03-segnali-sec.md).

## API

| Metodo | Path | Descrizione |
|---|---|---|
| GET | `/` | status page read-only |
| GET | `/healthz` | stato, contatori, connettori, scheduler |
| GET | `/api/signals?limit=50&ticker=ACMR` | segnali pubblicati (alert e watchlist) |
| GET | `/api/signals/:id` | segnale e valutazioni |
| GET | `/api/decisions?limit=50&action=alert&stage=final` | audit delle decisioni |
| GET | `/api/weights` | pesi delle motivazioni, campioni e aggiornamento |
| POST | `/api/feedback/apply` | applica il feedback dei rendimenti, body `{"horizon":20}` opzionale |
| POST | `/internal/poll` | avvia un poll asincrono, `202`, secret `POLL_SECRET` |
| POST | `/internal/eval` | avvia una eval asincrona, `202`, secret `POLL_SECRET` |
| POST | `/telegram/webhook` | webhook Telegram con secret header |
| GET | `/api/events` | stream SSE dei nuovi alert |
| GET | `/admin` | console operativa, HTTP Basic (`ADMIN_USER` / `ADMIN_PASSWORD`) |
| GET | `/api/admin/overview` | diagnosi del silenzio, contatori, ultimo poll, connettori e soglie |
| GET | `/api/admin/messages?limit=50` | messaggi Telegram composti, stato per chunk ed errori |
| GET | `/api/admin/purchases?q=acme&limit=100` | acquisti recenti con ricerca full-text |
| GET | `/api/admin/candidates?status=pending` | candidati con punteggi e motivazioni |
| POST | `/api/admin/capture` | avvia il replay, body `{"from":"2026-10-01","to":"2026-10-31","max_documents_per_day":200,"force":false,"deliver":false}` |
| GET | `/api/admin/capture` | stato e progresso del replay |
| POST | `/api/admin/capture/cancel` | richiede l'annullamento del replay |

Le risposte non contengono token, URL di gateway o variabili d'ambiente.

## Console operativa

`/admin` risponde a tre domande:

1. **Perché non è scattato nulla?** La sezione diagnosi incrocia modalità,
   scheduler, ultimo errore, acquisti letti, regole, candidati in attesa o
   scartati, connettori e consegne. Ogni voce ha un rimedio concreto. Il pannello
   **Ultimi poll** separa `external` (cron/Fly), `telegram` (`/check_now`) e lo
   scheduler interno. **Acquisti recenti** è paginato a 10 righe e ha una ricerca
   full-text su ticker, insider, ruolo, emittente e accession.
2. **Quali messaggi sono usciti?** Ogni segnale mostra il testo Telegram
   composto, lo stato per chunk, il `message_id` e l'eventuale errore.
3. **Posso ricatturare un periodo?** Il replay usa l'indice giornaliero EDGAR:
   si scelgono data iniziale, data finale e limite di documenti al giorno. Il
   default resta 200 documenti/giorno, ma il tetto è 5.000: un giorno recente ha
   circa 1.300-1.400 Form 4. Per default non invia nulla su Telegram e salta i
   filing già visti; `force` ignora il dedup dell'intervallo, `deliver` abilita
   l'invio. Lo stato viene salvato dopo ogni giorno: se il servizio si riavvia,
   la cattura torna `interrotta` e si riprende dal giorno successivo con il
   pulsante **Riprendi**. Per tutta la durata viene tenuto un lease del Task API
   (`outsiders-agent-capture`), così lo Sprite non va in pausa nemmeno chiudendo
   la tab.

Le credenziali stanno nel `.env` dello Sprite, con permessi `600` e mai
committato:

```bash
chmod 600 .env
# ADMIN_USER=admin
# ADMIN_PASSWORD=<almeno 8 caratteri>
```

Il replay tiene il lock dello scheduler per tutta la durata, aggiorna la
progress bar giorno per giorno e può essere annullato tra un giorno e l'altro.
Usa `force` con cautela: i segnali restano idempotenti per `event_id`, ma il
replay può creare candidati su dati storici usando anche acquisti successivi già
presenti nel database.

## Configurazione

Copia `.env.example` in `.env` solo per la modalità reale. In mock mode il file
non serve.

| Variabile | Default | Note |
|---|---|---|
| `MOCK_MODE` | `true` | nessuna rete, fixture locali |
| `PORT` | `3000` | porta HTTP |
| `DB_PATH` | `./data/outsiders.db` | SQLite; `:memory:` nei test |
| `DATABASE_URL` | vuoto | Postgres/Supabase; usato con `MOCK_MODE=false` |
| `SEC_USER_AGENT` | vuoto | obbligatorio fuori mock, nome e email reali |
| `EDGAR_MAX_RPS` | `8` | massimo 10, limite SEC |
| `POLL_INTERVAL_SECONDS` | `120` | scheduler reale |
| `SPRITES_GATEWAY_URL` | gateway Sprites | base dei connettori |
| `PINECONE_CONNECTION_ID` | vuoto | memoria segnali simili via gateway |
| `PINECONE_API_KEY` | vuoto | alternativa diretta: API key Pinecone |
| `PINECONE_HOST` | vuoto | host dell'indice Pinecone diretto |
| `EXA_CONNECTION_ID` | vuoto | notizie via gateway |
| `EXA_API_KEY` | vuoto | notizie con chiave diretta |
| `OLLAMA_CONNECTION_ID` | vuoto | modello di spiegazione |
| `TELEGRAM_BOT_TOKEN` | vuoto | alternativa al gateway |
| `TELEGRAM_GATEWAY_URL` | vuoto | endpoint `sendMessage` via gateway |
| `TELEGRAM_CHAT_ID` | vuoto | canale o chat di destinazione |
| `TELEGRAM_ALLOWED_CHAT_IDS` | vuoto | allowlist comandi; vuoto = solo `TELEGRAM_CHAT_ID` |
| `TELEGRAM_WEBHOOK_SECRET` | vuoto | secret header del webhook Telegram |
| `TELEGRAM_WEBHOOK_URL` | vuoto | URL completo registrato all'avvio; attiva il webhook |
| `SCHEDULER_ENABLED` | `true` | setInterval interno; `false` su Sprite con cron esterno |
| `EVAL_ON_POLL` | `true` | `false` per eval solo via `/internal/eval` |
| `POLL_SECRET` | vuoto | secret per `/internal/poll` e `/internal/eval` |
| `PUBLIC_BASE_URL` | vuoto | base URL pubblico del deployment |
| `EDGAR_MAX_DOCUMENTS_PER_POLL` | `100` | documenti per poll |
| `EDGAR_MAX_PAGES` | `10` | pagine Atom per poll |
| `EVAL_BATCH_SIZE` | `50` | eval per job |
| `PRICE_API_URL` | Yahoo chart | base API prezzi pubblica |
| `PRICE_ENRICH_ENABLED` | `true` | change1m per `DROP_PCT`; off = nessuna chiamata |
| `PRICE_TIMEOUT_MS` | `8000` | timeout per singola richiesta prezzi |
| `PRICE_CACHE_TTL_SECONDS` | `900` | cache dei prezzi per ticker |
| `PRICE_LOOKBACK_DAYS` | `45` | giorni di storico per il calo a un mese |
| `AGENT_ENABLED` | `true` | triage e decisione; `false` ripristina il legacy |
| `AGENT_TRIAGE_TOP_K` | `5` | candidati approfonditi per ciclo |
| `AGENT_TRIAGE_MAX_CANDIDATES` | `20` | candidati passati al modello |
| `AGENT_MIN_SCORE` | `45` | soglia del fallback di triage |
| `AGENT_ALERT_MIN_CONFIDENCE` | `65` | sotto soglia un alert diventa watchlist |
| `AGENT_WATCHLIST_MIN_CONFIDENCE` | `40` | sotto soglia tutto diventa silence |
| `AGENT_FEEDBACK_ENABLED` | `true` | apprendimento dai rendimenti |
| `AGENT_FEEDBACK_HORIZON` | `20` | orizzonte del feedback |
| `AGENT_FEEDBACK_MIN_SAMPLES` | 1 mock / 5 reale | campioni minimi per cambiare il ranking |
| `AGENT_LEARNING_RATE` | `0.05` | ampiezza dell'aggiornamento |
| `AGENT_WEIGHT_MIN` | `0.5` | clamp inferiore |
| `AGENT_WEIGHT_MAX` | `2.0` | clamp superiore |
| `ADMIN_USER` | `admin` | utente HTTP Basic per `/admin` |
| `ADMIN_PASSWORD` | vuoto | password admin; vuoto disabilita `/admin` |
| `ADMIN_CAPTURE_MAX_DAYS` | `92` | giorni massimi per un replay |
| `ADMIN_CAPTURE_MAX_DOCUMENTS_PER_DAY` | `200` | Form 4 massimi estratti per giorno |

La validazione è fatta con Zod all'avvio. Se manca un valore obbligatorio il
processo termina subito con un messaggio che indica la variabile e il rimedio.

## Comandi

| Comando | Cosa fa |
|---|---|
| `npm run dev` | avvia il server in watch mode, mock di default |
| `npm run build` | compila TypeScript in `dist/` |
| `npm start` | esegue il build compilato |
| `npm test` | test con `node:test`, nessuna rete |
| `npm run typecheck` | TypeScript strict, nessun emit |
| `npm run smoke` | typecheck, test, build, demo:agent, boot e curl |
| `npm run demo` | due segnali finti e payload Telegram |
| `npm run demo:agent` | cinque candidati, triage, notizie, decisioni e pesi |

## Struttura

```text
src/
  main.ts             avvio: config, db, connettori, server, scheduler
  config.ts           env validato con Zod, mock di default
  server.ts           Hono, health, API, SSE, adapter node:http
  db.ts               node:sqlite: signals, purchases, deliveries, evals
  db-pg.ts            backend Supabase Postgres
  db-factory.ts       scelta SQLite/Postgres
  db-interface.ts     contratto comune AgentDb
  edgar/              client EDGAR e parser Form 4
  rules/              tipi e regole cluster/singolo
  agent/              loop, triage, notizie, decisione, pesi, modello, jobs
  market/             arricchimento prezzi Yahoo per change1m
  sprite/             Task API hold
  admin/              diagnosi del silenzio e job di cattura storica
  connectors/         Pinecone, Exa, Telegram, comandi Telegram
  eval/               rendimenti a 1/5/20/60 giorni
  mock/               fixture deterministiche del demo
  web/                status page e console admin senza framework
public/               favicon e asset statici
test/                 regole e parser, con fixture XML
scripts/              smoke e demo
docs/                 documentazione italiana
```

## Stato e limiti

Il progetto è uno scaffold funzionante, non un prodotto completo. In mock mode
tutto il percorso gira davvero, dalla regola alla consegna simulata, passando da
triage, notizie, decisione e pesi. In produzione il database può essere Supabase
Postgres, mentre mock e test usano SQLite. Restano da verificare i path esatti
del connettore Pinecone, il polling EDGAR su un periodo lungo e le valutazioni
quando i giorni di Borsa sono sufficienti. I pesi sono euristici e possono
soffrire di overfitting con pochi campioni. L'elenco puntuale è in
[`docs/07-roadmap.md`](docs/07-roadmap.md).

Nessun consiglio finanziario: i segnali descrivono dati pubblici SEC.

## Documentazione

- [Architettura](docs/01-architettura.md)
- [Scelte tecniche](docs/02-scelte-tecniche.md)
- [Segnali SEC](docs/03-segnali-sec.md)
- [Connettori Sprites](docs/04-connettori-sprites.md)
- [Deploy su Sprite](docs/05-deploy-sprite.md)
- [Sottomissione Hacksgiving](docs/06-hackathon-sottomissione.md)
- [Roadmap](docs/07-roadmap.md)
- [Sicurezza e riservatezza](docs/08-sicurezza-e-riservatezza.md)
- [Demo script](docs/09-demo-script.md)
- [Agente decisionale](docs/10-agente-decisionale.md)
- [Database Supabase](docs/11-supabase.md)
- [Comandi Telegram](docs/12-comandi-telegram.md)
- [Polling, Task e webhook](docs/13-scheduler-polling.md)

## Licenza

MIT, Copyright (c) 2026 Alberto Minetti. Vedi [`LICENSE`](LICENSE).
