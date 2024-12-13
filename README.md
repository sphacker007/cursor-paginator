# cursor-paginator

[![CI](https://github.com/sphacker007/cursor-paginator/actions/workflows/ci.yml/badge.svg)](https://github.com/sphacker007/cursor-paginator/actions/workflows/ci.yml)

![cursor-paginator](assets/hero.png)

A bank transactions API (Express 5, TypeScript, SQLite) that pages through a customer's
transactions with signed keyset cursors, so a scan never skips or repeats a row while card
payments post, pending transactions settle and reversals remove rows. A change-sequence sync feed
covers what a keyset cannot promise, and a model-based test compares both against the offset
baseline that is kept in the API for that purpose.

All data in this repository is synthetic: it comes from a seeded generator (`scripts/generate.ts`).

## The problem

Budgeting apps and accounting integrations page through months of a customer's transactions while
card payments post, pending transactions settle with a different amount and reversals remove rows.
Offset pagination (`LIMIT 25 OFFSET 50`) skips or repeats rows whenever anything changes between
two page requests: an aggregator double-counts spending or misses a payment, and reconciliation
fails on the bank's side of the support ticket.

## How it works

```mermaid
flowchart LR
  W[POST /internal/transactions<br/>settle, reverse, amend] --> TX{{One SQLite transaction}}
  TX --> T[(transactions<br/>idx_txn_keyset)]
  TX --> C[(changes<br/>account_id, seq, txn_id, kind)]
  T --> K[GET /v1/accounts/:id/transactions<br/>signed keyset cursor pages]
  C --> S[GET /v1/accounts/:id/transactions/sync<br/>seq greater than cursor, collapsed per transaction]
  K --> R1[Reader: every row present for the whole scan<br/>appears exactly once, newest first]
  S --> R2[SyncClient: idempotent upserts and deletes<br/>converges to the server state]
```

- **Keyset pages** order booked transactions by `(booked_at DESC, txn_id DESC)`, an immutable and
  unique key. The next page is `WHERE (booked_at, txn_id) < (?, ?)` using the last row returned,
  fetching `limit + 1` rows to compute `has_more`. The cursor is
  `base64url(JSON {v, kid, pos, qh}) + "." + base64url(HMAC-SHA256)`.
  `qh` hashes the account, the endpoint and the normalised filters, so a cursor reused with other
  filters is `400 cursor-query-mismatch`; a modified cursor is `400 cursor-invalid`. Two signing keys
  (`current`, `previous`) are selected by `kid`, so a key can be rotated while old cursors drain;
  a cursor from a retired key is rejected.
- **The guarantee** is precise: every row that is present for the whole scan appears exactly once, in
  order. Rows inserted or backdated during the scan may or may not appear. A settle removes the
  pending row and adds a booked row with a new id and a newer `booked_at`, so a keyset scan that has
  already passed that point does not see it.
- **The sync feed** covers that gap. Every write appends `(account_id, seq, txn_id, kind)` to
  `changes` in the same SQLite transaction. `/sync` returns `{ added, modified, removed,
next_cursor, has_more }` for `seq > cursor.seq`, collapsing several changes to one transaction
  inside a page to its latest state. A settle emits `removed` for the pending id and `added` for the
  booked id. `src/client/syncClient.ts` applies pages as upserts and deletes, so replays are harmless.
- **The offset endpoint** (`/transactions/legacy`) exists only so the two approaches can be compared
  by the demo and the tests.

## Quick start

Requires Node 20 or newer.

```bash
npm install
npm test                 # unit, API and model-based tests
npm run demo             # scripted scan with writes between pages
npm run explain          # EXPLAIN QUERY PLAN for the keyset and offset queries
npm run generate         # writes .tmp/fixture.sqlite (seed 7)
CURSOR_SECRET=change-me npm start   # serves on PORT (default 3000), in-memory database
```

Endpoints (all errors are `application/problem+json`):

| Method and path                            | Purpose                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `GET /v1/accounts/:id/transactions`        | Booked transactions, keyset. `limit` 1-200, `cursor`, `from`, `to`, `min_amount`, `max_amount`, `category` |
| `GET /v1/accounts/:id/transactions/sync`   | Change feed, `limit` and `cursor`                                                                          |
| `GET /v1/accounts/:id/transactions/legacy` | Offset baseline, `limit` and `offset`, same filters                                                        |
| `POST /internal/transactions`              | Create a booked or pending transaction                                                                     |
| `POST /internal/transactions/:id/settle`   | Settle a pending transaction (new booked id, optional new amount)                                          |
| `POST /internal/transactions/:id/reverse`  | Remove a transaction                                                                                       |
| `POST /internal/transactions/:id/amend`    | Change a pending transaction in place                                                                      |

The `/internal` endpoints have no authentication; keep them off the public edge.

## Example output

`npm run demo` scans one account with a page size of 25 against three fresh copies of the seeded
fixture. After page 2, 10 newer rows are inserted, a correction is booked 30 days in the past and a
pending payment is settled with a tip. After page 4, three rows that were already returned are
reversed. For offset and keyset, `expected` is the number of rows that were booked at the start and
never reversed, `seen` is every row returned, `duplicated` is rows returned more than once and
`skipped` is expected rows never returned. For sync the columns compare the final local map with the
server: `seen` is rows that match, `duplicated` is local rows the server no longer has, `skipped` is
server rows that are missing or differ.

```text
scan of acc_1, page size 25
after page 2: 10 newer rows inserted, 1 correction booked 30 days back,
              1 pending payment settled with a tip
after page 4: 3 rows that were already returned are reversed

method              expected  seen  duplicated  skipped
------------------  --------  ----  ----------  -------
offset (legacy)          807   819          11        3
keyset                   807   811           0        0
sync (change feed)       819   819           0        0

offset and keyset rows: expected = booked at the start and never reversed.
sync row (not comparable): expected = rows on the server at the end,
seen = rows that match, duplicated = local rows the server dropped,
skipped = server rows missing or different locally.

sync totals after the feed is drained: client 2106416 pence, server 2106416 pence
```

`npm run explain` prints the query plans:

```text
keyset, first page
  SELECT txn_id, account_id, status, authorised_at, booked_at, amount_pence, merchant, category FROM transactions WHERE account_id = ? AND status = 'booked' ORDER BY booked_at DESC, txn_id DESC LIMIT ?
  -> SEARCH transactions USING INDEX idx_txn_keyset (account_id=?)

keyset, next page
  SELECT txn_id, account_id, status, authorised_at, booked_at, amount_pence, merchant, category FROM transactions WHERE account_id = ? AND status = 'booked' AND (booked_at, txn_id) < (?, ?) ORDER BY booked_at DESC, txn_id DESC LIMIT ?
  -> SEARCH transactions USING INDEX idx_txn_keyset (account_id=? AND (booked_at,txn_id)<(?,?))

keyset, next page with filters
  SELECT txn_id, account_id, status, authorised_at, booked_at, amount_pence, merchant, category FROM transactions WHERE account_id = ? AND status = 'booked' AND booked_at < ? AND category = ? AND (booked_at, txn_id) < (?, ?) ORDER BY booked_at DESC, txn_id DESC LIMIT ?
  -> SEARCH transactions USING INDEX idx_txn_keyset (account_id=? AND booked_at<?)

offset baseline, page 5
  SELECT txn_id, account_id, status, authorised_at, booked_at, amount_pence, merchant, category FROM transactions WHERE account_id = ? AND status = 'booked' ORDER BY booked_at DESC, txn_id DESC LIMIT ? OFFSET ?
  -> SEARCH transactions USING INDEX idx_txn_keyset (account_id=?)
```

## Design decisions

- **Row-value comparison on an immutable key.** `(booked_at, txn_id) < (?, ?)` lets SQLite seek
  straight to the position in `idx_txn_keyset`; the plan above shows an index search with no
  temporary sort. The key is immutable because booked rows are never amended and a settle creates
  a new row instead of changing `booked_at`. The cost is that a settled payment is a different id.
- **Signed, query-bound cursors.** The cursor is opaque and carries the position, so the server stores
  no scan state. The HMAC stops clients from forging positions; `qh` stops a cursor from one
  account or filter set being replayed on another. The cost is that a client cannot jump to an
  arbitrary page, which offset pagination allows.
- **A feed for what keyset cannot promise.** A keyset scan cannot report a backdated insert behind
  its cursor, a settle or a reversal. The `changes` table gives those a total order per account,
  assigned inside the write transaction, and clients converge by applying pages in order. The cost
  is one extra row per write and a client that has to keep state.
- **Collapse on read, not on write.** A sync page reads the current row for each transaction it
  mentions. A transaction that is gone again by then is skipped and its removal arrives in a later
  page, so pages stay small and consistent without storing snapshots.
- **Timestamps have one-second precision.** Instants (`booked_at`, `from`, `to`) are normalised to
  UTC without fractions, so two instants inside the same second are the same value and fall back to
  `txn_id` order. `from` is inclusive and `to` is exclusive (`booked_at >= from AND booked_at < to`).
- **A sync page limit counts change rows.** `limit` caps the `changes` rows read, not the entries
  returned: several changes to one transaction collapse to one entry, and a transaction already gone
  again is skipped, so a page can carry fewer than `limit` entries (even none, with `has_more: true`).
  Keep following `next_cursor` until `has_more` is false.
- **Cursor signatures are canonical.** A signature must be the exact base64url HMAC; anything
  appended is rejected. `createApp` refuses a `previous` key whose `kid` equals `current`'s.
- **Offset kept as a baseline.** `/legacy` is there so the demo and the model test can show the
  failure rather than assert it. It would be removed in a real deployment.
- **Pending rows are in the same table.** One table keeps the sync feed simple at the price of a
  `status = 'booked'` filter on the keyset query.

## Testing

```bash
npm run lint && npm run format:check && npm run typecheck && npm test && npm run build
```

The last full run: 8 test files, 48 tests, all passing (`npm test`, about 30 seconds, most of it the model-based test).

The model-based test (`tests/model.test.ts`) generates 300 random scenarios per property with a fixed
seed. Each scenario interleaves page fetches with inserts, backdated inserts, settles, in-place
amends of pending rows and reversals. The scans use no filters; filters combined with a cursor are
covered by example tests (`tests/keyset.api.test.ts`, `tests/sync.test.ts`), not by the property.
The keyset property (each row present for the whole scan appears exactly once, in strictly
descending order) and the sync property (client map equals the server after the feed is drained)
hold. The same paging property pointed at the offset endpoint fails, and the test asserts that
fast-check reports a counterexample.

## Project layout

```text
src/
  app.ts                 createApp({ db, clock, cursorKeys }), problem+json handling
  server.ts              process entry point
  db.ts                  schema, idx_txn_keyset, changes table
  errors.ts              ApiProblem
  http/                  read routes and internal write routes
  ledger/writes.ts       create, settle, reverse, amend (row and change in one transaction)
  pagination/            cursor.ts (signing), keyset.ts (queries), filters.ts (validation)
  sync/changes.ts        change feed read and per-page collapsing
  client/syncClient.ts   reference consumer of the feed
scripts/                 generate.ts, demo.ts, explain.ts
tests/                   cursor, keyset API, sync, internal writes, query plans, fixture, model, demo
```

## License

MIT

## Maintainer

Currently maintained by **Krutik Patel**, Software Engineer, with experience building financial-services applications and reliable APIs. For project questions or contributions, reach out via [GitHub](https://github.com/krutik-hub), [LinkedIn](https://www.linkedin.com/in/krutik-d-patel/), or [email](mailto:pkrutik816@gmail.com).