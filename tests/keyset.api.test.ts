import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { encodeCursor, queryHash } from '../src/pagination/cursor.js';
import {
  ACCOUNT,
  KEY_ONE,
  KEY_TWO,
  T0,
  keyOf,
  keysetPage,
  legacyPage,
  makeApp,
  minutes,
  putBooked,
  tamper,
} from './helpers.js';

const get = (t: ReturnType<typeof makeApp>, q: Record<string, string | number>) =>
  request(t.app).get(`/v1/accounts/${ACCOUNT}/transactions`).query(q);

describe('keyset pagination', () => {
  it('splits a 40-row tie group across pages without repeats, in strict key order', async () => {
    const t = makeApp();
    const ids: string[] = [];
    for (let i = 1; i <= 40; i++) {
      const id = `tie-${String(i).padStart(2, '0')}`;
      ids.push(id);
      putBooked(t.db, id, '2026-09-14T00:00:00Z');
    }
    const p1 = await keysetPage(t.app, { limit: 25 });
    expect(p1.data).toHaveLength(25);
    expect(p1.has_more).toBe(true);
    const p2 = await keysetPage(t.app, { limit: 25, cursor: p1.next_cursor as string });
    expect(p2.data).toHaveLength(15);
    expect(p2.has_more).toBe(false);
    expect(p2.next_cursor).toBeNull();

    const all = [...p1.data, ...p2.data];
    expect(new Set(all.map((r) => r.txn_id))).toEqual(new Set(ids));
    expect(all.map((r) => r.txn_id)).toEqual([...ids].sort().reverse());
    for (let i = 1; i < all.length; i++) {
      const [pb, pt] = keyOf(all[i - 1]!);
      const [cb, ct] = keyOf(all[i]!);
      expect(pb > cb || (pb === cb && pt > ct)).toBe(true);
    }
  });

  it('is not disturbed by 10 newer rows inserted between pages, unlike offset', async () => {
    const t = makeApp();
    for (let i = 0; i < 60; i++) putBooked(t.db, `r${String(i).padStart(3, '0')}`, minutes(T0, i));
    const k1 = await keysetPage(t.app, { limit: 25 });
    const o1 = await legacyPage(t.app, { limit: 25, offset: 0 });
    for (let i = 0; i < 10; i++) {
      const res = await request(t.app)
        .post('/internal/transactions')
        .send({
          account_id: ACCOUNT,
          txn_id: `new${i}`,
          booked_at: minutes(T0, 1000 + i),
          amount_pence: 500,
          merchant: 'Late Arrival',
          category: 'shopping',
        });
      expect(res.status).toBe(201);
    }
    const k2 = await keysetPage(t.app, { limit: 25, cursor: k1.next_cursor as string });
    const o2 = await legacyPage(t.app, { limit: 25, offset: 25 });

    const seen1 = new Set(k1.data.map((r) => r.txn_id));
    expect(o2.data.filter((r) => new Set(o1.data.map((x) => x.txn_id)).has(r.txn_id))).toHaveLength(
      10,
    );
    expect(k2.data.filter((r) => seen1.has(r.txn_id))).toHaveLength(0);
  });

  it('reversals of returned rows make offset skip exactly 3 rows, keyset none', async () => {
    const t = makeApp();
    for (let i = 0; i < 60; i++) putBooked(t.db, `r${String(i).padStart(3, '0')}`, minutes(T0, i));
    const expectedOrder = Array.from(
      { length: 60 },
      (_, i) => `r${String(59 - i).padStart(3, '0')}`,
    );
    const k1 = await keysetPage(t.app, { limit: 25 });
    await legacyPage(t.app, { limit: 25, offset: 0 });
    for (const row of k1.data.slice(0, 3)) {
      expect(
        (await request(t.app).post(`/internal/transactions/${row.txn_id}/reverse`)).status,
      ).toBe(200);
    }
    const k2 = await keysetPage(t.app, { limit: 25, cursor: k1.next_cursor as string });
    const o2 = await legacyPage(t.app, { limit: 25, offset: 25 });

    // Rows 25..27 of the original order are what offset pagination now steps over.
    expect(k2.data[0]!.txn_id).toBe(expectedOrder[25]);
    expect(o2.data[0]!.txn_id).toBe(expectedOrder[28]);
    expect(k2.data.map((r) => r.txn_id)).toEqual(expectedOrder.slice(25, 50));
  });

  it('rejects a tampered cursor with 400 cursor-invalid as problem+json', async () => {
    const t = makeApp();
    for (let i = 0; i < 5; i++) putBooked(t.db, `r${i}`, minutes(T0, i));
    const p1 = await keysetPage(t.app, { limit: 2 });
    const res = await get(t, { limit: 2, cursor: tamper(p1.next_cursor as string) });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({ status: 400, code: 'cursor-invalid' });
  });

  it('rejects a cursor reused with other filters as cursor-query-mismatch', async () => {
    const t = makeApp();
    for (let i = 0; i < 6; i++) putBooked(t.db, `g${i}`, minutes(T0, i), { category: 'groceries' });
    const p1 = await keysetPage(t.app, { limit: 2, category: 'groceries' });
    const bad = await get(t, { limit: 2, category: 'travel', cursor: p1.next_cursor as string });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('cursor-query-mismatch');
    const same = await get(t, {
      limit: 2,
      category: 'groceries',
      cursor: p1.next_cursor as string,
    });
    expect(same.status).toBe(200);
  });

  it('rejects a cursor issued for another account', async () => {
    const t = makeApp(undefined, [ACCOUNT, 'acc_other']);
    for (let i = 0; i < 4; i++) putBooked(t.db, `r${i}`, minutes(T0, i));
    const p1 = await keysetPage(t.app, { limit: 2 });
    const res = await request(t.app)
      .get('/v1/accounts/acc_other/transactions')
      .query({ cursor: p1.next_cursor as string });
    expect(res.body.code).toBe('cursor-query-mismatch');
  });

  it('accepts a cursor signed by the previous key and rejects one from a retired key', async () => {
    const t = makeApp();
    for (let i = 0; i < 5; i++) putBooked(t.db, `r${i}`, minutes(T0, i));
    const qh = queryHash({ scope: 'keyset', account: ACCOUNT });
    const pos = { b: minutes(T0, 3), t: 'r3' };
    const previous = encodeCursor({ current: KEY_ONE }, pos, qh);
    const ok = await get(t, { cursor: previous });
    expect(ok.status).toBe(200);
    expect(ok.body.data.map((r: { txn_id: string }) => r.txn_id)).toEqual(['r2', 'r1', 'r0']);

    const rotated = makeApp({ current: { kid: 'k3', secret: 'third' }, previous: KEY_TWO });
    const retired = await request(rotated.app)
      .get(`/v1/accounts/${ACCOUNT}/transactions`)
      .query({ cursor: previous });
    expect(retired.status).toBe(400);
    expect(retired.body.code).toBe('cursor-invalid');
  });

  it('validates limit: 0 and 201 are 400, 200 returns 200 rows', async () => {
    const t = makeApp();
    for (let i = 0; i < 230; i++) putBooked(t.db, `r${String(i).padStart(3, '0')}`, minutes(T0, i));
    expect((await get(t, { limit: 0 })).status).toBe(400);
    expect((await get(t, { limit: 201 })).status).toBe(400);
    expect((await get(t, { limit: 'abc' })).status).toBe(400);
    const ok = await get(t, { limit: 200 });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toHaveLength(200);
    expect(ok.body.has_more).toBe(true);
  });

  it('applies date, amount and category filters and only returns booked rows', async () => {
    const t = makeApp();
    putBooked(t.db, 'a', minutes(T0, 0), { amount_pence: 500, category: 'travel' });
    putBooked(t.db, 'b', minutes(T0, 10), { amount_pence: 1500, category: 'groceries' });
    putBooked(t.db, 'c', minutes(T0, 20), { amount_pence: 2500, category: 'groceries' });
    putBooked(t.db, 'd', minutes(T0, 30), { amount_pence: 3500, category: 'groceries' });
    await request(t.app).post('/internal/transactions').send({
      account_id: ACCOUNT,
      txn_id: 'pend',
      status: 'pending',
      amount_pence: 1600,
      merchant: 'M',
      category: 'groceries',
    });
    const ids = async (q: Record<string, string | number>) =>
      (await keysetPage(t.app, q)).data.map((r) => r.txn_id);
    expect(await ids({})).toEqual(['d', 'c', 'b', 'a']);
    expect(await ids({ category: 'groceries' })).toEqual(['d', 'c', 'b']);
    expect(await ids({ min_amount: 1500, max_amount: 2500 })).toEqual(['c', 'b']);
    expect(await ids({ from: minutes(T0, 10), to: minutes(T0, 30) })).toEqual(['c', 'b']);
  });

  it('rejects bad filters and unknown parameters', async () => {
    const t = makeApp();
    for (const q of [
      { from: 'yesterday' },
      { min_amount: -1 },
      { min_amount: 5, max_amount: 1 },
      { nope: 1 },
    ]) {
      const res = await get(t, q as unknown as Record<string, string | number>);
      expect(res.status, JSON.stringify(q)).toBe(400);
      expect(res.body.code).toBe('invalid-parameter');
    }
  });

  it('returns 404 problem+json for an unknown account', async () => {
    const t = makeApp();
    const res = await request(t.app).get('/v1/accounts/nope/transactions');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('account-not-found');
  });
});
