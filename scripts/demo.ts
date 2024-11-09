import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { SyncClient } from '../src/client/syncClient.js';
import { openDatabase, type Db } from '../src/db.js';
import type { SyncPage, Transaction } from '../src/types.js';
import { NOW, PLANTED, generate } from './generate.js';

const ACCOUNT = 'acc_1';
const LIMIT = 25;
const KEYS = { current: { kid: 'demo', secret: 'demo-secret' } };

interface Setup {
  db: Db;
  base: string;
  close: () => Promise<void>;
}

async function start(): Promise<Setup> {
  const db = openDatabase();
  generate(db);
  const app = createApp({ db, clock: () => new Date(NOW), cursorKeys: KEYS });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    db,
    base,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function call<T>(base: string, path: string, method = 'GET', body?: object): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

const bookedIds = (db: Db): Set<string> =>
  new Set(
    (
      db
        .prepare("SELECT txn_id FROM transactions WHERE account_id = ? AND status = 'booked'")
        .all(ACCOUNT) as { txn_id: string }[]
    ).map((r) => r.txn_id),
  );

/** Writes that land after page 2: 10 newer rows, a backdated correction and a settle with a tip. */
async function writesAfterPageTwo(s: Setup): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await call(s.base, '/internal/transactions', 'POST', {
      account_id: ACCOUNT,
      txn_id: `t-demo-new-${i}`,
      amount_pence: 1500 + i,
      merchant: 'Corner Market',
      category: 'groceries',
    });
  }
  await call(s.base, '/internal/transactions', 'POST', PLANTED.correction);
  await call(s.base, `/internal/transactions/${PLANTED.tipPendingId}/settle`, 'POST', {
    booked_txn_id: PLANTED.tipBookedId,
    amount_pence: PLANTED.tipSettledAmountPence,
  });
}

/** Writes that land after page 4: three rows that were already returned are reversed. */
async function reverseThree(s: Setup, ids: string[]): Promise<string[]> {
  for (const id of ids) await call(s.base, `/internal/transactions/${id}/reverse`, 'POST');
  return ids;
}

const ids3 = (rows: Transaction[]): string[] => rows.slice(0, 3).map((r) => r.txn_id);

interface Row {
  method: string;
  expected: number;
  seen: number;
  duplicated: number;
  skipped: number;
}

async function pagedScan(method: 'offset' | 'keyset'): Promise<Row> {
  const s = await start();
  try {
    const atStart = bookedIds(s.db);
    const returned: Transaction[] = [];
    let cursor: string | null = null;
    let reversed: string[] = [];
    for (let page = 1; ; page++) {
      const q = new URLSearchParams({ limit: String(LIMIT) });
      let path = `/v1/accounts/${ACCOUNT}/transactions`;
      if (method === 'offset') {
        path += '/legacy';
        q.set('offset', String(returned.length));
      } else if (cursor) q.set('cursor', cursor);
      const body = await call<{ data: Transaction[]; has_more: boolean; next_cursor?: string }>(
        s.base,
        `${path}?${q}`,
      );
      returned.push(...body.data);
      cursor = body.next_cursor ?? null;
      if (page === 2) await writesAfterPageTwo(s);
      if (page === 4) reversed = await reverseThree(s, ids3(returned));
      if (!body.has_more) break;
    }
    const expected = [...atStart].filter((id) => !reversed.includes(id));
    const ids = returned.map((r) => r.txn_id);
    const distinct = new Set(ids);
    return {
      method: method === 'offset' ? 'offset (legacy)' : 'keyset',
      expected: expected.length,
      seen: ids.length,
      duplicated: ids.length - distinct.size,
      skipped: expected.filter((id) => !distinct.has(id)).length,
    };
  } finally {
    await s.close();
  }
}

async function syncScan(): Promise<Row & { totals: [number, number] }> {
  const s = await start();
  try {
    const client = new SyncClient();
    const fetchPage = (c: string | null) =>
      call<SyncPage>(
        s.base,
        `/v1/accounts/${ACCOUNT}/transactions/sync?limit=${LIMIT}${c ? `&cursor=${c}` : ''}`,
      );
    for (let page = 1; ; page++) {
      const more = await client.pullPage(fetchPage);
      if (page === 2) await writesAfterPageTwo(s);
      if (page === 4) await reverseThree(s, ids3([...client.transactions.values()]));
      if (!more && page >= 2) break;
    }
    await client.pullAll(fetchPage);

    const server = new Map(
      (
        s.db
          .prepare('SELECT * FROM transactions WHERE account_id = ?')
          .all(ACCOUNT) as Transaction[]
      ).map((t) => [t.txn_id, t]),
    );
    const same = (a?: Transaction, b?: Transaction) => JSON.stringify(a) === JSON.stringify(b);
    const matching = [...server].filter(([id, t]) => same(client.transactions.get(id), t)).length;
    const stale = [...client.transactions.keys()].filter((id) => !server.has(id)).length;
    const serverTotal = [...server.values()].reduce((n, t) => n + t.amount_pence, 0);
    return {
      method: 'sync (change feed)',
      expected: server.size,
      seen: matching,
      duplicated: stale,
      skipped: server.size - matching,
      totals: [client.totalPence(), serverTotal],
    };
  } finally {
    await s.close();
  }
}

function printTable(rows: Row[]): void {
  const cols: (keyof Row)[] = ['method', 'expected', 'seen', 'duplicated', 'skipped'];
  const width = (c: keyof Row) => Math.max(c.length, ...rows.map((r) => String(r[c]).length));
  const fmt = (cells: string[]) =>
    cells
      .map((v, i) => (i === 0 ? v.padEnd(width(cols[0]!)) : v.padStart(width(cols[i]!))))
      .join('  ');
  console.log(fmt(cols as string[]));
  console.log(cols.map((c) => '-'.repeat(width(c))).join('  '));
  for (const r of rows) console.log(fmt(cols.map((c) => String(r[c]))));
}

const offset = await pagedScan('offset');
const keyset = await pagedScan('keyset');
const sync = await syncScan();

console.log(`scan of ${ACCOUNT}, page size ${LIMIT}`);
console.log('after page 2: 10 newer rows inserted, 1 correction booked 30 days back,');
console.log('              1 pending payment settled with a tip');
console.log('after page 4: 3 rows that were already returned are reversed\n');
printTable([offset, keyset, sync]);
console.log('\noffset and keyset rows: expected = booked at the start and never reversed.');
console.log('sync row (not comparable): expected = rows on the server at the end,');
console.log('seen = rows that match, duplicated = local rows the server dropped,');
console.log('skipped = server rows missing or different locally.');
console.log(
  `\nsync totals after the feed is drained: client ${sync.totals[0]} pence, server ${sync.totals[1]} pence`,
);
