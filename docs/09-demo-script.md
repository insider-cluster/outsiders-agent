# Demo script (90 secondi)

## Prima di registrare

- Build già fatta: `npm run build`.
- Server mock già avviato: `npm run dev`.
- Un secondo terminale pronto nella directory del progetto.
- Canale Telegram aperto con almeno un messaggio reale.
- Dashboard Fly.io aperta sulla pagina del connettore Pinecone.
- Notifiche desktop spente, cronologia del terminale pulita.
- `.env` chiuso e nessun token visibile.
- Browser in modalità finestra, zoom al 110% per leggere da mobile.
- Video di backup pronto, nel caso la rete o lo Sprite facciano i capricci.

La URL dello Sprite va sostituita a `<sprite-url>`.

## Scaletta

### 0:00 - 0:08 · Apertura

Schermo: status page con i segnali e la sezione **Agent decisions**.

Voce:

> Questo è Outsiders Agent. Legge i Form 4 della SEC, trasforma gli acquisti
> insider in candidati, fa triage, cerca notizie con Exa e decide se alertare,
> mettere in watchlist o tacere. Gira su uno Sprite e usa i connettori Sprites.

### 0:08 - 0:25 · Cosa si vede

Schermo: scorri due card e la tabella delle decisioni. Evidenzia azione, priorità,
confidenza, motivazione e link SEC.

Voce:

> Ogni segnale ha una priorità, il numero di insider, il totale investito e i
> motivi. La sezione Agent decisions mostra cosa ha scelto l'agente e perché.
> Il punteggio è una misura della forza, non un consiglio.

### 0:25 - 0:42 · Triage e decisione

Terminale:

```bash
node dist/src/demo-agent.js
```

Schermo: mostra i cinque candidati, il triage 4+1 e le quattro decisioni finali
con un alert, una watchlist e un silence.

Voce:

> In modalità mock non serve nessuna credenziale. Cinque candidati, quattro
> selezionati, uno scartato. Solo l'alert viene consegnato; la watchlist resta
> monitorata e il silence non produce segnale.

### 0:42 - 0:58 · Il canale vero

Schermo: passa a Telegram, mostra il messaggio reale. Apri il link SEC se la rete
lo permette.

Voce:

> Questo è il canale reale. Il messaggio contiene il link alla comunicazione SEC
> e un disclaimer. La consegna è tracciata per chunk, quindi un retry non
> duplica il messaggio.

### 0:58 - 1:12 · Connettori e stato

Terminale:

```bash
curl -s "https://<sprite-url>/healthz"
```

Schermo: evidenzia `mock_mode`, `connectors`, `scheduler`.

Poi dashboard Fly.io, pagina del connettore.

Voce:

> Qui vedi lo stato dei connettori. La chiave Pinecone non è sullo Sprite: la
> richiesta passa dal gateway Sprites, che applica la policy. In mock i
> connettori sono disattivati e non c'è traffico di rete.

### 1:12 - 1:20 · Valutazione

Schermo: torna alla status page o mostra l'output del demo con i rendimenti.

Voce:

> Ogni segnale viene misurato a uno, cinque, venti e sessanta giorni di Borsa
> contro SPY. In mock la serie è sintetica ed è etichettata come tale. In reale
> usa prezzi pubblici.

### 1:20 - 1:30 · Chiusura

Schermo: status page, poi tag del progetto.

Voce:

> Il codice è privato, la documentazione è in italiano e il percorso mock
> funziona senza chiavi. Outsiders Agent, Hacksgiving 2026.

## Comandi da avere pronti

```bash
cd /home/sprite/outsiders-agent
node dist/src/demo-agent.js
node dist/src/demo.js
curl -s "https://<sprite-url>/healthz"
curl -s "https://<sprite-url>/api/signals?limit=2"
curl -s "https://<sprite-url>/api/decisions?stage=final"
curl -s "https://<sprite-url>/api/weights"
```

Evita `npm run demo:agent` e `npm run demo` in registrazione: rifanno il build e
aggiungono secondi morti. Se devi usarli, taglia quella parte.

## Cosa non mostrare

- Il contenuto di `.env`.
- Token, connection id, URL di gateway completi.
- La dashboard delle chiavi o la pagina di creazione del token.
- Log con header o URL sensibili.
- Un terminale con cronologia di comandi contenenti segreti.
- Promesse di rendimento o consigli di acquisto.

## Piano B

Se la URL pubblica non risponde:

1. usa la registrazione locale con `npm run dev`;
2. mostra il payload con `node dist/src/demo.js`;
3. mostra uno screenshot del canale Telegram;
4. mostra uno screenshot di `/healthz` con i connettori `ready`;
5. spiega che lo Sprite è raggiungibile ma richiede autenticazione.

Se Telegram non risponde, il payload stampato è comunque la prova del formato.
Se Pinecone è lento, non aprire la dashboard in diretta: usa lo screenshot.

## Versione da 30 secondi

Per un social o per il form:

> Outsiders Agent legge i Form 4 SEC, trasforma gli acquisti insider in
> candidati, fa triage, filtra notizie con Exa e decide se alertare, mettere in
> watchlist o tacere. Solo gli alert arrivano su Telegram; i pesi si aggiornano
> con i rendimenti. Demo in mock senza credenziali.

## Dopo la registrazione

- Controlla che non ci siano token nel frame.
- Carica il video con un titolo chiaro.
- Metti il link nel form e nel post.
- Verifica il link in incognito.
- Salva una copia locale del video.
