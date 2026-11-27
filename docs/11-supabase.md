# Database Supabase

L'app usa **SQLite in mock/test** e **Supabase Postgres in produzione**. Il
backend viene scelto da `src/db-factory.ts`:

- `MOCK_MODE=true` → SQLite, demo offline e test deterministici;
- `MOCK_MODE=false` + `DATABASE_URL` → Supabase Postgres;
- `MOCK_MODE=false` senza `DATABASE_URL` → SQLite locale (comportamento legacy).

## Perché Postgres

SQLite su Fly richiede una sola macchina e un volume persistente. Con Supabase
Postgres il database è gestito, persistente e raggiungibile da più processi.
Questo risolve il problema del volume, ma **non** il polling duplicato: due
istanze dell'agent farebbero comunque due poll EDGAR. Per più istanze serve un
lock distribuito (per esempio un advisory lock Postgres) oppure un solo poller.

## Progetto e schema

Configurazione attuale:

```text
progetto: promemoria (eu-west-1)
schema:   outsiders_agent
ruolo:    outsiders_agent
host:     aws-0-eu-west-1.pooler.supabase.com:6543
database: postgres
```

Il ruolo è limitato allo schema `outsiders_agent`. Non usa la service role key
e non tocca lo schema `public` né le tabelle degli altri progetti.

Le tabelle vengono create in modo idempotente all'avvio da `src/db-pg.ts`:

```text
purchases, signals, seen_filings, deliveries, evals,
correlation_state, candidates, news_items, agent_decisions,
weights, weight_history, feedback_applied
```

## Connessione

La stringa va nel secret Fly `/ .env`:

```env
DATABASE_URL=postgresql://outsiders_agent.<project-ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:6543/postgres
```

Su Fly:

```bash
fly secrets set DATABASE_URL="postgresql://..." -a outsiders-agent
```

Il pooler Supabase usa la modalità transaction. Il ruolo ha
`search_path=outsiders_agent,public`, quindi le query possono usare nomi non
qualificati. In alternativa si possono qualificare le tabelle come
`outsiders_agent.candidates`.

## Codice

| File | Ruolo |
|---|---|
| `src/db.ts` | backend SQLite sincrono, usato da mock e test |
| `src/db-pg.ts` | backend Postgres asincrono con `pg` |
| `src/db-interface.ts` | contratto comune `AgentDb` |
| `src/db-factory.ts` | scelta SQLite/Postgres |

Le query sono le stesse dei due backend; `db-pg.ts` traduce i placeholder `?`
in `$1..$n` e usa `ON CONFLICT` per l'idempotenza. Le transazioni usano un
client dedicato del pool.

## Migrazione dei dati

Alla data di questo documento la produzione era ancora su SQLite ephemeral,
quindi non c'è uno storico da importare. Se in futuro serve migrare un database
SQLite:

1. esporta le righe con `sqlite3 data/outsiders.db ".dump"`;
2. importa nelle tabelle Postgres rispettando le chiavi primarie;
3. verifica `seen_filings`, `deliveries`, `evals` e `candidates`;
4. non copiare `deliveries` se vuoi evitare dedupe Telegram ereditata.

## Sprites Supabase connector

Il connettore Sprites **Supabase Database** espone la REST API PostgREST e
richiede che la chiamata arrivi da uno Sprite (identità Fly). Questa app gira su
una macchina Fly, non su uno Sprite, quindi non può usarlo. Per questo il
backend usa Postgres diretto con `pg`.

## Limiti

- Il pooler in transaction mode non conserva stato di sessione tra query; il
  `search_path` è impostato a livello di ruolo.
- Le tabelle sono TEXT/INTEGER/DOUBLE PRECISION, non tipi Postgres avanzati.
- Non ci sono migrazioni numerate: lo schema è idempotente ma non versionato.
- I test automatici usano SQLite; il backend Postgres va verificato con un test
  di integrazione prima del deploy.
- Il ruolo `outsiders_agent` non deve avere accesso ad altri schemi.
