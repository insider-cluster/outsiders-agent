# Architettura

## Obiettivo

Outsiders Agent è un agente personale che trasforma le comunicazioni SEC Form 4
in segnali leggibili e misurabili. Deve vivere su uno Sprite, quindi su una
macchina Linux persistente ma non sempre accesa, e deve poter essere dimostrato
senza credenziali.

Due requisiti guidano l'architettura:

- **un solo processo**: server HTTP, agent loop e scheduler condividono lo stesso
  runtime Node 24 e lo stesso file SQLite;
- **degrado controllato**: ogni dipendenza esterna è opzionale e ha uno stato
  esplicito, visibile in `/healthz`.

## Vista d'insieme

```text
                    ┌─────────────────────────────────────┐
                    │            Node 24 process          │
                    │                                     │
 SEC EDGAR ───────▶ │ edgar/client.ts                     │
 (Atom + index)     │      │                              │
                    │      ▼                              │
                    │ edgar/form4.ts                      │
                    │      │                              │
                    │      ▼                              │
                    │ rules/cluster.ts ──▶ candidates        │
                    │      │                    │             │
                    │      ▼                    ▼             │
                    │ agent/loop.ts ──▶ agent/triage.ts       │
                    │   │       │            │                │
                    │   │       │            ▼                │
                    │   │       │      agent/news.ts          │
                    │   │       │       (Exa + LLM)           │
                    │   │       │            │                │
                    │   │       │            ▼                │
                    │   │       │      agent/decision.ts      │
                    │   │       │            │                │
                    │   │       └──▶ Telegram (solo alert)    │
                    │   └──────────────▶ Pinecone             │
                    │      │                                  │
                    │      ▼                                  │
                    │ eval/returns.ts ──▶ agent/weights.ts    │
                    │      │                                  │
                    │      ▼                                  │
                    │ Hono: /, /admin, /healthz, /api/*, SSE  │
                    └─────────────────────────────────────┘
                                      │
                                      ▼
                              https://<sprite-url>
```

## Moduli

| Modulo | Responsabilità |
|---|---|
| `main.ts` | composizione: config, database, connettori, server, scheduler, shutdown |
| `config.ts` | lettura e validazione dell'ambiente con Zod |
| `server.ts` | app Hono, API JSON, status page, console admin, SSE, adapter `node:http` |
| `db.ts` | schema e query SQLite con `node:sqlite` |
| `db-pg.ts` | schema e query Supabase Postgres con `pg` |
| `db-factory.ts` | scelta del backend SQLite/Postgres |
| `edgar/client.ts` | feed Atom, indice giornaliero, rate limit, retry |
| `edgar/form4.ts` | parsing XML Form 4 e normalizzazione |
| `rules/cluster.ts` | regole deterministiche, score, `event_id` |
| `agent/loop.ts` | pipeline, retry, scheduler, valutazioni |
| `agent/triage.ts` | triage dei candidati e orchestrazione della decisione |
| `agent/news.ts` | query planning, filtro notizie e fallback keyword |
| `agent/decision.ts` | alert/watchlist/silence, guardia di confidenza |
| `agent/weights.ts` | pesi dei reason code e feedback dei rendimenti |
| `agent/llm.ts` | client OpenAI-compatible, Ollama e mock, JSON validato |
| `agent/prompt.ts` | prompt di sistema e utente |
| `connectors/*` | capacità esterne con stato `ready`, `mock`, `disabled` |
| `eval/returns.ts` | rendimenti a 1, 5, 20, 60 giorni contro SPY |
| `mock/seed.ts` | due scenari fittizi per `npm run demo` |
| `demo-agent.ts` | demo offline del flusso decisionale |

## Ciclo di vita

1. `loadConfig()` valida l'ambiente. Se `MOCK_MODE=false` e manca un User-Agent
   SEC valido, il processo termina prima di aprire il database.
2. Si apre SQLite. Lo schema è idempotente e viene creato al primo avvio.
3. Si costruiscono i connettori. Ognuno registra una riga di log con il motivo
   per cui è attivo o disattivato.
4. In mock mode, se il database è vuoto, `seedDemo()` inserisce le fixture e
   passa dal loop reale: candidati, triage con mock LLM, notizie, decisione,
   consegna simulata. In questo modo `/api/signals` e `/api/decisions` sono
   popolati prima che la porta HTTP sia aperta.
5. Si avvia il server su `0.0.0.0:PORT`.
6. In modalità reale parte lo scheduler EDGAR. In mock mode resta spento.
7. Su `SIGINT` o `SIGTERM` si fermano scheduler e server, poi si chiude SQLite.

## Modello dati

| Tabella | Contenuto |
|---|---|
| `purchases` | righe Form 4 normalizzate, necessarie per le finestre |
| `signals` | payload JSON del segnale, più colonne per query e ordinamento |
| `seen_filings` | deduplica per accession, a livello di documento |
| `deliveries` | stato per chunk Telegram, così un retry riprende |
| `evals` | rendimento per orizzonte e evento |
| `correlation_state` | ultimo conteggio, scadenza e ultimo evento per chiave |
| `candidates` | candidati persistenti con score e stato di triage |
| `news_items` | notizie selezionate, dedupe per evento e URL |
| `agent_decisions` | audit per stage: triage, news, final |
| `weights` | peso, campioni e aggiornamento per reason code |
| `weight_history` | storico di ogni aggiornamento del peso |
| `feedback_applied` | coppie `(event_id, horizon)` già applicate |

`purchases` non era nell'elenco minimo della traccia, ma è indispensabile per
riprodurre la semantica del correlator: un cluster si calcola su tutte le
operazioni della finestra, non solo sul batch appena scaricato.

In produzione lo stesso schema vive su Supabase Postgres (`src/db-pg.ts`), con
`DATABASE_URL`; mock e test restano su SQLite. Il dettaglio è in
[`11-supabase.md`](11-supabase.md).

Gli indici coprono le query reali: emittente e data per la finestra, owner per il
"primo acquisto da 12 mesi", data di generazione per la lista segnali.

## Idempotenza

L'agent può essere riavviato in qualsiasi momento. Le protezioni sono:

- **accession viste**: un documento già processato non viene rianalizzato;
- **`event_id` deterministico**: lo stesso cluster produce lo stesso hash;
- **`INSERT OR IGNORE`** su `candidates` e `signals`: un retry non crea doppioni;
- **stato del candidato**: `rejected`, `alert`, `watchlist` e `silence` sono
  terminali e lo stesso `event_id` non viene riproposto;
- **stato di correlazione**: aggiornato solo alla decisione terminale;
- **consegna per chunk**: Telegram riparte dal primo frammento non inviato;
- **`feedback_applied`**: la stessa coppia `(event_id, horizon)` non aggiorna i
  pesi due volte.

L'`event_id` del cluster è calcolato da membri ordinati, ticker e finestra. Non
dipende dal totale, dall'accession o dall'ora di esecuzione. Il singolo acquisto
usa ticker, owner e data di negoziazione.

## Perché un solo processo

Lo Sprite è una macchina persistente ma può andare in pausa. Un solo processo
semplifica:

- la coerenza tra stato di correlazione, segnale e consegna;
- il deploy, un comando e un file di log;
- il demo, che non richiede database o broker esterni;
- il costo, perché non ci sono servizi sempre accesi.

Il limite è che non si scala orizzontalmente. Per il volume attuale, un Form 4
ogni pochi minuti e un canale Telegram, non è un problema. Se il prodotto
crescesse, il primo passo sarebbe separare il poller dal server e spostare
SQLite su Postgres, non aggiungere un orchestratore.

## Scheduler e concorrenza

Il loop ha un flag `running`. Se un poll è ancora in corso, il successivo viene
saltato e registrato. Questo evita due scritture concorrenti sullo stesso stato
di correlazione. In mock mode lo scheduler è disabilitato e non ci sono timer
attivi.

La valutazione dei rendimenti viene eseguita dopo la pubblicazione e poi di
nuovo sui segnali che hanno meno di quattro orizzonti. In reale, i giorni di
Borsa non ancora trascorsi semplicemente non producono righe.

## SSE e status page

`GET /api/events` è uno stream `text/event-stream` gestito con un
`ReadableStream` nativo, senza dipendenze aggiuntive. Ogni nuovo segnale viene
pubblicato sul bus in memoria. Un heartbeat ogni 15 secondi mantiene viva la
connessione attraverso il proxy dello Sprite.

La status page è un singolo file HTML con CSS e JavaScript inline, nessun build
step e nessun framework. Legge `/healthz` e `/api/signals`, poi ascolta SSE. Il
testo dinamico viene inserito con `textContent`, non con `innerHTML`.

## Modalità mock e modalità reale

| Aspetto | Mock | Reale |
|---|---|---|
| Rete | nessuna | EDGAR, prezzi, connettori attivi |
| Dati | due scenari deterministici | Form 4 correnti |
| LLM | fixture deterministiche, nessuna rete | se c'è un connettore o una base URL |
| Triage/decisione | mock LLM o fallback | LLM con fallback deterministico |
| Telegram | consegna simulata | Bot API o gateway |
| Pinecone/Exa | no-op | solo con connection id |
| Valutazioni | serie sintetica | Yahoo Finance |
| Scheduler | spento | ogni `POLL_INTERVAL_SECONDS` |

La stessa pipeline viene usata in entrambi i casi. Il mock non è un percorso
separato: cambiano solo le sorgenti e le destinazioni.

## Deploy

Lo Sprite esegue `node --env-file-if-exists=.env dist/src/main.js` come servizio
con `--http-port 3000`. Il filesystem conserva `data/outsiders.db`. I segreti
stanno nei connettori Sprites, non nel repository e non nella status page.

Il passo passo è in [`05-deploy-sprite.md`](05-deploy-sprite.md).
