# Segnali SEC

## Form 4 in breve

Il Form 4 è la comunicazione che un insider di una società quotata negli Stati
Uniti deposita alla SEC quando compra o vende titoli dell'emittente. Gli insider
sono amministratori, dirigenti con responsabilità e azionisti sopra il 10%.

Il deposito avviene entro due giorni lavorativi dall'operazione. Il documento
contiene:

- emittente, CIK e ticker;
- uno o più firmatari, con ruolo e CIK;
- una tabella di transazioni non derivate, per esempio azioni ordinarie;
- una tabella di transazioni derivate, per esempio opzioni;
- eventuali note, tra cui la dichiarazione di un piano 10b5-1.

I codici più comuni:

| Codice | Significato | Trattamento |
|---|---|---|
| `P` | acquisto sul mercato aperto | tenuto |
| `S` | vendita sul mercato aperto | tenuto, non genera segnale |
| `M` | esercizio di opzione | ignorato |
| `A` | assegnazione o premio | ignorato |
| `F` | ritenuta fiscale | ignorato |
| `G` | regalo | ignorato |

Outsiders genera segnali solo dagli acquisti `P`. Le vendite vengono parsate e
salvate perché servono a ricostruire la storia, ma non sono un segnale.

## Normalizzazione

Regole del parser, allineate all'ingestor di riferimento:

- si leggono solo transazioni **non derivate**;
- si tengono solo i codici `P` e `S`;
- si usa il prezzo per azione e il numero di azioni, quindi
  `valore = azioni × prezzo`, arrotondato a due decimali;
- un prezzo a zero resta zero: non viene inventato un prezzo di mercato;
- con più firmatari si usa il primo e si aggiunge `(+N)` al nome, come nel
  reference;
- il ruolo è composto da titolo dirigenziale, consigliere e azionista sopra il
  10%, in italiano;
- le opzioni e la tabella derivata non entrano mai nel risultato;
- un documento malformato restituisce una lista vuota, non un'eccezione;
- il ticker `NONE` diventa stringa vuota.

La quota personale è calcolata come variazione rispetto alle azioni possedute
prima dell'operazione:

```text
prima = azioni_dopo - azioni (acquisto)
variazione = azioni / prima × 100
```

Per una vendita il segno è negativo e la formula usa `prima = azioni_dopo +
azioni`. Un acquisto che aumenta la quota di almeno il 25% è un segnale di
convinzione.

## Regola del cluster

Un cluster esiste quando, per lo stesso emittente:

1. ci sono almeno `CLUSTER_MIN_INSIDERS` insider distinti;
2. ogni insider ha almeno un acquisto con valore maggiore o uguale a
   `MIN_BUY_CLUSTER`;
3. la somma di tutti gli acquisti degli insider qualificati nella finestra è
   maggiore o uguale a `MIN_TOTAL`.

La finestra è inclusiva e si calcola all'indietro dalla data dell'operazione che
ha attivato la valutazione:

```text
inizio = data_fine - CLUSTER_DAYS giorni
trade_date BETWEEN inizio AND data_fine
```

Dettagli importanti:

- un insider conta una sola volta, anche con più acquisti;
- un insider sotto la soglia minima non entra nel cluster, ma non blocca gli
  altri;
- una volta qualificato, il suo totale include **tutti** gli acquisti della
  finestra, anche quelli sotto la soglia;
- il totale mostrato è la somma dei qualificati, non il totale dell'emittente;
- il ruolo mostrato è quello dell'acquisto più recente;
- l'accession mostrata è quella dell'acquisto più recente.

### Esempio

Con i default, `CLUSTER_DAYS=5`, `MIN_BUY_CLUSTER=10.000`,
`MIN_TOTAL=500.000`, `CLUSTER_MIN_INSIDERS=2`:

| Insider | Acquisti nella finestra | Qualificato | Totale |
|---|---|---|---|
| A, CEO | 300.000 | sì | 300.000 |
| B, consigliere | 8.000 + 280.000 | sì, per il secondo | 288.000 |
| C, CFO | 320.000 | sì | 320.000 |

Il cluster ha 3 insider e 908.000 USD di totale. Senza C avrebbe 2 insider e
588.000 USD, comunque sopra la soglia. Se B avesse solo 8.000, non sarebbe
qualificato e il cluster avrebbe 2 insider.

### Perché il totale può non bastare

Il totale da solo non è un segnale: un solo insider può comprare 600.000 USD. La
regola richiede persone diverse, perché l'ipotesi è che più soggetti con
informazioni indipendenti arrivino alla stessa conclusione nella stessa
finestra.

## Regola del singolo grande acquisto

Un singolo acquisto è significativo quando supera `BIG_TRADE` e soddisfa almeno
una delle tre condizioni:

- **primo acquisto da 12 mesi**: non esiste un acquisto precedente dello stesso
  insider sullo stesso emittente, oppure l'ultimo è più vecchio di 365 giorni;
- **salto di quota**: la quota personale cresce di almeno `STAKE_JUMP_PCT`
  punti percentuali;
- **vertice aziendale**: ruolo o titolo contiene CEO, chief executive, CFO,
  chief financial, president o chair.

La regola si spegne con `SINGLE_BIG_ENABLED=false`. Non richiede il cluster: un
solo acquisto da 2 milioni fatto dal CEO di un'azienda piccola è già un segnale.

Un acquisto grande di un consigliere senza prima volta e senza salto di quota
non è un segnale. È una scelta conservativa: senza uno dei tre elementi manca
una ragione forte per distinguerlo da un normale ribilanciamento.

## Deduplica e stato

Lo stato di correlazione ha una chiave e una scadenza:

| Tipo | Chiave |
|---|---|
| cluster | `cluster:cik:<issuer_cik>` oppure `cluster:name:<nome>` |
| singolo | `single:cik:<issuer_cik>:<owner_key>` |

Comportamento:

- un cluster con lo stesso numero di membri non viene ripubblicato;
- un cluster viene ripubblicato quando il numero di membri cresce;
- dopo `EXPIRE_DAYS` giorni lo stato scade e lo stesso cluster può uscire di
  nuovo;
- un singolo acquisto non viene ripubblicato finché lo stato è valido;
- la scadenza viene rinnovata a ogni pubblicazione.

La scadenza evita che un cluster resti bloccato per sempre, ma non trasforma un
vecchio segnale in uno nuovo: il testo e la finestra restano quelli calcolati al
momento della valutazione.

## Event id deterministico

Per un cluster:

```text
event_id = sha1(
  "cluster" | ticker | window_days | owner_cik_1 | ... | owner_cik_n
)[0..32]
```

I membri sono ordinati e deduplicati. Per un singolo:

```text
event_id = sha1("single" | ticker | owner_key | trade_date)[0..32]
```

L'id non dipende dal totale, dall'accession, dall'ora di esecuzione o dal numero
di tentativi. Un riavvio o un retry non possono creare un duplicato.

Il correlator di riferimento includeva anche conteggio, totale, ultima accession
e, per il singolo, un bucket orario. Qui la formula è volutamente più stretta,
come richiesto: membri, ticker e finestra. La conseguenza è che un aumento del
totale a parità di membri non genera un nuovo id, mentre l'aggiunta di un membro
sì. È il comportamento desiderato per il canale.

## Score e priorità

Lo score da 0 a 100 misura la forza del segnale, non è un consiglio:

| Elemento | Punti |
|---|---|
| base | 15 |
| totale ≥ 200k, 500k, 1M | +10 per soglia |
| almeno 2 insider | +25, più 5 per ogni insider oltre il secondo, fino a +10 |
| vertice aziendale | +15 |
| salto di quota | +10 |
| primo acquisto da 12 mesi | +5 |
| calo del titolo nell'ultimo mese | +10 |
| market cap sotto 2 miliardi e totale ≥ 100k | +5 |

Priorità: `ALTA` da 70, `MEDIA` da 45, `BASSA` sotto 45.

Il calo a un mese è implementato ma dipende da un arricchimento prezzi che in
questo scaffold non è collegato. Senza quel dato il motivo non compare e i punti
non vengono assegnati.

## Payload del segnale

Campi principali:

- `event_id`, `generated_at`, `kind`, `source`;
- `ticker`, `issuer_cik`, `issuer_name`;
- `insider_count`, `total_value`, `window_days`;
- `members`, con nome, ruolo, valore, data e accession;
- `reasons`, in italiano, per il canale;
- `score`, `priority`, `title`, `summary`;
- `explanation`, `news`, `similar`, aggiunti dall'agent;
- `accession`, `sec_url`;
- `synthetic`, true solo per il demo.

La status page e l'API espongono lo stesso payload, più `delivered` calcolato
dalla tabella delle consegne.

## Limiti dei dati SEC

- Un Form 4 può arrivare in ritardo o essere corretto con un `4/A`.
- Un piano 10b5-1 può spiegare un acquisto programmato: il flag viene salvato,
  ma non esclude il segnale.
- Il prezzo dichiarato può essere arrotondato o riferito a un prezzo medio.
- I ticker cambiano, gli ADR e le classi multiple richiedono attenzione.
- Un acquisto può essere compensazione o esercizio, non convinzione.
- La SEC non fornisce un prezzo di chiusura: la valutazione usa un'API pubblica
  separata.
- Il fuso orario della SEC è Washington, quello della finestra è la data di
  negoziazione dichiarata.

Per questo il messaggio include sempre il link al documento SEC e un disclaimer.

## Test

`test/cluster.test.ts` copre:

- cluster sopra e sotto le soglie;
- insider sotto la soglia minima;
- somma di più acquisti dello stesso insider;
- stabilità dell'`event_id` al variare dell'ordine e dell'ora;
- indipendenza dell'id dal totale;
- deduplica, scadenza e nuovo membro;
- singolo acquisto con ruolo, primo acquisto, salto di quota;
- assenza dei tre requisiti;
- spegnimento della regola singola;
- acquisti non statunitensi.

`test/form4.test.ts` copre acquisto, vendita, più firmatari, option grant,
documento SGML e input malformato. `test/config.test.ts` verifica il default mock,
la validazione del User-Agent e la derivazione degli URL dei connettori.
`test/telegram.test.ts` copre escape HTML, split a 4096 caratteri e deduplica
della consegna simulata.
