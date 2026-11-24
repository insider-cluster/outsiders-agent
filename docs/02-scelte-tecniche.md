# Scelte tecniche

Le decisioni elencate qui sono già prese. Il documento spiega il ragionamento,
non riapre la scelta.

## TypeScript su Node 24

### Perché

- Node 24 è già installato su ogni Sprite, quindi non c'è un runtime da
  aggiungere all'immagine o da aggiornare a mano.
- Un solo linguaggio copre server HTTP, agent loop, parser, valutazioni e la
  futura interfaccia web. La status page di oggi è HTML puro, ma una PWA
  riuserebbe gli stessi tipi e la stessa API.
- TypeScript strict rende espliciti i confini tra dati SEC, payload del segnale
  e risposte HTTP. Con `noUncheckedIndexedAccess` gli accessi agli array sono
  controllati, utile quando si parsano documenti esterni.
- `node:sqlite` è integrato, quindi non serve un driver nativo né un servizio
  database.
- Hono è una libreria piccola, basata su `Request` e `Response` standard. I test
  possono chiamare `app.fetch()` senza aprire una porta.
- Gli SDK ufficiali e i tool dei connettori Sprites sono disponibili in
  JavaScript, e il modello di esecuzione a eventi si adatta bene a polling,
  retry e stream SSE.

### Confronto

| Criterio | TypeScript / Node 24 | Python | Java |
|---|---|---|---|
| Runtime sullo Sprite | già presente | già presente | presente ma più pesante |
| Avvio a freddo | rapido | rapido | più lento e più memoria |
| Tipi | structural, strict, ottimi per JSON | dynamic, typing opzionale | nominale, verboso |
| Ecosistema SEC/XML | buono | molto buono | buono |
| Data analysis | adeguato | migliore | adeguato |
| Server HTTP | Hono, tiny | FastAPI, maturo | Spring, pesante |
| SQLite integrato | sì, `node:sqlite` | sì | driver esterno |
| Un solo linguaggio per web e server | sì | no | no |
| Riuso del codice esistente | concetti, non file | concetti, non file | concetti, non file |
| Test senza framework | `node:test` | pytest | JUnit |
| Costo operativo | basso | basso | alto |

Python sarebbe la scelta naturale per un progetto data-heavy, e infatti le
implementazioni di riferimento sono in Python. Qui però il carico è soprattutto
I/O, parsing e orchestrazione: non servono pandas o modelli locali. Il vantaggio
di avere un solo runtime già presente, tipi condivisi e deploy immediato pesa di
più. Il codice Python esistente resta la fonte delle regole, non una dipendenza
da importare: i due repository sono separati per scelta.

Java non porta vantaggi proporzionati. Una JVM su uno Sprite significa più
memoria, avvio più lento e un secondo ecosistema da gestire per un servizio che
fa poche query e qualche chiamata HTTP.

### Rischi accettati

- **Tipi a runtime**: TypeScript non valida i dati esterni. Zod valida la
  configurazione, il parser XML difende da documenti malformati e le regole
  controllano i campi obbligatori.
- **Numeri**: i valori SEC sono float. Per un segnale vanno bene; per
  contabilità sarebbe necessario un tipo decimale.
- **Librerie data**: se in futuro servisse backtesting serio, si può aggiungere
  un servizio Python senza riscrivere il parser o il server.

## Hono e un adapter Node minimale

Hono offre routing, JSON, HTML e test in memoria. Non include un server Node, ma
l'adapter necessario è di poche decine di righe: converte `IncomingMessage` in
`Request`, chiama `app.fetch()` e riscrive la risposta, streaming compreso.
Evitare `@hono/node-server` mantiene la lista delle dipendenze di produzione a
tre pacchetti.

Express o Fastify avrebbero aggiunto superficie e middleware senza risolvere
nulla di specifico. Per SSE e JSON bastano gli oggetti web standard.

## SQLite integrato

`node:sqlite` è disponibile in Node 24 e non richiede compilazione. Il database è
un file dentro lo Sprite, quindi:

- sopravvive alla pausa e al risveglio;
- si può copiare o ispezionare con `sqlite3`;
- non richiede un servizio esterno, un tunnel o una password;
- è coerente con un solo processo che scrive.

Limiti: un solo writer e nessuna replica. Con un agente personale non sono
rilevanti. Se il prodotto avesse più utenti o più poller, il passaggio a
Postgres sarebbe il primo intervento, insieme alla separazione tra ingestione e
pubblicazione.

Non c'è un ORM. Lo schema è piccolo e le query sono poche; SQL esplicito rende
chiaro cosa succede e rende i test prevedibili.

## Test con `node:test`

Nessun framework aggiuntivo. I test coprono le due parti che possono generare
errori costosi: le soglie delle regole e il parser Form 4. Le fixture XML sono
versionate. Nessun test usa rete o credenziali.

## Telegram come canale principale

### Perché

- Il progetto pubblica già su un canale Telegram. Non c'è un frontend da
  hostare, un dominio da comprare o un'app da approvare.
- Funziona su mobile, desktop e web senza installazione.
- I giudici possono aprire il canale e vedere un segnale reale, non uno
  screenshot.
- La formattazione HTML è sufficiente per priorità, importi, motivi e link SEC.
- La deduplica e lo split a 4096 caratteri sono già un problema risolto nel
  reference.

### Limiti

- 4096 caratteri per messaggio, gestiti con split sulle righe.
- Rate limit e necessità di un bot amministratore del canale.
- Nessun controllo di accesso per singolo utente: chi è nel canale vede tutto.
- Nessuna interazione ricca, filtri o watchlist personali.

## Status page read-only

La status page serve a due cose: dimostrare che il servizio è vivo e dare un URL
pubblico da mostrare nella sottomissione. Non ha login, non scrive e non espone
configurazione. È un file HTML senza framework, servito dallo stesso processo.

## Perché una PWA è rinviata

Una PWA sarebbe la scelta giusta per un prodotto con utenti paganti, ma oggi
introdurrebbe costi superiori ai benefici:

- **Autenticazione**: servirebbe un provider OAuth, sessioni, recupero account e
  gestione delle cancellazioni.
- **Push**: le notifiche web richiedono service worker, permessi, chiavi VAPID e
  un backend per le sottoscrizioni. Telegram le dà già.
- **Hosting e dominio**: la PWA andrebbe servita da un dominio stabile, con TLS,
  CDN e monitoraggio. Lo Sprite da solo non è pensato come frontend pubblico.
- **Dati personali**: una PWA con account richiede consenso, privacy policy,
  conservazione e cancellazione. Oggi trattiamo solo dati SEC pubblici.
- **Superficie di sicurezza**: login, API per utente, upload, stato locale.
  Ogni pezzo va progettato e testato.
- **Tempo**: la settimana di Hacksgiving è meglio spesa su regole, connettori e
  demo che su un frontend non ancora validato.

### Cosa giustificherebbe una PWA

Una PWA diventa ragionevole quando si verifica almeno una di queste condizioni:

- utenti disposti a pagare o a registrarsi per filtri, watchlist e storico;
- richiesta esplicita di notifiche push con deep link e preferenze per ticker;
- necessità di grafici, confronto con SPY e backtest interattivo;
- necessità di un feed personalizzato, non un canale unico;
- vincoli di conformità o consenso che richiedono un rapporto diretto con
  l'utente;
- metriche che mostrano che Telegram è il collo di bottiglia, per esempio
  perdita di utenti o impossibilità di misurare la retention.

In quel caso la PWA riuserebbe l'API e i tipi esistenti. Un percorso sensato è
Next.js o SvelteKit su Fly Machines, autenticazione OAuth, Postgres al posto di
SQLite e push web. Non è il lavoro di questa settimana e non serve per
dimostrare il valore dell'agent.

## Determinismo prima dell'LLM

Le regole decidono se un segnale esiste. L'LLM scrive solo la spiegazione e non
può cambiare soglie, importi o priorità. Se il modello è spento, lento o
risponde male, il segnale viene comunque pubblicato con una spiegazione
deterministica. Questo rende il sistema testabile e impedisce che un'allucinazione
diventi un segnale.

## Cosa non è

- Non è un consigliere finanziario.
- Non è un motore di trading.
- Non è un servizio multiutente.
- Non è una piattaforma di backtesting.
- Non è una PWA.
