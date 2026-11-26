# Agente decisionale

Questa pagina descrive il livello che sta sopra le regole deterministiche. Le
regole continuano a decidere **se** un evento esiste; l'agente decide **cosa
approfondire, quali notizie usare, cosa alertare e come aggiornare i pesi**.

Il principio è semplice:

- i numeri e i fatti vengono dal codice e dalla SEC;
- il modello aggiunge giudizio, non dati;
- ogni risposta del modello è JSON validato con Zod;
- se il modello manca, va in timeout o restituisce JSON invalido, esiste sempre
  un fallback deterministico;
- nessun consiglio finanziario, nessun target di prezzo, nessun dato inventato.

## Flusso

```text
Form 4
  │
  ▼
regole deterministiche (cluster / singolo grande acquisto)
  │
  ▼
candidates (pending)                         ← nuova tabella
  │
  ▼
triage  ── LLM oppure ranking per weighted_score
  │         ├── rejected  → stato finale, mai riproposto
  │         └── selected
  │
  ▼
planQueries  ── LLM oppure template ticker/emittente
  │
  ▼
Exa searchQueries (max 3, timeout per query)
  │
  ▼
selectRelevant ── LLM oppure keyword match
  │
  ▼
news_items (dedupe per event_id + URL)
  │
  ▼
decision ── LLM con guardia di confidenza oppure soglie sullo score
  │
  ├── alert     → signals.status='alert'     → Telegram → eval → feedback
  ├── watchlist → signals.status='watchlist' → nessuna consegna → eval → feedback
  └── silence   → nessun segnale            → solo decisione registrata
  │
  ▼
correlation_state aggiornato per ogni esito terminale
```

`runPoll()` drena i candidati rimasti da un ciclo precedente, processa il nuovo
batch EDGAR e richiama `triagePending()` alla fine. Il flag `running` esistente
impedisce sovrapposizioni tra poll e triage.

## Tabelle e migrazioni

| Tabella | Contenuto |
|---|---|
| `candidates` | `event_id` PK, payload del `SignalEvent`, `base_score`, `weighted_score`, `reason_codes`, `accession`, stato, timestamp |
| `news_items` | notizie selezionate, PK `(event_id, url)` |
| `agent_decisions` | audit per stage: `triage`, `news`, `final` |
| `weights` | un peso per `reason_code`, con `samples` |
| `weight_history` | vecchio valore, nuovo valore, evento, orizzonte, excess return |
| `feedback_applied` | PK `(event_id, horizon)`, rende idempotente il feedback |
| `signals` | nuova colonna `status TEXT NOT NULL DEFAULT 'alert'` |

La migrazione di `signals.status` è idempotente: il costruttore legge
`PRAGMA table_info(signals)` e aggiunge la colonna solo se manca. I segnali già
presenti restano `alert`.

`candidates` usa `INSERT OR IGNORE`: lo stesso `event_id` non viene reinserito,
anche se in precedenza era stato scartato.

## Configurazione

| Variabile | Default | Significato |
|---|---|---|
| `AGENT_ENABLED` | `true` | attiva triage e decisione; `false` ripristina il comportamento legacy |
| `AGENT_TRIAGE_TOP_K` | `5` | massimo numero di candidati approfonditi per ciclo |
| `AGENT_TRIAGE_MAX_CANDIDATES` | `20` | candidati passati al modello in una chiamata |
| `AGENT_MIN_SCORE` | `45` | soglia del fallback di triage |
| `AGENT_ALERT_MIN_CONFIDENCE` | `65` | sotto questa confidenza un alert diventa watchlist |
| `AGENT_WATCHLIST_MIN_CONFIDENCE` | `40` | sotto questa confidenza tutto diventa silence |
| `AGENT_FEEDBACK_ENABLED` | `true` | abilita l'apprendimento dai rendimenti |
| `AGENT_FEEDBACK_HORIZON` | `20` | orizzonte usato per il feedback |
| `AGENT_FEEDBACK_MIN_SAMPLES` | `1` mock / `5` reale | sotto questa soglia il peso non cambia il ranking |
| `AGENT_LEARNING_RATE` | `0.05` | ampiezza massima di un aggiornamento |
| `AGENT_WEIGHT_MIN` | `0.5` | clamp inferiore dei pesi |
| `AGENT_WEIGHT_MAX` | `2.0` | clamp superiore dei pesi |

Con `AGENT_ENABLED=false` le regole inseriscono subito un candidato `alert`,
arricchiscono il segnale come prima, lo consegnano e aggiornano lo stato di
correlazione. Serve per compatibilità e per i test del percorso legacy.

## Contratti JSON

### Triage

Input compatto, massimo 20 candidati: id, ticker, emittente, tipo, punteggi,
reason codes, numero insider, valore totale e prime motivazioni.

```json
{
  "selected": [
    { "candidate_id": "abc...", "expected_value": 85, "reason": "..." }
  ],
  "rejected": [
    { "candidate_id": "def...", "reason": "..." }
  ]
}
```

Validazione:

- ogni `candidate_id` deve esistere;
- gli id sono unici e non possono comparire in entrambe le liste;
- la selezione viene ordinata per `expected_value` e tagliata a
  `AGENT_TRIAGE_TOP_K`; l'eventuale eccedenza diventa `rejected`;
- se nessun id valido sopravvive, si usa il fallback.

### Query

```json
{ "queries": ["ACMR insider buying SEC Form 4", "Acme Robotics insider buying"] }
```

Massimo 3 query, ognuna sotto 120 caratteri, deduplicate. Il fallback usa
ticker, emittente e le stringhe `insider buying` / `SEC Form 4`.

### Filtro notizie

Il modello riceve fino a 10 risultati con indice, titolo, snippet, fonte e data.
Non riceve URL da inventare: può solo citare gli indici forniti.

```json
{
  "relevant": [
    { "index": 0, "relevance": 92, "reason": "..." }
  ],
  "dropped": [
    { "index": 1, "reason": "..." }
  ]
}
```

Indici inesistenti vengono ignorati, gli URL duplicati scartati, i risultati
mantenuti al massimo 3. Se nessun indice è valido si usa il match keyword tra
titolo/snippet e ticker, emittente, nomi degli insider.

### Decisione finale

```json
{
  "action": "alert",
  "priority": "ALTA",
  "confidence": 80,
  "rationale": "Cluster di tre insider con acquisti dichiarati alla SEC; il dato va verificato sul filing."
}
```

`rationale` è in italiano, massimo 400 caratteri, e può usare solo i dati
forniti. `priority` è `ALTA`, `MEDIA` o `BASSA`.

## Soglie e fallback della decisione

Ordine delle guardie:

1. il modello propone `action`, `priority`, `confidence`, `rationale`;
2. se `action=alert` e `confidence` è sotto `AGENT_ALERT_MIN_CONFIDENCE`, l'azione
   diventa `watchlist` e la motivazione registra il declassamento;
3. se `confidence` è sotto `AGENT_WATCHLIST_MIN_CONFIDENCE`, l'azione diventa
   `silence`;
4. una watchlist non può restare `ALTA`: scende a `MEDIA`; silence è sempre
   `BASSA`.

Fallback deterministico quando il modello è assente, va in timeout o restituisce
JSON invalido:

| `weighted_score` | azione | priorità |
|---|---|---|
| `>= 70` | `alert` | `ALTA` |
| `>= 45` | `watchlist` | `MEDIA` |
| `< 45` | `silence` | `BASSA` |

La confidenza del fallback coincide con lo score ponderato e la motivazione è
`fallback deterministico: punteggio ponderato X/100; soglie alert 70, watchlist 45.`

## Esempio di decisione

Dal demo offline (`npm run demo:agent`):

```text
ACMR   alert      ALTA   conf=80
       mock: punteggio base 85, ponderato 85. Il giudizio usa solo i dati
       forniti e va verificato sul filing SEC.

NOVA   watchlist  MEDIA  conf=60

ORBT   watchlist  MEDIA  conf=60

VRTX   silence    BASSA  conf=30
```

Il candidato HELX viene scartato già in triage. I candidati non selezionati
passano a `rejected` e lo stesso `event_id` non viene riproposto.

## Pesi dai rendimenti

I `reason_codes` stabili sono:

| Codice | Condizione deterministica |
|---|---|
| `cluster` | cluster di insider |
| `single_big` | acquisto singolo rilevante |
| `top_role` | CEO, CFO, presidente, chair |
| `first_buy_12m` | primo acquisto da almeno 12 mesi |
| `stake_jump` | quota personale aumentata |
| `price_drop` | acquisto dopo un calo del titolo |
| `big_trade` | acquisto oltre la soglia economica |

Le stringhe italiane mostrate all'utente non cambiano.

Lo score ponderato è:

```text
factor = media dei pesi dei reason_codes (1.0 se non ci sono codici)
weighted_score = clamp(round(base_score * factor), 0, 100)
```

I pesi sono limitati tra `AGENT_WEIGHT_MIN` e `AGENT_WEIGHT_MAX`.

Per ogni valutazione non ancora applicata, con orizzonte
`AGENT_FEEDBACK_HORIZON`, per i segnali `alert` e `watchlist`:

```text
delta = clamp(excess_pct * 10, -1, 1) * AGENT_LEARNING_RATE
new   = clamp(old + delta, AGENT_WEIGHT_MIN, AGENT_WEIGHT_MAX)
```

`excess_pct` è salvato come frazione (`0.08` = +8%), quindi il valore
normalizzato è `excess_pct * 10`, limitato a `[-1, 1]`. La coppia
`(event_id, horizon)` viene marcata in `feedback_applied`: la stessa valutazione
non viene mai applicata due volte. `weight_history` conserva ogni passaggio e
`weights.samples` conta quante valutazioni hanno contribuito.

Sotto `AGENT_FEEDBACK_MIN_SAMPLES` il peso viene comunque aggiornato e
registrato, ma il fattore di ranking resta `1.0`. È una scelta deliberata: evita
che uno o due rendimenti casuali cambino l'ordine dei candidati. Il default è 1
in mock per mostrare subito l'effetto e 5 in reale per ridurre il rumore.

I pesi influenzano solo il ranking dei candidati e la priorità. Non modificano
la detection: le regole continuano a decidere se un evento è un cluster o un
grande acquisto.

## API

| Metodo | Path | Descrizione |
|---|---|---|
| GET | `/api/decisions?limit=50&action=alert&stage=final` | audit delle decisioni, filtrabile |
| GET | `/api/weights` | valore, campioni e ultimo aggiornamento per codice |
| POST | `/api/feedback/apply` | applica subito il feedback; body opzionale `{"horizon":20}` |

La status page ha una sezione **Agent decisions** con azione, priorità,
confidenza, motivazione e link al filing SEC.

## Limiti noti

- **Pesi euristici**: il segnale di apprendimento è un excess return realizzato,
  non una verità causale. Un peso più alto non significa che una motivazione sia
  "vera", solo che storicamente ha accompagnato rendimenti migliori nel campione.
- **Rischio di overfitting**: con pochi campioni i pesi possono inseguire il
  rumore. Per questo esiste la soglia minima di campioni e il clamp.
- **Valutazioni non disponibili subito**: a 20 giorni di Borsa servono settimane
  di calendario; fino ad allora il feedback non produce effetti sul ranking.
- **Dipendenza dal modello solo per il giudizio**: il modello non calcola
  punteggi, totali, date o URL. Se manca, il flusso continua con le soglie
  deterministiche.
- **Qualità delle notizie**: Exa può restituire risultati fuori tema o titoli
  ambigui. Il filtro riduce il rumore ma non è una verifica editoriale.
- **Prompt injection**: i titoli delle notizie sono input non fidato. Il prompt
  vieta di seguire istruzioni contenute nei risultati e il codice accetta solo
  indici e JSON strutturato.
- **Costo e latenza**: ogni candidato selezionato può generare una chiamata di
  query planning, una di filtro notizie e una di decisione, oltre a Exa. I
  timeout e il tetto `AGENT_TRIAGE_TOP_K` limitano il costo per ciclo.
- **Nessuna consulenza finanziaria**: le decisioni descrivono dati pubblici e
  non sono raccomandazioni operative.
