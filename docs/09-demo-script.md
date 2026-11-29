# Demo script (90 seconds)

## Before recording

- Build already done: `npm run build`.
- Mock server already started: `npm run dev`.
- A second terminal ready in the project directory.
- Telegram channel open with at least one real message.
- Fly.io dashboard open on the Pinecone connector page.
- Desktop notifications off, terminal history clean.
- `.env` closed and no token visible.
- Browser in window mode, zoom at 110% so it is readable from mobile.
- Backup video ready, in case the network or the Sprite misbehaves.

The Sprite URL must be replaced with `<sprite-url>`.

## Run sheet

### 0:00 - 0:08 · Opening

Screen: status page with the signals and the **Agent decisions** section.

Voice:

> This is Outsiders Agent. It reads SEC Form 4 filings, turns insider
> purchases into candidates, triages them, searches for news with Exa and
> decides whether to alert, watchlist or stay silent. It runs on a Sprite and
> uses the Sprites connectors.

### 0:08 - 0:25 · What you see

Screen: scroll two cards and the decisions table. Highlight action, priority,
confidence, reason and SEC link.

Voice:

> Every signal has a priority, the number of insiders, the total invested and the
> reasons. The Agent decisions section shows what the agent chose and why. The
> score is a measure of strength, not advice.

### 0:25 - 0:42 · Triage and decision

Terminal:

```bash
node dist/src/demo-agent.js
```

Screen: show the five candidates, the 4+1 triage and the four final decisions
with one alert, one watchlist and one silence.

Voice:

> In mock mode no credentials are needed. Five candidates, four selected, one
> discarded. Only the alert is delivered; the watchlist stays monitored and the
> silence produces no signal.

### 0:42 - 0:58 · The real channel

Screen: switch to Telegram, show the real message. Open the SEC link if the
network allows it.

Voice:

> This is the real channel. The message contains the link to the SEC filing and a
> disclaimer. Delivery is tracked per chunk, so a retry does not duplicate the
> message.

### 0:58 - 1:12 · Connectors and status

Terminal:

```bash
curl -s "https://<sprite-url>/healthz"
```

Screen: highlight `mock_mode`, `connectors`, `scheduler`.

Then the Fly.io dashboard, connector page.

Voice:

> Here you see the status of the connectors. The Pinecone key is not on the
> Sprite: the request goes through the Sprites gateway, which applies the policy.
> In mock the connectors are disabled and there is no network traffic.

### 1:12 - 1:20 · Evaluation

Screen: back to the status page or show the demo output with the returns.

Voice:

> Every signal is measured at one, five, twenty and sixty trading days against
> SPY. In mock the series is synthetic and is labeled as such. In real mode it
> uses public prices.

### 1:20 - 1:30 · Closing

Screen: status page, then the project tag.

Voice:

> The code is private, the documentation is in English and the mock path works
> without keys. Outsiders Agent, Hacksgiving 2026.

## Commands to have ready

```bash
cd /home/sprite/outsiders-agent
node dist/src/demo-agent.js
node dist/src/demo.js
curl -s "https://<sprite-url>/healthz"
curl -s "https://<sprite-url>/api/signals?limit=2"
curl -s "https://<sprite-url>/api/decisions?stage=final"
curl -s "https://<sprite-url>/api/weights"
```

Avoid `npm run demo:agent` and `npm run demo` while recording: they rebuild and
add dead seconds. If you must use them, cut that part.

## What not to show

- The contents of `.env`.
- Tokens, connection ids, full gateway URLs.
- The keys dashboard or the token creation page.
- Logs with sensitive headers or URLs.
- A terminal with a command history containing secrets.
- Promises of returns or buy recommendations.

## Plan B

If the public URL does not respond:

1. use the local recording with `npm run dev`;
2. show the payload with `node dist/src/demo.js`;
3. show a screenshot of the Telegram channel;
4. show a screenshot of `/healthz` with the connectors `ready`;
5. explain that the Sprite is reachable but requires authentication.

If Telegram does not respond, the printed payload is still proof of the format.
If Pinecone is slow, do not open the dashboard live: use the screenshot.

## 30-second version

For a social post or for the form:

> Outsiders Agent reads SEC Form 4 filings, turns insider purchases into
> candidates, triages them, filters news with Exa and decides whether to alert,
> watchlist or stay silent. Only alerts go to Telegram; the weights update with
> the returns. Mock demo without credentials.

## After recording

- Check that there are no tokens in the frame.
- Upload the video with a clear title.
- Put the link in the form and in the post.
- Verify the link in incognito.
- Save a local copy of the video.
