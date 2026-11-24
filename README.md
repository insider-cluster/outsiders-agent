# Outsiders Agent

Agent autonomo che legge le comunicazioni **SEC Form 4**, riconosce gli acquisti
coordinati degli insider, spiega il segnale e lo pubblica su Telegram. Nasce per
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
4. spiega il segnale con un modello opzionale, arricchito da notizie;
5. consegna su Telegram con deduplica e split a 4096 caratteri;
6. misura il rendimento a 1, 5, 20 e 60 giorni di Borsa rispetto a SPY.

La status page è volutamente minima e read-only. La decisione di consegnare su
Telegram invece di costruire una PWA è documentata in
[`docs/02-scelte-tecniche.md`](docs/02-scelte-tecniche.md).

## Demo in due minuti

Requisiti: Node 24 o superiore. Nessuna chiave, nessun database esterno.

```bash
npm install
npm run demo     # crea due segnali finti e stampa il payload Telegram
npm run dev      # status page + API su http://localhost:3000
```

In un altro terminale:

```bash
curl http://localhost:3000/healthz
curl http://localhost:3000/api/signals
```

La status page mostra i due segnali, lo stato dei connettori e si aggiorna in
tempo reale via SSE su `/api/events`.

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
                    rules/cluster.ts ─────────▶ SQLite (node:sqlite)
                           │                         │
                           ▼                         │
                    agent/loop.ts ◀──────────────────┘
                     │       │       │
          Pinecone   │   Exa │       │ Telegram
          (memoria)  │ (news)│       │ (consegna)
                     ▼       ▼       ▼
                 agent/llm.ts    connectors/telegram.ts
                     │
                     ▼
              eval/returns.ts ──▶ evals (1/5/20/60 giorni vs SPY)
                     │
                     ▼
              Hono / SSE / status page
```

Tutto vive in un solo processo Node: server HTTP, scheduler e agent loop. SQLite
su filesystem persistente dello Sprite conserva segnali, transazioni viste,
consegne e valutazioni tra un risveglio e l'altro.

## Flusso di un segnale

1. Il poller EDGAR scarica i Form 4 nuovi.
2. Il parser produce record normalizzati di acquisto (`P`) e vendita (`S`).
3. Le regole calcolano cluster e grandi acquisti, con `event_id` deterministico.
4. Lo stato di correlazione sopprime i duplicati e ammette una ripubblicazione
   quando si aggiunge un insider o dopo la scadenza.
5. Pinecone cerca segnali simili, Exa cerca notizie, il modello scrive una
   spiegazione breve. Ogni passaggio è opzionale.
6. Il segnale viene salvato, pubblicato sulla status page e consegnato su
   Telegram.
7. La valutazione confronta il titolo con SPY a 1, 5, 20 e 60 giorni di Borsa.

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
| GET | `/api/signals?limit=50&ticker=ACMR` | segnali pubblicati |
| GET | `/api/signals/:id` | segnale e valutazioni |
| GET | `/api/events` | stream SSE dei nuovi segnali |

Le risposte non contengono token, URL di gateway o variabili d'ambiente.

## Configurazione

Copia `.env.example` in `.env` solo per la modalità reale. In mock mode il file
non serve.

| Variabile | Default | Note |
|---|---|---|
| `MOCK_MODE` | `true` | nessuna rete, fixture locali |
| `PORT` | `3000` | porta HTTP |
| `DB_PATH` | `./data/outsiders.db` | SQLite; `:memory:` nei test |
| `SEC_USER_AGENT` | vuoto | obbligatorio fuori mock, nome e email reali |
| `EDGAR_MAX_RPS` | `8` | massimo 10, limite SEC |
| `POLL_INTERVAL_SECONDS` | `120` | scheduler reale |
| `SPRITES_GATEWAY_URL` | gateway Sprites | base dei connettori |
| `PINECONE_CONNECTION_ID` | vuoto | memoria segnali simili |
| `EXA_CONNECTION_ID` | vuoto | notizie |
| `OLLAMA_CONNECTION_ID` | vuoto | modello di spiegazione |
| `TELEGRAM_BOT_TOKEN` | vuoto | alternativa al gateway |
| `TELEGRAM_GATEWAY_URL` | vuoto | endpoint `sendMessage` via gateway |
| `TELEGRAM_CHAT_ID` | vuoto | canale o chat di destinazione |
| `PRICE_API_URL` | Yahoo chart | base API prezzi pubblica |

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
| `npm run smoke` | typecheck, test, build, boot e curl |
| `npm run demo` | due segnali finti e payload Telegram |

## Struttura

```text
src/
  main.ts             avvio: config, db, connettori, server, scheduler
  config.ts           env validato con Zod, mock di default
  server.ts           Hono, health, API, SSE, adapter node:http
  db.ts               node:sqlite: signals, purchases, deliveries, evals
  edgar/              client EDGAR e parser Form 4
  rules/              tipi e regole cluster/singolo
  agent/              loop, modello, prompt
  connectors/         Pinecone, Exa, Telegram
  eval/               rendimenti a 1/5/20/60 giorni
  mock/               fixture deterministiche del demo
  web/                status page senza framework
test/                 regole e parser, con fixture XML
scripts/              smoke e demo
docs/                 documentazione italiana
```

## Stato e limiti

Il progetto è uno scaffold funzionante, non un prodotto completo. In mock mode
tutto il percorso gira davvero, dalla regola alla consegna simulata. In reale
restano da verificare i path esatti del connettore Pinecone, il polling EDGAR su
un periodo lungo e le valutazioni quando i giorni di Borsa sono sufficienti.
L'elenco puntuale è in [`docs/07-roadmap.md`](docs/07-roadmap.md).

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

## Licenza

MIT, Copyright (c) 2026 Alberto Minetti. Vedi [`LICENSE`](LICENSE).
