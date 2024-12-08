import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ACCOUNT, T0, makeApp, minutes, putBooked, putPending } from './helpers.js';

const body = (extra: object = {}) => ({
  account_id: ACCOUNT,
  txn_id: 'x1',
  amount_pence: 1234,
  merchant: 'Shop',
  category: 'shopping',
  ...extra,
});

describe('internal writes', () => {
  it('creates a booked row stamped by the injected clock and records an added change', async () => {
    const t = makeApp();
    const res = await request(t.app).post('/internal/transactions').send(body());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      txn_id: 'x1',
      status: 'booked',
      booked_at: '2026-09-30T12:00:00Z',
      authorised_at: '2026-09-30T12:00:00Z',
    });
    expect(t.db.prepare('SELECT seq, txn_id, kind FROM changes').all()).toEqual([
      { seq: 1, txn_id: 'x1', kind: 'added' },
    ]);
  });

  it('normalises instants so stored strings sort chronologically', async () => {
    const t = makeApp();
    const res = await request(t.app)
      .post('/internal/transactions')
      .send(body({ booked_at: '2026-09-01T10:00:00.250+01:00' }));
    expect(res.body.booked_at).toBe('2026-09-01T09:00:00Z');
  });

  it('writes the row and its change atomically: a failed settle leaves neither behind', async () => {
    const t = makeApp();
    putPending(t.db, 'p1', T0);
    putBooked(t.db, 'taken', T0);
    const before = t.db.prepare('SELECT COUNT(*) AS n FROM changes').get();
    const res = await request(t.app)
      .post('/internal/transactions/p1/settle')
      .send({ booked_txn_id: 'taken' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('duplicate-transaction');
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM changes').get()).toEqual(before);
    expect(t.db.prepare("SELECT status FROM transactions WHERE txn_id = 'p1'").get()).toEqual({
      status: 'pending',
    });
  });

  it('numbers changes per account with no gaps, in write order', async () => {
    const t = makeApp();
    putBooked(t.db, 'a', T0);
    putPending(t.db, 'p', minutes(T0, 1));
    await request(t.app).post('/internal/transactions/p/settle').send({});
    await request(t.app).post('/internal/transactions/a/reverse');
    expect(t.db.prepare('SELECT seq, txn_id, kind FROM changes ORDER BY seq').all()).toEqual([
      { seq: 1, txn_id: 'a', kind: 'added' },
      { seq: 2, txn_id: 'p', kind: 'added' },
      { seq: 3, txn_id: 'p', kind: 'removed' },
      { seq: 4, txn_id: 'bk-p', kind: 'added' },
      { seq: 5, txn_id: 'a', kind: 'removed' },
    ]);
  });

  it('returns problem+json for conflicts, missing rows and bad bodies', async () => {
    const t = makeApp();
    putBooked(t.db, 'b', T0);
    const cases: [string, string, object, number, string][] = [
      ['/internal/transactions', 'post', body({ txn_id: 'b' }), 409, 'duplicate-transaction'],
      ['/internal/transactions', 'post', body({ account_id: 'nope' }), 404, 'account-not-found'],
      ['/internal/transactions', 'post', body({ amount_pence: 0 }), 400, 'invalid-body'],
      ['/internal/transactions', 'post', body({ extra: 1 }), 400, 'invalid-body'],
      ['/internal/transactions/missing/reverse', 'post', {}, 404, 'transaction-not-found'],
      ['/internal/transactions/b/settle', 'post', {}, 409, 'not-pending'],
      ['/internal/transactions/b/amend', 'post', { amount_pence: 5 }, 409, 'not-pending'],
      ['/nowhere', 'get', {}, 404, 'not-found'],
    ];
    for (const [path, method, payload, status, code] of cases) {
      const req =
        method === 'post' ? request(t.app).post(path).send(payload) : request(t.app).get(path);
      const res = await req;
      expect([res.status, res.body.code], path).toEqual([status, code]);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    }
    const malformed = await request(t.app)
      .post('/internal/transactions')
      .set('content-type', 'application/json')
      .send('{not json');
    expect([malformed.status, malformed.body.code]).toEqual([400, 'invalid-body']);
  });
});
