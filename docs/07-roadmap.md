# Roadmap

Il progetto è uno scaffold completo nel percorso mock e collegato nel percorso
reale. Questa pagina distingue ciò che funziona, ciò che è volutamente
semplificato e ciò che manca.

## Cosa funziona davvero

- Configurazione validata con Zod e default mock.
- Parser Form 4 con test su acquisto, vendita, più firmatari, opzioni e input
  malformato.
- Regole cluster e singolo acquisto con test su soglie, deduplica e stabilità
  dell'`event_id`.
- Persistenza SQLite con transazioni, stato, consegne per chunk e valutazioni.
- Candidati persistenti, triage con LLM mock o fallback deterministico, notizie
  Exa filtrate, decisione alert/watchlist/silence e audit per stage.
- Pesi dei reason code aggiornati dai rendimenti realizzati, con clamp, soglia
  minima di campioni e idempotenza.
- Pipeline completa in mock: regole, candidati, triage, query, notizie,
  decisione, consegna simulata, valutazione sintetica e feedback.
- Server Hono con status page, health, API, SSE e shutdown pulito.
- Connettori Sprites con stato esplicito e degrado senza eccezioni.
- Script di smoke e demo.

## Volutamente semplificato

### Polling EDGAR

`edgar/client.ts` legge il feed Atom e l'indice giornaliero, ma non implementa
ancora:

- recupero delle ultime ore all'avvio;
- paginazione oltre le prime 100 comunicazioni;
- backfill di un intervallo di giorni;
- gestione dei documenti `4/A` come correzione;
- ripresa da un cursore persistente.

È sufficiente per dimostrare il flusso, non per un ingestione continua. Il primo
passo è salvare l'ultimo accession processato e aggiungere un job di recupero.

### Pinecone

L'embedding è un hash deterministico a 64 dimensioni, non un modello semantico.
Il path del data plane va verificato sulla pagina del connettore. Il codice
gestisce già errori e timeout senza bloccare la consegna.

Da fare:

- usare il modello di embedding del connettore;
- creare l'indice con la dimensione corretta;
- definire una metrica di similarità e una soglia minima;
- limitare i risultati a segnali dello stesso tipo e mercato;
- cancellare o archiviare i vettori vecchi.

### Exa

L'agent usa Exa per eseguire fino a tre query pianificate e legge titolo, URL,
data e snippet dei risultati. Il filtro notizie scarta ciò che non riguarda
ticker, emittente o insider. Non c'è ancora analisi del contenuto, sentiment,
verifica della fonte o deduplica semantica tra query. È un arricchimento, non una
prova: un titolo pertinente non rende il segnale più vero.

### LLM

Il modello ora ha quattro ruoli: triage, query planning, filtro notizie e
decisione finale, oltre alla spiegazione. Ogni risposta è JSON validato con Zod,
con un tentativo di riparazione e timeout. Se manca, il flusso continua con
ranking, keyword match e soglie deterministiche.

Non c'è ancora:

- un test automatico che confronti la qualità delle decisioni con un dataset
  etichettato;
- una difesa completa da prompt injection nei titoli delle notizie;
- un limite di costo per giorno;
- un fallback multi-provider;
- una calibrazione formale della confidenza.

Il rischio è contenuto perché il prompt contiene solo dati strutturati e titoli
già selezionati, e il modello non produce numeri o URL, ma va trattato come
input non fidato.

### Calo del titolo

La regola `DROP_PCT` ora riceve `change1m` da Yahoo Finance
(`src/market/prices.ts`): variazione percentuale tra l'ultima chiusura e quella
di circa 21 sedute prima, in punti percentuali (per esempio `-18.4`).

L'arricchimento è conservativo:

- timeout per richiesta (`PRICE_TIMEOUT_MS`, default 8s) e nessuna eccezione
  propagata: se il prezzo non arriva, il segnale esiste lo stesso senza il
  motivo del calo;
- la chiamata parte solo per gli acquisti che superano già le regole, non per
  ogni filing;
- cache per ticker (`PRICE_CACHE_TTL_SECONDS`) e breaker dopo 5 errori
  consecutivi con pausa di 5 minuti;
- disattivabile con `PRICE_ENRICH_ENABLED=false`.

Resta da fare: `marketCap` (il chart endpoint non lo espone) e una cache
persistente condivisa tra poll e backfill.

### Valutazioni

In mock viene generata una serie sintetica deterministica, etichettata
`synthetic`. In reale si usa l'endpoint pubblico di Yahoo Finance. Non ci sono
cache, retry dedicati o gestione dei dividendi oltre al prezzo adjusted.

Da fare:

- cache locale delle serie per ticker;
- retry con backoff e limite di richieste;
- un endpoint `/api/evals/summary`;
- una vista aggregata nella status page;
- un job notturno che aggiorna solo gli orizzonti mancanti;
- gestione dei ticker delistati o rinominati.

### Pesi e feedback

I pesi sono euristici: ogni reason code parte da 1.0 e si muove in base
all'excess return realizzato a 20 giorni, con `AGENT_LEARNING_RATE`, clamp
`0.5-2.0` e una soglia minima di campioni prima che il peso cambi il ranking.
`weight_history` rende ogni passaggio ispezionabile e `feedback_applied` evita
doppie applicazioni.

Rischi noti:

- **overfitting**: pochi campioni possono produrre pesi che inseguono il rumore;
- **latenza delle eval**: a 20 giorni di Borsa servono settimane, quindi
  all'inizio i pesi restano a 1.0;
- **selezione**: solo alert e watchlist alimentano il feedback; i silence non
  hanno un rendimento controfattuale;
- **non causalità**: un excess return positivo non dimostra che la motivazione
  fosse corretta.

Da fare: backtest walk-forward, calibrazione della confidenza, pesi separati per
tipo di segnale e un test che misuri se il ranking ponderato batte quello
deterministico su un periodo storico.

### Telegram

Il canale è unico. Non ci sono comandi, sottoscrizioni per ticker, thread o
preferenze. La consegna diretta con token è accettabile per un demo, ma per un
prodotto serve il Custom API connector o un relay.

Da fare:

- webhook per i comandi `/start`, `/stop`, `/watch`;
- tabelle di sottoscrizioni;
- rate limit per utente;
- template diversi per canale e messaggio privato;
- metriche di consegna.

### Status page

È read-only e senza autenticazione. Non espone segreti, ma se la URL diventa
pubblica chiunque può leggere i segnali. Non ci sono grafici, filtri o dettaglio
per singolo evento.

### Persistenza e migrazioni

Lo schema viene creato con `CREATE TABLE IF NOT EXISTS`. Non c'è una versione
del database. Prima di una modifica distruttiva serve:

- `PRAGMA user_version`;
- migrazioni numerate e idempotenti;
- test di migrazione da una copia del database.

### PWA

Rinviata. Le condizioni che la giustificherebbero sono in
[`02-scelte-tecniche.md`](02-scelte-tecniche.md). Non va costruita prima di avere
utenti, retention o una richiesta esplicita.

## Prossimi passi, in ordine

| Priorità | Lavoro | Criterio di accettazione |
|---|---|---|
| 1 | Verifica reale su Sprite | un Form 4 reale genera un segnale e un messaggio Telegram |
| 2 | Connettore Pinecone | query e upsert funzionano con l'indice reale |
| 3 | Arricchimento prezzi (fatto) | `change1m` da Yahoo, regola calo visibile |
| 4 | Recupero EDGAR | cursore persistente e backfill di 5 giorni |
| 5 | Valutazioni reali | quattro orizzonti salvati dopo 60 giorni di Borsa |
| 6 | Migrazioni SQLite | `user_version` e test di upgrade |
| 7 | Calibrazione pesi | walk-forward e confronto con il ranking deterministico |
| 8 | API protetta | token o basic auth se la URL è pubblica |
| 9 | CI | GitHub Actions con typecheck, test e smoke |
| 10 | Metriche | conteggi per esito, latenza, errori per connettore |
| 11 | PWA | solo se scattano le condizioni elencate |

## Idee non urgenti

- Confronto con altri benchmark oltre SPY.
- Calibrazione formale dei pesi con walk-forward.
- Watchlist personali.
- Grafico del titolo nel messaggio.
- Riepilogo settimanale del canale.
- Analisi dei `4/A` e delle correzioni.
- Rilevamento di acquisti coordinati tra emittenti dello stesso settore.
- Backtest delle soglie.
- Supporto a Schedule 13D/13G.

## Debito tecnico noto

- `node:sqlite` è sincrono: con un solo processo va bene, con molte query
  concorrenti diventerebbe un collo di bottiglia.
- Il logger scrive su stdout senza rotazione. Su Sprite i log finiscono in
  `/.sprite/logs/services/`, quindi la rotazione è gestita dal runtime.
- Il server non ha rate limit. Se la URL è pubblica, va aggiunto.
- La status page ha CSS e JS inline, scelta voluta per evitare un build step.
- Il nome del file `.env` è caricato con `--env-file-if-exists`; in produzione
  va protetto con permessi `600`.

## Cosa non fare

- Non aggiungere un ORM per poche query.
- Non aggiungere un frontend framework per una pagina.
- Non spostare su Postgres senza un motivo misurato.
- Non usare l'LLM per decidere se un segnale esiste.
- Non promettere rendimenti.
- Non pubblicare il repository senza approvazione.
