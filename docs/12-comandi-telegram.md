# Comandi Telegram

L'agent espone un set di comandi read-only nella chat Telegram configurata.
I comandi usano long polling (`getUpdates`), quindi non serve un webhook.

## Elenco

| Comando | Cosa fa |
|---|---|
| `/help` | elenco dei comandi |
| `/start` | alias di `/help` |
| `/status` | stato agent, scheduler, DB, connettori e ultimo errore |
| `/signals [n]` | ultimi `n` segnali pubblicati (default 5, max 10) |
| `/watchlist [n]` | segnali in watchlist |
| `/decisions [n]` | ultime decisioni finali con motivazione |
| `/candidates [n]` | ultimi candidati e stato |
| `/weights` | pesi correnti delle motivazioni e campioni |
| `/config` | soglie correnti di detection e decisione |
| `/check_now` | avvia subito un poll asincrono |
| `/ping` | uptime e modalità mock/live |

Esempi:

```text
/signals
/signals 10
/decisions 3
```

## Menu nativo `/`

All'avvio l'app chiama `setMyCommands` con l'elenco precedente. Quando scrivi
`/` nella chat, Telegram mostra il menu con le descrizioni. Se il menu non
compare subito, riavvia l'app o attendi qualche secondo.

Il menu è **globale** per il bot: se lo stesso bot viene usato in altre chat,
vedranno l'elenco ma i comandi risponderanno solo alle chat autorizzate.

## Webhook

Il webhook è configurato da variabili d'ambiente e viene registrato
automaticamente all'avvio dell'app. Non ci sono comandi Telegram per
attivarlo o disattivarlo.

```env
TELEGRAM_WEBHOOK_URL=https://<sprite-url>/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=<secret>
TELEGRAM_ALLOWED_CHAT_IDS=<chat id>
```

Se `TELEGRAM_WEBHOOK_URL` è presente, l'app usa il webhook e non avvia il long
polling. Se manca, usa il long polling come fallback.

`/check_now` usa lo stesso meccanismo asincrono: risponde subito e il poll
continua in background con un Task Sprites che tiene acceso lo Sprite.

## Configurazione

```env
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat id>
TELEGRAM_ALLOWED_CHAT_IDS=<chat id 1>,<chat id 2>
```

- `TELEGRAM_CHAT_ID` è la chat di consegna degli alert.
- `TELEGRAM_ALLOWED_CHAT_IDS` è la allowlist dei comandi. Se è vuota, vale solo
  `TELEGRAM_CHAT_ID`.
- I comandi di chat non autorizzate vengono ignorati e loggati.
- In `MOCK_MODE=true` il bot dei comandi è disabilitato: non fa chiamate di rete.

Su Fly:

```bash
fly secrets set TELEGRAM_BOT_TOKEN="..." -a outsiders-agent
fly secrets set TELEGRAM_CHAT_ID="..." -a outsiders-agent
fly secrets set TELEGRAM_ALLOWED_CHAT_IDS="..." -a outsiders-agent
```

`TELEGRAM_ALLOWED_CHAT_IDS` non è una credenziale, ma può restare un secret se
preferisci non esporla.

## Webhook

L'app usa long polling oppure webhook.

Se sul bot è impostato un webhook, `getUpdates` restituisce `409 Conflict`.
In quel caso:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/deleteWebhook"
```

Il webhook non si gestisce da Telegram: si configura con
`TELEGRAM_WEBHOOK_URL` e `TELEGRAM_WEBHOOK_SECRET` e viene registrato
automaticamente all'avvio.

## Sicurezza

- I comandi sono read-only: non cambiano soglie, pesi o configurazione.
- Non c'è un comando per pubblicare segnali manualmente.
- La allowlist va impostata prima di rendere pubblico il bot.
- Il token del bot resta in un secret, non nella status page e non nei log.
- Le risposte includono solo dati già presenti nel DB e link SEC pubblici.
