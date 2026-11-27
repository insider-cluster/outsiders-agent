# Connettori Sprites

## Come funziona un connettore

Un connettore Sprites tiene una credenziale nell'organizzazione Fly.io e la
applica alle richieste che arrivano dal gateway. Lo Sprite non vede il token:
conosce solo l'URL del gateway e l'id della connessione.

Tre elementi:

1. **credenziale**: OAuth, chiave del provider o provider gestito dal piano;
2. **access policy**: quali Sprite possono usarlo e quali path possono chiamare,
   con default negativo;
3. **gateway**: `https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/`.

La richiesta parte dallo Sprite senza header `Authorization`. Il gateway
identifica lo Sprite, controlla la policy e inoltra al provider con la
credenziale corretta.

Questo è il motivo per cui il repository non contiene chiavi e per cui
`.env.example` ha solo campi vuoti. Un connettore senza policy non è utilizzabile
da nessuno Sprite.

## Quali connettori usa Outsiders

| Connettore | Uso | Obbligatorio | Stato senza configurazione |
|---|---|---|---|
| Pinecone | memoria dei segnali simili | no | no-op |
| Exa | notizie sul titolo | no | no-op |
| Ollama | spiegazione con modello | no | template deterministico |
| Telegram | consegna del segnale | no | consegna simulata in mock |
| Custom API | alternativa per Telegram | no | disattivato |

Per la regola Hacksgiving basta **almeno un connettore**. Pinecone ed Exa sono
connettori Sprites e sono integrati nel codice. Telegram è il canale principale,
ma non è nell'elenco dei connettori first-party: viene trattato più sotto.

## Pinecone

### Perché

Quando arriva un nuovo cluster, è utile sapere se l'agent ha già visto un
segnale simile. Pinecone conserva un vettore per segnale e restituisce i più
vicini. Nel messaggio Telegram compare la sezione "Già visto".

### Configurazione

Ci sono due modi supportati dal codice.

#### A. Pinecone diretto (consigliato su Fly.io)

1. Crea un account su <https://app.pinecone.io>.
2. Crea un progetto e un indice **classico vettoriale**:
   - nome: `outsiders-signals`;
   - dimensione: **64**;
   - metrica: `cosine`;
   - tipo: serverless.
   L'embedding di questo scaffold è un hash deterministico a 64 dimensioni, non
   un modello di embedding. Non usare la modalità "integrated embedding": il
   codice invia già i vettori.
3. Nella console Pinecone apri **API Keys** e copia la chiave del progetto.
4. Nella pagina dell'indice copia l'**index host**, del tipo
   `outsiders-signals-xxxx.svc.<region>.pinecone.io`.

Variabili:

```env
PINECONE_API_KEY=<api key>
PINECONE_HOST=outsiders-signals-xxxx.svc.<region>.pinecone.io
PINECONE_INDEX=outsiders-signals
```

Il codice chiama direttamente:

```text
https://<PINECONE_HOST>/query
https://<PINECONE_HOST>/vectors/upsert
```

con header `Api-Key`.

#### B. Pinecone tramite gateway Sprites

1. Nel dashboard Fly.io apri l'organizzazione, poi **Sprites**, **Connectors**,
   **Add connection**.
2. Scegli Pinecone e copia il **connection id**.
3. Imposta la policy di accesso. Consigliato: name prefix `outsiders-` oppure un
   label dedicato allo Sprite.
4. Allow-list consigliata:
   - `/indexes/*/query`
   - `/indexes/*/vectors/upsert`

```env
PINECONE_CONNECTION_ID=<connection id>
PINECONE_INDEX=outsiders-signals
SPRITES_GATEWAY_URL=https://api.sprites.dev/v1/gateway
```

L'URL usato dal codice è:

```text
<SPRITES_GATEWAY_URL>/pinecone/<connection_id>/indexes/<index>/query
<SPRITES_GATEWAY_URL>/pinecone/<connection_id>/indexes/<index>/vectors/upsert
```

Il path esatto del data plane dipende da come è configurato il connettore.
Verificalo nella pagina del connettore o con il Gateway Playground prima di
considerarlo definitivo. In caso di errore il segnale viene comunque consegnato:
la memoria è un arricchimento, non un requisito.

### Cosa viene salvato

Solo metadati non sensibili: ticker, tipo, punteggio e data di generazione. Il
testo del segnale non viene inviato come contenuto libero, ma contribuisce al
vettore hash.

## Exa

### Perché

Una notizia recente aiuta a capire se l'acquisto è isolato o si inserisce in un
evento più grande. Exa restituisce al massimo tre risultati, usati come link nel
messaggio.

### Configurazione

Su Fly.io o in locale basta la chiave API diretta:

1. Crea un account su <https://dashboard.exa.ai>.
2. Apri <https://dashboard.exa.ai/api-keys> e crea una nuova API key.
3. Imposta `EXA_API_KEY` e lascia vuoto `EXA_CONNECTION_ID`.

```env
EXA_API_KEY=<api key>
```

Il codice chiama `https://api.exa.ai/search` con header `x-api-key`.

In alternativa, su uno Sprite puoi usare il connettore:

1. Aggiungi Exa tra i connettori e copia il connection id.
2. Policy: stesso name prefix o label dello Sprite.
3. Allow-list consigliata: `/search`.
4. Imposta `EXA_CONNECTION_ID`.

```env
EXA_CONNECTION_ID=<connection id>
```

Il codice chiama:

```text
<SPRITES_GATEWAY_URL>/exa/<connection_id>/search
```

Per un test locale fuori dallo Sprite è supportata anche `EXA_API_KEY`, che
invia l'header `x-api-key` a `https://api.exa.ai/search`. Non usarla sullo
Sprite: vanificherebbe il vantaggio del connettore.

La ricerca non è più una singola query fissa. Per ogni candidato selezionato
l'agente chiede al modello fino a tre query (fallback: template con ticker,
emittente e `insider buying` / `SEC Form 4`) e le esegue con
`ExaNews.searchQueries()`. Ogni query ha un timeout indipendente, i risultati
sono deduplicati per URL e un errore restituisce una lista vuota senza fermare
la pipeline. In mock mode il connettore restituisce fixture deterministiche
`news.example.invalid`, così il demo funziona senza rete.

I risultati passano poi al filtro notizie: il modello vede solo indice, titolo,
snippet, fonte e data, non può inventare URL, e al massimo tre risultati
diventano `news_items`. In fallback il filtro usa un match keyword tra
titolo/snippet e ticker, emittente, nomi degli insider.

## Ollama

### Perché

La spiegazione predefinita è deterministica. Un modello può aggiungere contesto
in due o tre frasi, per esempio collegando il ruolo degli insider o una notizia
recente. Non può cambiare le regole.

### Configurazione

1. Aggiungi il connettore Ollama con la chiave Ollama Cloud.
2. Copia il connection id.
3. Allow-list consigliata: `/api/chat`.
4. Imposta provider, connection id e modello.

```env
LLM_PROVIDER=ollama
OLLAMA_CONNECTION_ID=<connection id>
LLM_MODEL=deepseek-v4.1-flash
```

L'URL è:

```text
<SPRITES_GATEWAY_URL>/ollama/<connection_id>/api/chat
```

In alternativa puoi usare un endpoint OpenAI-compatible qualsiasi:

```env
LLM_PROVIDER=openai
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=<chiave>
LLM_MODEL=gpt-4.1-mini
```

Per **OpenCode Go** usa l'endpoint OpenAI-compatible e un modello Chat
Completions:

```env
LLM_PROVIDER=openai
LLM_BASE_URL=https://opencode.ai/zen/go/v1
LLM_API_KEY=<OPENCODE_API_KEY>
LLM_MODEL=deepseek-v4.1-flash
LLM_SESSION_ID=outsiders-agent
```

Il client aggiunge automaticamente `x-opencode-session` quando la base URL
contiene `opencode.ai`: l'API Go lo richiede per il routing e la cache. Il token
OpenCode non va committato; su Fly va impostato con `fly secrets set`.

Se il modello è lento, risponde con un errore o restituisce testo vuoto, il loop
usa la spiegazione template. Il segnale non viene mai perso per colpa dell'LLM.

### JSON per triage e decisione

Lo stesso client espone `completeJson()`: estrae il JSON anche da un blocco
fenced, lo valida con uno schema Zod e fa **un solo** tentativo di riparazione.
Se anche il secondo tentativo è invalido, il chiamante usa il fallback
deterministico. Le chiamate hanno timeout espliciti (15-20 secondi) e un limite
di token per risposta.

Ruoli del modello:

- triage: scegliere quali candidati approfondire;
- query planning: proporre fino a tre query di ricerca;
- news filter: scegliere solo indici di risultati già forniti;
- decisione finale: proporre alert/watchlist/silence con confidenza e
  motivazione.

In mock mode il client restituisce fixture deterministiche e il flusso completo
gira senza credenziali. Il modello non calcola mai punteggi, totali, date o URL:
quelli restano responsabilità del codice.

## Telegram

### Perché non è un connettore first-party

Il catalogo Sprites include molti provider, ma Telegram non è nell'elenco
first-party. La Bot API mette il token nel path dell'URL, non in un header:

```text
https://api.telegram.org/bot<TOKEN>/sendMessage
```

Questo rende il token più difficile da nascondere con un connettore generico.
Per l'hackathon ci sono due strade.

### Strada A: token nel file env dello Sprite

1. Crea un bot con **@BotFather**.
2. Aggiungilo come amministratore del canale.
3. Recupera l'id del canale, per esempio `@outsiders_segnali` o un id numerico.
4. Scrivi il token in `.env` sullo Sprite, con permessi `600`.

```env
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=@outsiders_segnali
```

Il token è scoped a un singolo bot e si ruota da BotFather. È accettabile per un
demo personale, ma non è il massimo: chi entra nello Sprite lo vede.

### Strada B: Custom API connector

Crea un connettore **Custom API** con:

- base URL `https://api.telegram.org`;
- metodo di autenticazione `url_path`;
- template del path che inserisce `{token}` nel segmento del bot;
- test URL `https://api.telegram.org/bot<TOKEN>/getMe`.

Poi imposta l'URL completo del gateway che termina in `sendMessage`:

```env
TELEGRAM_GATEWAY_URL=https://api.sprites.dev/v1/gateway/custom_api/<connection_id>/bot.../sendMessage
TELEGRAM_CHAT_ID=@outsiders_segnali
```

Il codice non aggiunge il token e non invia header di autorizzazione. Se il
template del connettore non supporta il prefisso `bot` davanti al token, usa la
strada A oppure un piccolo relay HTTP con il token in un header.

### Deduplica e split

Il messaggio viene formattato in HTML e diviso sulle righe a 4096 caratteri. La
tabella `deliveries` registra ogni chunk con stato, id messaggio e tentativi. Se
il processo muore dopo il primo chunk, il retry riparte dal successivo.

Il testo include sempre il link alla comunicazione SEC e il disclaimer. Un
errore Telegram viene ritentato tre volte con backoff; dopo l'ultimo tentativo il
segnale resta nel database e nella status page.

### Comandi

Il bot legge i comandi con long polling e risponde solo alle chat autorizzate.
All'avvio registra il menu `/` con `setMyCommands`. Comandi disponibili:
`/help`, `/status`, `/signals`, `/watchlist`, `/decisions`, `/candidates`,
`/weights`, `/config`, `/ping`.

La allowlist è `TELEGRAM_ALLOWED_CHAT_IDS` (comma-separated). Se è vuota vale
solo `TELEGRAM_CHAT_ID`. I comandi sono read-only e non modificano soglie o
configurazione. Dettagli in [`12-comandi-telegram.md`](12-comandi-telegram.md).

## Variabili e stati

| Variabile | Effetto |
|---|---|
| `SPRITES_GATEWAY_URL` | base comune dei gateway |
| `PINECONE_CONNECTION_ID` | abilita la memoria via gateway |
| `PINECONE_INDEX` | nome indice |
| `PINECONE_API_KEY` | abilita la memoria diretta |
| `PINECONE_HOST` | host dell'indice diretto |
| `EXA_CONNECTION_ID` | abilita le notizie via gateway |
| `EXA_API_KEY` | alternativa diretta a Exa |
| `OLLAMA_CONNECTION_ID` | abilita il modello via gateway |
| `LLM_PROVIDER` | `openai`, `ollama`, `disabled` |
| `LLM_BASE_URL` | endpoint OpenAI-compatible |
| `LLM_API_KEY` | chiave locale |
| `LLM_MODEL` | nome modello |
| `LLM_SESSION_ID` | header `x-opencode-session` per OpenCode |
| `TELEGRAM_BOT_TOKEN` | Bot API diretta |
| `TELEGRAM_GATEWAY_URL` | endpoint `sendMessage` via gateway |
| `TELEGRAM_CHAT_ID` | canale di destinazione |

`/healthz` riporta per ogni connettore uno stato:

- `ready`: configurato e utilizzabile;
- `mock`: modalità demo, nessuna rete;
- `disabled`: manca la configurazione;
- `error`: riservato a future integrazioni con health check attivo.

In mock mode tutti i connettori di rete sono `mock` o `disabled` e il processo
non fa chiamate.

## OAuth

Pinecone, Exa e Ollama usano una chiave del provider o un provider gestito, non
un consenso OAuth. GitHub, se un giorno servisse per aprire issue o fare backup,
userebbe OAuth: si approva nel browser dal dashboard, il token viene conservato
da Sprites e aggiornato automaticamente. Non è necessario per questo progetto.

## Sicurezza della configurazione

- Non inserire token in `.env.example`, README, commit o messaggi di log.
- Usa name prefix o label per limitare l'accesso a uno Sprite specifico.
- Attiva solo i path necessari nelle allow-list.
- Ruota la chiave dal dashboard se uno Sprite viene compromesso.
- La status page non espone né gateway URL né stato delle credenziali oltre al
  nome del connettore.
- Il logger redige le chiavi che contengono `token`, `secret`, `password`,
  `authorization`, `api_key` o `user_agent`.

## Verifica dallo Sprite

Dopo aver creato i connettori e dato accesso allo Sprite, esegui un test dalla
console dello Sprite. L'URL esatto è nella pagina del connettore.

```bash
curl -sS "https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>"
```

Se la policy non è attiva la risposta è un errore di autorizzazione. Se il
provider risponde, il gateway ha aggiunto la credenziale. Non serve e non va
aggiunto un header `Authorization`.

Poi controlla lo stato applicativo:

```bash
curl -sS http://localhost:3000/healthz
```

I connettori devono risultare `ready`, tranne quelli che hai scelto di non
configurare.
