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

La status page è volutamente minima e read-only. La decisione di consegnare su
Telegram invece di costruire una PWA è documentata in
[`docs/02-scelte-tecniche.md`](docs/02-scelte-tecniche.md).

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

Verifica completa, con typecheck, test, build, avvio su una porta libera e curl:

```bash
bash scripts/smoke.sh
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
| GET | `/api/events` | stream SSE dei nuovi alert |

Le risposte non contengono token, URL di gateway o variabili d'ambiente.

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
| `PRICE_API_URL` | Yahoo chart | base API prezzi pubblica |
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
  agent/              loop, triage, notizie, decisione, pesi, modello
  connectors/         Pinecone, Exa, Telegram, comandi Telegram
  eval/               rendimenti a 1/5/20/60 giorni
  mock/               fixture deterministiche del demo
  web/                status page senza framework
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

## Licenza

MIT, Copyright (c) 2026 Alberto Minetti. Vedi [`LICENSE`](LICENSE).
