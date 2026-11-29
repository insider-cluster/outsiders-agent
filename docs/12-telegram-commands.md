# Telegram Commands

The agent exposes a set of read-only commands in the configured Telegram chat.
The bot uses the webhook when `TELEGRAM_WEBHOOK_URL` is set and falls back to
long polling (`getUpdates`) otherwise.

## List

| Command | What it does |
|---|---|
| `/help` | list of commands |
| `/start` | alias of `/help` |
| `/status` | agent, scheduler, DB and connector status and last error |
| `/signals [n]` | last `n` published signals (default 5, max 10) |
| `/watchlist [n]` | signals in the watchlist |
| `/decisions [n]` | latest final decisions with reason |
| `/candidates [n]` | latest candidates and status |
| `/weights` | current reason weights and samples |
| `/config` | current detection and decision thresholds |
| `/check_now` | start an asynchronous poll right away |
| `/ping` | uptime and mock/live mode |

Examples:

```text
/signals
/signals 10
/decisions 3
```

## Native `/` menu

At startup the app calls `setMyCommands` with the registered commands. When you
type `/` in the chat, Telegram shows the menu with the descriptions. `/start` is
accepted as an alias of `/help` and is not listed separately in the menu. If the
menu does not appear right away, restart the app or wait a few seconds.

The menu is **global** for the bot: if the same bot is used in other chats,
they will see the list but the commands will only respond to authorized chats.

## Webhook

The webhook is configured by environment variables and is registered
automatically at app startup. There are no Telegram commands to
enable or disable it.

```env
TELEGRAM_WEBHOOK_URL=https://<sprite-url>/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=<secret>
TELEGRAM_ALLOWED_CHAT_IDS=<chat id>
```

If `TELEGRAM_WEBHOOK_URL` is present, the app uses the webhook and does not start long
polling. If it is missing, it uses long polling as a fallback.

`/check_now` uses the same asynchronous mechanism: it responds immediately and the poll
continues in the background with a Sprites Task that keeps the Sprite awake.

## Configuration

```env
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat id>
TELEGRAM_ALLOWED_CHAT_IDS=<chat id 1>,<chat id 2>
```

- `TELEGRAM_CHAT_ID` is the delivery chat for alerts.
- `TELEGRAM_ALLOWED_CHAT_IDS` is the command allowlist. If it is empty, only
  `TELEGRAM_CHAT_ID` applies.
- Commands from unauthorized chats are ignored and logged.
- In `MOCK_MODE=true` the command bot is disabled: it makes no network calls.

On the Sprite, the values live in `.env`:

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && chmod 600 .env'
sprite file edit outsiders-agent:/home/sprite/outsiders-agent/.env
```

`TELEGRAM_ALLOWED_CHAT_IDS` is not a credential, but it can stay private if you
prefer not to expose it.

## Polling conflict

The app uses the webhook when configured, otherwise long polling.

If a webhook is set on the bot, `getUpdates` returns `409 Conflict`.
In that case:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/deleteWebhook"
```

The webhook is not managed from Telegram: it is configured with
`TELEGRAM_WEBHOOK_URL` and `TELEGRAM_WEBHOOK_SECRET` and is registered
automatically at startup.

## Security

- The commands are read-only: they do not change thresholds, weights or configuration.
- There is no command to publish signals manually.
- The allowlist must be set before making the bot public.
- The bot token stays in `.env` or a secret store, not in the status page and not
  in the logs.
- The responses include only data already present in the DB and public SEC links.
