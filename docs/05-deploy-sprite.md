# Deploy su Sprite

Questa guida porta il repository su uno Sprite di Fly.io e lo esegue come
servizio che riparte dopo una pausa. Serve un account Fly.io e, per il
repository privato, accesso a GitHub.

## 1. Prerequisiti

- Node 24 sullo Sprite. Lo standard di Sprites lo include; verifica con
  `node --version`.
- CLI `sprite` sul computer locale.
- Repository `insider-cluster/outsiders-agent` raggiungibile.
- Un canale Telegram e un bot, se vuoi la consegna reale.
- I connettori Sprites già creati, se vuoi usare Pinecone o Exa. Vedi
  [`04-connettori-sprites.md`](04-connettori-sprites.md).

## 2. Installa la CLI e accedi

```bash
curl -fsSL https://sprites.dev/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
sprite --help
sprite login
```

`login` apre il browser e collega l'account Fly.io. Se lavori da un ambiente
senza browser, crea un token da `sprites.dev/account` e usa:

```bash
sprite auth setup --token "<org>/<org-id>/<token-id>/<valore>"
```

Non incollare il token in chat, issue o file del repository.

## 3. Crea lo Sprite

```bash
sprite create outsiders-agent
sprite use outsiders-agent
sprite info
```

`info` mostra l'URL pubblico, per esempio
`https://outsiders-agent-<org-id>.sprites.app`, e la modalità di autenticazione.
All'inizio l'URL richiede l'appartenenza all'organizzazione.

Verifica il runtime:

```bash
sprite exec -- node --version
sprite exec -- npm --version
```

## 4. Porta il codice sullo Sprite

### Opzione A: clone con una deploy key

Crea una chiave SSH dedicata, aggiungila come **read-only deploy key** al
repository GitHub e caricala sullo Sprite:

```bash
ssh-keygen -t ed25519 -C "outsiders-agent-sprite" -f ~/.ssh/outsiders_deploy
# aggiungi ~/.ssh/outsiders_deploy.pub come deploy key read-only su GitHub
sprite exec -- mkdir -p /home/sprite/.ssh
sprite file push ~/.ssh/outsiders_deploy /home/sprite/.ssh/outsiders_deploy
sprite exec -- chmod 600 /home/sprite/.ssh/outsiders_deploy
sprite exec -- bash -c 'cat > /home/sprite/.ssh/config <<EOF
Host github.com
  HostName github.com
  User git
  IdentityFile /home/sprite/.ssh/outsiders_deploy
  IdentitiesOnly yes
EOF
chmod 600 /home/sprite/.ssh/config'
sprite exec -- git clone git@github.com:insider-cluster/outsiders-agent.git /home/sprite/outsiders-agent
```

### Opzione B: copia locale

Se preferisci non mettere chiavi sullo Sprite, copia il repository dal computer
locale. Escludi `node_modules`, `dist` e `.env`:

```bash
tar --exclude=node_modules --exclude=dist --exclude=.env --exclude=.tmp \
  -czf /tmp/outsiders-agent.tgz .
sprite file push /tmp/outsiders-agent.tgz /home/sprite/outsiders-agent.tgz
sprite exec -- bash -c 'mkdir -p /home/sprite/outsiders-agent && tar -xzf /home/sprite/outsiders-agent.tgz -C /home/sprite/outsiders-agent'
```

Per aggiornamenti successivi è più comodo `git pull`.

## 5. Configura l'ambiente

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && cp .env.example .env && chmod 600 .env'
sprite file edit outsiders-agent:/home/sprite/outsiders-agent/.env
```

In alternativa apri la console e modifica il file con `vim`:

```bash
sprite console
cd /home/sprite/outsiders-agent
vim .env
```

Valori minimi per la modalità reale:

```env
MOCK_MODE=false
PORT=3000
DB_PATH=./data/outsiders.db
SEC_USER_AGENT=Outsiders Agent nome.cognome@example.com
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=@outsiders_segnali
PINECONE_CONNECTION_ID=<connection id>
PINECONE_INDEX=outsiders-signals
EXA_CONNECTION_ID=<connection id>
LLM_PROVIDER=ollama
OLLAMA_CONNECTION_ID=<connection id>
LLM_MODEL=deepseek-v4.1-flash
SPRITES_GATEWAY_URL=https://api.sprites.dev/v1/gateway
```

`SEC_USER_AGENT` deve contenere un indirizzo email reale. La SEC può bloccare
client anonimi o con User-Agent generici.

Non committare `.env`. Il file è già in `.gitignore`.

## 6. Build e verifica

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm ci'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm run typecheck'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm test'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm run build'
```

Il primo avvio in mock mode è il test più veloce:

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && MOCK_MODE=true PORT=3100 node dist/src/main.js'
```

Lascia il processo in foreground, apri un secondo terminale e verifica:

```bash
sprite exec -- curl -sS http://127.0.0.1:3100/healthz
sprite exec -- curl -sS http://127.0.0.1:3100/api/signals
```

Se usi `sprite exec` con un processo che ascolta una porta, la CLI può fare
port forwarding locale. Per il servizio vero usa il passo successivo.

## 7. Crea il servizio

Un servizio Sprites parte al boot, riparte dopo un crash e riceve il traffico
HTTP della URL dello Sprite. Il comando deve essere un eseguibile, gli argomenti
sono separati da virgole.

```bash
sprite exec -- bash -c 'sprite-env services create outsiders-agent \
  --cmd node \
  --args "--env-file-if-exists=.env,dist/src/main.js" \
  --dir /home/sprite/outsiders-agent \
  --http-port 3000 \
  --no-stream'
```

Note:

- `--http-port 3000` fa instradare la URL dello Sprite alla porta 3000. Senza
  questo flag il proxy usa la 8080.
- Un solo servizio può avere una porta HTTP.
- `--env-file-if-exists=.env` carica il file senza richiedere una dipendenza
  aggiuntiva.
- Non passare token con `--env`: finirebbero nella definizione del servizio.

Controlla:

```bash
sprite exec -- sprite-env services list
sprite exec -- sprite-env services get outsiders-agent
```

Log:

```bash
sprite exec -- tail -n 100 /.sprite/logs/services/outsiders-agent.log
```

Segui in tempo reale:

```bash
sprite exec -- tail -f /.sprite/logs/services/outsiders-agent.log
```

## 8. Esposizione HTTP

La URL è quella di `sprite info`. Di default richiede un token dell'organizzazione.
Per una demo pubblica:

```bash
sprite config update --url-auth public
```

Prima di renderla pubblica controlla che:

- `.env` non sia servito da nessun path statico;
- la status page non mostri segreti;
- l'API esponga solo dati SEC pubblici e valutazioni sintetiche;
- il canale Telegram sia quello previsto.

La status page è read-only e non ha login. Se il repository o i dati diventano
sensibili, torna a `--url-auth sprite` e condividi l'accesso con i giudici in
modo esplicito.

Dopo la demo puoi ripristinare:

```bash
sprite config update --url-auth sprite
```

## 9. Verifica finale

Dall'esterno:

```bash
curl -sS "https://<sprite-url>/healthz"
curl -sS "https://<sprite-url>/api/signals"
curl -sS "https://<sprite-url>/api/events" --max-time 2
```

La prima richiesta può svegliare lo Sprite in uno o due secondi. Il servizio
parte automaticamente.

Sullo Sprite:

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && bash scripts/smoke.sh'
```

Lo smoke test sceglie una porta libera, non tocca il database di produzione e
termina da solo.

## 10. Aggiornare

```bash
sprite checkpoint create --comment "before update"
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && git pull'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm ci && npm run build'
sprite exec -- sprite-env services restart outsiders-agent
```

Se qualcosa va storto:

```bash
sprite checkpoint list
sprite restore <versione>
```

Il checkpoint salva il filesystem, incluso il database. È utile prima di una
modifica rischiosa, ma non sostituisce un backup dei dati.

## 11. Backup del database

```bash
sprite file pull outsiders-agent:/home/sprite/outsiders-agent/data/outsiders.db ./outsiders.db
```

Con SQLite in modalità WAL, copia anche `outsiders.db-wal` se il processo è
attivo, oppure ferma il servizio prima della copia:

```bash
sprite exec -- sprite-env services stop outsiders-agent
sprite file pull -r outsiders-agent:/home/sprite/outsiders-agent/data ./data-backup
sprite exec -- sprite-env services start outsiders-agent
```

## 12. Problemi comuni

| Sintomo | Causa probabile | Rimedio |
|---|---|---|
| il servizio esce subito | variabile obbligatoria mancante | leggi il log, controlla `SEC_USER_AGENT` |
| `EADDRINUSE` | un altro processo sulla 3000 | ferma il processo o cambia `PORT` e `--http-port` |
| `409 another service already has an HTTP port` | due servizi con `--http-port` | elimina o modifica il servizio precedente |
| la URL mostra 502 | servizio non in ascolto sulla porta giusta | `services get`, poi il log |
| EDGAR risponde 403 | User-Agent assente o finto | imposta nome e email reali |
| Telegram non consegna | bot non amministratore o chat id errato | controlla con `getMe` e i permessi del canale |
| Pinecone 404 | path del data plane diverso | verifica la pagina del connettore |
| il database è vuoto dopo un restore | checkpoint precedente al seed | riavvia in mock o rilancia il poll |
| il telefono non apre la URL | `--url-auth sprite` | usa `public` solo per la demo |

## 13. Costi e pausa

Lo Sprite va in pausa quando non riceve traffico. Il servizio non tiene la
macchina accesa da solo: al risveglio riparte. Il database resta su disco. Il
piano gratuito di Hacksgiving è sufficiente per il demo e per pochi giorni di
polling.

Il backfill dalla console `/admin` acquisisce un lease del Task API
(`outsiders-agent-capture`, rinnovato ogni minuto) prima di rispondere `202` e
lo rilascia alla fine. Lo Sprite resta quindi sveglio anche con la tab chiusa.
Lo stato della cattura è persistito in `app_state` dopo ogni giorno: dopo un
riavvio la console mostra `interrotta` e permette di riprendere dal giorno
successivo. Il flusso di polling normale usa un lease separato
(`outsiders-agent-job`).
