# Sottomissione Hacksgiving 2026

## Requisiti ufficiali

Dal sito Fly.io:

1. costruire un agent che gira su uno **Sprite**;
2. usare **almeno un connettore Sprites**;
3. pubblicare il progetto durante la settimana dal 23 al 29 novembre 2026;
4. condividere una demo su X, Bluesky, LinkedIn o Reddit, taggando `@flydotio`;
5. inviare il form con link al codice, link alla demo e una o due frasi che
   spiegano cosa fa l'agent;
6. rispettare i termini di servizio Fly.io.

Il vincolo sui connettori è soddisfatto da Pinecone o Exa, purché configurati e
visibili nella demo. Telegram è il canale di consegna, non sostituisce il
connettore.

## Scadenza

La scadenza ufficiale è **domenica 29 novembre 2026 alle 23:59 PST**. In Italia:

- **lunedì 30 novembre 2026, 08:59 CET**;
- **lunedì 30 novembre 2026, 07:59 UTC**.

Chi vive in un altro fuso deve convertire da PST, che a novembre è UTC-8. Non
aspettare l'ultimo minuto: il form potrebbe richiedere l'accesso al repository o
la verifica della demo.

## Cosa inviare

### Link al codice

Il repository resta privato nell'organizzazione `insider-cluster`. Non creare un
repository pubblico senza approvazione esplicita.

Poiché i giudici devono poter aprire il codice, scegli una di queste opzioni e
scrivila nel form:

- invita gli account GitHub indicati dagli organizzatori come collaboratori in
  sola lettura;
- allega un archivio del repository con la stessa storia Git, se il form lo
  permette;
- chiedi agli organizzatori quale canale preferiscono per un repository privato;
- solo con approvazione, pubblica un mirror sanificato senza `.env`, database o
  segreti.

Non inserire token, URL di gateway con id di connessione o credenziali nel testo
del form.

### Link alla demo

La demo può essere:

- la URL pubblica dello Sprite, con `--url-auth public` attivo;
- un video di 90 secondi;
- entrambi.

Un video è consigliato perché la URL dello Sprite può richiedere autenticazione
e perché il canale Telegram può non essere raggiungibile dai giudici. Mostra:

1. la status page con i due segnali mock;
2. il comando `npm run demo` e il payload Telegram;
3. il canale Telegram reale con un messaggio;
4. `/healthz` con i connettori `ready`;
5. la sezione connettori del dashboard Fly.io, senza mostrare chiavi.

La sceneggiatura è in [`09-demo-script.md`](09-demo-script.md).

### Descrizione

Una o due frasi, per esempio:

> Outsiders Agent legge i Form 4 della SEC, riconosce cluster di acquisti e
> singole operazioni rilevanti, spiega il segnale con un modello e lo pubblica
> su Telegram. Gira su uno Sprite, usa il connettore Pinecone per la memoria dei
> segnali simili e misura i rendimenti a 1, 5, 20 e 60 giorni contro SPY.

Adatta la frase ai connettori che mostri davvero.

## Checklist prima dell'invio

### Prodotto

- [ ] `npm run typecheck` passa.
- [ ] `npm test` passa.
- [ ] `bash scripts/smoke.sh` passa.
- [ ] `npm run demo` stampa due segnali.
- [ ] `/healthz` risponde con `status: ok`.
- [ ] `/api/signals` contiene almeno due segnali in mock.
- [ ] La status page si apre da mobile.
- [ ] Il canale Telegram riceve un messaggio reale, se configurato.
- [ ] Il segnale ha link SEC, priorità, motivi e disclaimer.
- [ ] Il messaggio lungo viene diviso correttamente.

### Sprite e connettori

- [ ] Lo Sprite esiste ed è raggiungibile.
- [ ] Il servizio `outsiders-agent` è `running`.
- [ ] Il servizio ha `http_port` 3000.
- [ ] Almeno un connettore è `ready` in `/healthz`.
- [ ] La pagina del connettore mostra lo Sprite autorizzato.
- [ ] La policy non è "allow all" se non necessario.
- [ ] Il token Telegram non è nel repository.
- [ ] `.env` ha permessi `600`.
- [ ] Il database è in `data/` e non è committato.

### Repository

- [ ] `git status` è pulito.
- [ ] Non ci sono `.env`, `*.db`, `dist/` o `node_modules/` tracciati.
- [ ] `git log` mostra commit piccoli e leggibili.
- [ ] Il README spiega il mock e il demo.
- [ ] La licenza è presente.
- [ ] La documentazione è in italiano.
- [ ] Il codice e i log sono in inglese.
- [ ] Il repository è privato e l'accesso per i giudici è stato concordato.

### Consegna

- [ ] Post pubblicato su almeno una piattaforma con tag `@flydotio`.
- [ ] Link al post salvato.
- [ ] Video caricato e link verificato in incognito.
- [ ] Form compilato con codice, demo e descrizione.
- [ ] Fuso orario ricontrollato.
- [ ] Conferma di invio salvata.

## Testo per il post

Versione italiana:

> Ho costruito Outsiders Agent per Hacksgiving: legge i Form 4 SEC, trova
> cluster di acquisti insider, spiega il segnale e lo manda su Telegram. Gira su
> uno Sprite e usa il connettore Pinecone per ricordare i segnali simili. Demo e
> codice nel thread. @flydotio #Hacksgiving

Versione inglese:

> I built Outsiders Agent for Hacksgiving: it reads SEC Form 4 filings, detects
> insider buying clusters, explains the signal, and posts it to Telegram. Runs on
> a Sprite and uses the Pinecone connector for similar-signal memory. Demo and
> code in the thread. @flydotio #Hacksgiving

Allega il video o la URL della status page. Non taggare persone che non
c'entrano.

## Form

Campi tipici:

| Campo | Cosa scrivere |
|---|---|
| Nome | Alberto Minetti |
| Progetto | Outsiders Agent |
| Descrizione | una o due frasi, come sopra |
| Codice | repository privato più istruzioni di accesso |
| Demo | URL dello Sprite e/o video |
| Connettore | Pinecone, eventualmente Exa |
| Note | mock mode disponibile senza credenziali |

Se un campo non è chiaro, compila la parte certa e chiedi agli organizzatori
prima della scadenza. Non inventare un link pubblico che non esiste.

## Dopo l'invio

- Conserva una copia della conferma.
- Non fare deploy rischiosi nelle ore prima della scadenza.
- Lascia lo Sprite acceso e la status page raggiungibile.
- Se la URL è pubblica, controlla che non esponga segreti.
- I vincitori vengono annunciati martedì 1 dicembre 2026 via email.

## Criteri di valutazione

La pagina non pubblica una griglia dettagliata. Per massimizzare le probabilità:

- mostra un agent che fa qualcosa di reale, non solo un mock;
- rendi evidente il connettore Sprites;
- spiega in modo chiaro perché il segnale è utile;
- cura la demo, brevissima e senza attese;
- mantieni il codice leggibile e riproducibile;
- non esagerare con le promesse finanziarie.

Il premio "Weird Uncle" va all'agent più strano, non al più conforme. Outsiders
non è pensato per quello: meglio un prodotto piccolo e solido.
