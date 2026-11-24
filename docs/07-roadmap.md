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
- Pipeline completa in mock: regole, arricchimento no-op, spiegazione template,
  consegna simulata, valutazione sintetica.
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

Vengono letti solo titolo, URL e data dei primi tre risultati. Non c'è analisi
del contenuto, sentiment o verifica della fonte. È un arricchimento visivo, non
una prova.

### LLM

La spiegazione è una singola chiamata, senza memoria e senza valutazione della
qualità. Il modello non decide il segnale. Non c'è ancora:

- un test automatico che confronti spiegazione e dati;
- una difesa da prompt injection nei titoli delle notizie;
- un limite di costo per giorno;
- un fallback multi-provider.

Il rischio è contenuto perché il prompt contiene solo dati strutturati e titoli
già selezionati, ma va trattato come input non fidato.

### Calo del titolo

La regola `DROP_PCT` esiste e assegna punti, ma il dato `change1m` non viene
ancora popolato. Serve un arricchimento prezzi, riusando lo stesso client di
`eval/returns.ts` o un connettore dedicato. Finché manca, il motivo non compare.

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
| 3 | Arricchimento prezzi | `change1m` popolato, regola calo visibile |
| 4 | Recupero EDGAR | cursore persistente e backfill di 5 giorni |
| 5 | Valutazioni reali | quattro orizzonti salvati dopo 60 giorni di Borsa |
| 6 | Migrazioni SQLite | `user_version` e test di upgrade |
| 7 | API protetta | token o basic auth se la URL è pubblica |
| 8 | CI | GitHub Actions con typecheck, test e smoke |
| 9 | Metriche | conteggi per esito, latenza, errori per connettore |
| 10 | PWA | solo se scattano le condizioni elencate |

## Idee non urgenti

- Confronto con altri benchmark oltre SPY.
- Punteggio calibrato sui rendimenti storici.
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
