import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { SyncClient } from '../src/client/syncClient.js';
import type { Transaction } from '../src/types.js';
import {
  ACCOUNT,
  T0,
  makeApp,
  minutes,
  putBooked,
  putPending,
  syncFetcher,
  tamper,
} from './helpers.js';

function serverSet(t: ReturnType<typeof makeApp>): Map<string, Transaction> {
  const rows = t.db.prepare('SELECT * FROM transactions WHERE account_id = ?').all(ACCOUNT);
  return new Map((rows as Transaction[]).map((r) => [r.txn_id, r]));
}

describe('sync feed', () => {
  it('builds a local map equal to the server booked + pending set, page by page', async () => {
    const t = makeApp();
    for (let i = 0; i < 23; i++) putBooked(t.db, `b${String(i).padStart(2, '0')}`, minutes(T0, i));
    putPending(t.db, 'p1', minutes(T0, 100));
    putPending(t.db, 'p2', minutes(T0, 101));
    const client = new SyncClient();
    const pages = await client.pullAll(syncFetcher(t.app, 5));
    expect(pages).toBe(5);
    expect(client.transactions).toEqual(serverSet(t));
    expect(client.transactions.size).toBe(25);
  });

  it('replaying from an older cursor and re-applying leaves the map unchanged', async () => {
    const t = makeApp();
    for (let i = 0; i < 12; i++) putBooked(t.db, `b${i}`, minutes(T0, i));
    const fetchPage = syncFetcher(t.app, 4);
    const client = new SyncClient();
    await client.pullPage(fetchPage);
    const older = client.cursor;
    await client.pullAll(fetchPage);
    await request(t.app).post('/internal/transactions/b3/reverse');
    await client.pullAll(fetchPage);
    const before = new Map(client.transactions);

    const replay = new SyncClient();
    replay.cursor = older;
    for (const [id, tx] of before) replay.transactions.set(id, tx);
    await replay.pullAll(fetchPage);
    expect(replay.transactions).toEqual(before);
    expect(replay.transactions).toEqual(serverSet(t));
    expect(replay.transactions.has('b3')).toBe(false);
  });

  it('a settle with a tip emits removed for the pending id and added for the booked id', async () => {
    const t = makeApp();
    putBooked(t.db, 'b0', minutes(T0, 0), { amount_pence: 2000 });
    putPending(t.db, 'pend', minutes(T0, 5), { amount_pence: 4200 });
    const fetchPage = syncFetcher(t.app, 50);
    const client = new SyncClient();
    await client.pullAll(fetchPage);
    expect(client.totalPence()).toBe(6200);

    const res = await request(t.app)
      .post('/internal/transactions/pend/settle')
      .send({ booked_txn_id: 'bk1', booked_at: minutes(T0, 60), amount_pence: 4830 });
    expect(res.status).toBe(200);
    expect(res.body.removed).toBe('pend');
    expect(res.body.added).toMatchObject({ txn_id: 'bk1', status: 'booked', amount_pence: 4830 });

    const page = await fetchPage(client.cursor);
    expect(page.removed).toEqual(['pend']);
    expect(page.added.map((r) => [r.txn_id, r.amount_pence])).toEqual([['bk1', 4830]]);
    expect(page.modified).toEqual([]);
    client.apply(page);
    expect(client.totalPence()).toBe(6830);
    const serverTotal = [...serverSet(t).values()].reduce((s, r) => s + r.amount_pence, 0);
    expect(client.totalPence()).toBe(serverTotal);
  });

  it('collapses several changes to one transaction inside a page to its latest state', async () => {
    const t = makeApp();
    putPending(t.db, 'p', minutes(T0, 0), { amount_pence: 1000 });
    await request(t.app).post('/internal/transactions/p/amend').send({ amount_pence: 1100 });
    await request(t.app).post('/internal/transactions/p/amend').send({ amount_pence: 1200 });
    putBooked(t.db, 'gone', minutes(T0, 1));
    await request(t.app).post('/internal/transactions/gone/reverse');

    const res = await request(t.app).get(`/v1/accounts/${ACCOUNT}/transactions/sync`);
    expect(res.body.added).toHaveLength(1);
    expect(res.body.added[0]).toMatchObject({ txn_id: 'p', amount_pence: 1200 });
    expect(res.body.modified).toEqual([]);
    expect(res.body.removed).toEqual(['gone']);
    expect(res.body.has_more).toBe(false);
  });

  it('reports modified for an amend that lands in a later page than the add', async () => {
    const t = makeApp();
    putPending(t.db, 'p', minutes(T0, 0));
    const fetchPage = syncFetcher(t.app, 10);
    const client = new SyncClient();
    await client.pullAll(fetchPage);
    await request(t.app).post('/internal/transactions/p/amend').send({ amount_pence: 777 });
    const page = await fetchPage(client.cursor);
    expect(page.modified.map((r) => r.amount_pence)).toEqual([777]);
    expect(page.added).toEqual([]);
  });

  it('skips a row that is already gone and delivers its removal on a later page', async () => {
    const t = makeApp();
    putBooked(t.db, 'a', minutes(T0, 0));
    putBooked(t.db, 'b', minutes(T0, 1));
    await request(t.app).post('/internal/transactions/a/reverse');
    const fetchPage = syncFetcher(t.app, 2);
    const first = await fetchPage(null);
    expect(first.added.map((r) => r.txn_id)).toEqual(['b']);
    expect(first.removed).toEqual([]);
    const second = await fetchPage(first.next_cursor);
    expect(second.removed).toEqual(['a']);
    expect(first.has_more).toBe(true);
    const client = new SyncClient();
    await client.pullAll(fetchPage);
    expect([...client.transactions.keys()]).toEqual(['b']);
  });

  it('keeps the cursor stable on an empty page and never loses position', async () => {
    const t = makeApp();
    putBooked(t.db, 'a', minutes(T0, 0));
    const fetchPage = syncFetcher(t.app, 10);
    const first = await fetchPage(null);
    const empty = await fetchPage(first.next_cursor);
    expect(empty).toMatchObject({ added: [], modified: [], removed: [], has_more: false });
    putBooked(t.db, 'b', minutes(T0, 1));
    const after = await fetchPage(empty.next_cursor);
    expect(after.added.map((r) => r.txn_id)).toEqual(['b']);
  });

  it('refuses a keyset cursor on the sync endpoint and a tampered sync cursor', async () => {
    const t = makeApp();
    putBooked(t.db, 'a', minutes(T0, 0));
    putBooked(t.db, 'b', minutes(T0, 1));
    const keyset = await request(t.app)
      .get(`/v1/accounts/${ACCOUNT}/transactions`)
      .query({ limit: 1 });
    const wrong = await request(t.app)
      .get(`/v1/accounts/${ACCOUNT}/transactions/sync`)
      .query({ cursor: keyset.body.next_cursor });
    expect(wrong.body.code).toBe('cursor-query-mismatch');
    const sync = await syncFetcher(t.app, 1)(null);
    const bad = await request(t.app)
      .get(`/v1/accounts/${ACCOUNT}/transactions/sync`)
      .query({ cursor: tamper(sync.next_cursor as string) });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('cursor-invalid');
  });
});
