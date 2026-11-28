# Sicurezza e riservatezza

## Dati trattati

Outsiders usa **dati pubblici**. Le comunicazioni Form 4 sono depositi SEC
accessibili a chiunque. I nomi degli insider, i ruoli, gli importi e le date sono
informazioni pubbliche per legge.

| Dato | Natura | Dove vive |
|---|---|---|
| Form 4 grezzi | pubblici | non salvati per intero, solo campi normalizzati |
| Acquisti e vendite | pubblici, derivati | SQLite |
| Segnali | derivati, pubblici | SQLite e Telegram |
| Valutazioni | derivate, sintetiche in mock | SQLite |
| Token e chiavi | segreti | `.env` o connettori Sprites |
| Log | operativi | stdout e `/.sprite/logs/` |

Non trattiamo dati personali di utenti: non ci sono account, email, pagamenti o
profile. Se in futuro arrivasse una PWA con login, questa sezione andrà
riscritta prima del lancio.

## Segreti

Sono segreti:

- `ADMIN_PASSWORD`;
- `TELEGRAM_BOT_TOKEN`;
- `LLM_API_KEY`;
- `EXA_API_KEY`;
- `SEC_USER_AGENT` nella parte email, che è un contatto personale;
- il contenuto di `.env`;
- il database, che contiene solo dati pubblici ma può rivelare la strategia.

Non sono segreti ma vanno trattati con cura:

- i connection id dei connettori, che senza policy non funzionano ma non vanno
  pubblicati;
- l'URL dello Sprite, se è pubblico;
- il nome del canale Telegram.

Regole:

- `.env` non è mai committato, è in `.gitignore` e ha permessi `600` sullo
  Sprite;
- `.env.example` contiene solo chiavi vuote e valori di default;
- nessun token compare in README, documenti, test, fixture o messaggi di commit;
- nessun token viene passato a `sprite-env services create --env`, perché la
  definizione del servizio è leggibile;
- i log non stampano URL con token, header di autorizzazione o corpo delle
  risposte del provider.

Il logger redige le chiavi che contengono `token`, `secret`, `password`,
`authorization`, `api_key` o `user_agent`. È una difesa parziale: non sostituisce
la disciplina di non loggare certi valori.

## Modello di minaccia

### URL pubblica

Se la status page è pubblica, chiunque può leggere i segnali. Non ci sono dati
personali, ma il canale diventa un'anteprima gratuita. È accettabile per il demo.
Se in futuro il contenuto sarà a pagamento, la URL deve tornare privata o essere
protetta da autenticazione.

La status page pubblica è read-only. Non ci sono form, upload, login o endpoint
che scrivono. L'unico input è il filtro `ticker` e `kind`, passato a query
parametrizzate.

La console `/admin` è separata e protetta da HTTP Basic con `ADMIN_USER` e
`ADMIN_PASSWORD`. Se `ADMIN_PASSWORD` è vuota, sia la pagina sia le API
`/api/admin/*` rispondono `503`: non esiste un default aperto. Il confronto delle
credenziali usa hash e `timingSafeEqual`. Le API admin espongono contatori,
motivazioni e testo dei messaggi, mai token, URL di gateway o variabili
d'ambiente. Il replay storico è l'unica azione di scrittura: richiede
autenticazione, è serializzato con lo scheduler e non invia su Telegram se
`deliver` non è esplicito.

### XSS

Status page e console admin costruiscono il DOM con `textContent`, non con
`innerHTML`. I link SEC vengono accettati solo se iniziano con
`https://www.sec.gov/`. La
Content-Security-Policy blocca risorse esterne e limita script e stili
all'origine, con `unsafe-inline` necessario per il file unico.

Il messaggio Telegram usa `escapeHtml` su testo e attributi. I titoli delle
notizie sono input non fidato e vengono sempre escapati.

### SQL injection

Tutte le query usano statement preparati e parametri. I filtri API non vengono
mai concatenati nella SQL. Lo schema non ha input dinamici.

### Prompt injection

Il modello riceve dati strutturati e titoli di notizie. Un titolo potrebbe
contenere istruzioni malevole. Il prompt dice di usare solo i dati e di non
inventare, ma la difesa vera è architetturale:

- il modello non ha tool e non può chiamare API;
- non può cambiare le regole, l'`event_id` o la priorità;
- il suo output viene escapato e pubblicato come testo;
- se il modello fallisce, si usa il template.

Per una versione pubblica servirà anche un filtro sui contenuti e un limite di
lunghezza.

### Denial of service

Non c'è rate limit sulle API. Con una URL pubblica, un attore può aprire molte
connessioni SSE o martellare `/api/signals`. La query è limitata a 200 righe e
non fa chiamate esterne, quindi il rischio è contenuto. Prima di un lancio
pubblico aggiungere:

- limite per IP;
- timeout delle connessioni SSE;
- cache HTTP breve;
- monitoraggio del numero di client.

### Abuso di Telegram

Il bot può scrivere solo nel canale configurato. Se il token viene rubato, chi lo
possiede può inviare messaggi a nome del bot. Rimedio: revoca da BotFather e
nuovo token. Il bot non legge messaggi privati e non ha webhook.

### Connettori

I token dei provider non stanno sullo Sprite. Il gateway applica la credenziale
dopo aver identificato lo Sprite. La policy è negativa per default. Consigli:

- name prefix dedicato, per esempio `outsiders-`;
- label `app:outsiders-agent`;
- allow-list minima per provider;
- nessun accesso "allow all" se non per un demo temporaneo;
- revoca immediata dal dashboard se uno Sprite è compromesso.

Un connection id non è una credenziale, ma non va pubblicato: insieme a uno
Sprite autorizzato può essere usato per consumare quota.

### Supply chain

Dipendenze di produzione:

- `hono`;
- `zod`;
- `fast-xml-parser`.

Dipendenze di sviluppo: TypeScript e i tipi Node. Il lockfile è committato e il
deploy usa `npm ci`. Non ci sono script `postinstall`, binari nativi o pacchetti
esotici. Esegui `npm audit` e aggiorna con attenzione.

### Rete

In modalità reale il processo contatta:

- `www.sec.gov` per i Form 4;
- `api.telegram.org` o il gateway Sprites;
- `api.sprites.dev` per i connettori;
- `query1.finance.yahoo.com` per i prezzi;
- l'endpoint LLM configurato.

Non ci sono chiamate in mock mode. Se vuoi limitare l'egress, questi sono gli
host da consentire.

## Riservatezza dell'organizzazione

Il repository `insider-cluster/outsiders-agent` resta **privato**. Non creare
repository pubblici, fork pubblici o gist con codice o configurazione.

Per la sottomissione:

- condividi l'accesso con i giudici secondo le istruzioni degli organizzatori;
- non rendere pubblico il repository solo per comodità;
- non caricare screenshot con token, id di connessione o URL di gateway;
- se serve un archivio, escludi `.env`, `data/`, `dist/` e `.tmp/`.

La status page pubblica non rivela l'organizzazione, il repository o i
connettori oltre al nome del provider.

## Dati synthetic

In mock mode i segnali sono fittizi. La status page lo dice nel footer e il campo
`synthetic` è true nel payload. Le valutazioni sintetiche sono etichettate
`source: "synthetic"`. Non vanno presentate come risultati reali.

## Conservazione

- Il database cresce di pochi kilobyte per segnale. Non c'è scadenza automatica.
- I segnali possono essere cancellati manualmente dal file SQLite.
- Telegram conserva i messaggi secondo le sue regole.
- I log dello Sprite restano in `/.sprite/logs/services/` e possono essere
  ruotati o cancellati.
- I checkpoint Sprites includono filesystem e quindi `.env` e database. Vanno
  trattati come materiale sensibile e cancellati quando non servono.

## Segnalazione di un incidente

1. Revoca il token Telegram da BotFather.
2. Revoca o ruota la chiave del provider nel dashboard Fly.io.
3. Disattiva la policy del connettore o elimina la connessione.
4. Ferma il servizio con `sprite-env services stop outsiders-agent`.
5. Controlla i log per accessi anomali.
6. Ruota eventuali altre chiavi presenti in `.env`.
7. Riavvia con credenziali nuove e verifica `/healthz`.
8. Se il repository è coinvolto, controlla la storia Git e i collaboratori.

## Conformità e limiti

- Non siamo un consulente finanziario e non diamo consigli operativi.
- Ogni messaggio include un disclaimer.
- I dati sono pubblici, non informazioni privilegiate.
- Non raccogliamo dati personali di utenti.
- Non garantiamo l'accuratezza del parsing: il link SEC è sempre presente.
- Le valutazioni sono misure storiche, non previsioni.

## Licenza e uso

Il codice è MIT. I dati SEC hanno le regole della SEC. Il nome Outsiders e il
canale Telegram sono del progetto. Non usare il bot per spam, vendita di segnali
o promesse di rendimento.
