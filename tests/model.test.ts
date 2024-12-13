import fc from 'fast-check';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { SyncClient } from '../src/client/syncClient.js';
import type { Transaction } from '../src/types.js';
import { ACCOUNT, T0, makeApp, minutes, syncFetcher } from './helpers.js';

/**
 * Model-based check. A scan interleaves page fetches with inserts, backdated inserts, settles and
 * reversals, then runs to the end. Two guarantees are checked:
 *  - paging: every row that was booked at the start and never reversed appears exactly once,
 *    and the rows come back in strictly descending (booked_at, txn_id) order;
 *  - sync (settles, reversals and in-place amends of pending rows): after the writes stop and the feed is drained, the client map equals the server.
 */
type Op =
  | { k: 'page' }
  | { k: 'insertNew' }
  | { k: 'insertBackdated'; slot: number }
  | { k: 'settle'; pick: number }
  | { k: 'amend'; pick: number }
  | { k: 'reverse'; pick: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Op>({ k: 'page' }) },
  { weight: 2, arbitrary: fc.constant<Op>({ k: 'insertNew' }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('insertBackdated' as const),
      slot: fc.integer({ min: 0, max: 5 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('settle' as const), pick: fc.nat(50) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('amend' as const), pick: fc.nat(50) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('reverse' as const), pick: fc.nat(50) }) },
);

const scenarioArb = fc.record({
  initial: fc.array(fc.record({ slot: fc.integer({ min: 0, max: 5 }), pending: fc.boolean() }), {
    minLength: 3,
    maxLength: 14,
  }),
  limit: fc.integer({ min: 1, max: 4 }),
  ops: fc.array(opArb, { maxLength: 14 }),
});
type Scenario = typeof scenarioArb extends fc.Arbitrary<infer T> ? T : never;

const slotTime = (slot: number) => minutes(T0, slot * 60);

/** Drives one scenario against the real HTTP app. `onPage` fetches one page and returns whether more remain. */
async function drive(s: Scenario, onPage: (t: ReturnType<typeof makeApp>) => Promise<boolean>) {
  const t = makeApp();
  let counter = 0;
  const live = new Map<string, 'booked' | 'pending'>();
  const post = async (path: string, body: object = {}) => {
    const res = await request(t.app).post(path).send(body);
    if (res.status >= 400) throw new Error(`${path} ${res.status} ${res.text}`);
  };
  const create = async (status: 'booked' | 'pending', bookedAt: string) => {
    const id = `${status === 'pending' ? 'p' : 't'}${String(counter++).padStart(3, '0')}`;
    await post('/internal/transactions', {
      account_id: ACCOUNT,
      txn_id: id,
      status,
      authorised_at: bookedAt,
      ...(status === 'booked' ? { booked_at: bookedAt } : {}),
      amount_pence: 100 + counter,
      merchant: 'M',
      category: 'groceries',
    });
    live.set(id, status);
    return id;
  };
  for (const row of s.initial) await create(row.pending ? 'pending' : 'booked', slotTime(row.slot));

  const startBooked = new Set([...live].filter(([, st]) => st === 'booked').map(([id]) => id));
  const reversed = new Set<string>();
  let newer = 0;
  let finished = false;

  for (const op of s.ops) {
    if (op.k === 'page') {
      if (!finished) finished = !(await onPage(t));
    } else if (op.k === 'insertNew') {
      await create('booked', minutes('2026-09-20T00:00:00Z', newer++));
    } else if (op.k === 'insertBackdated') {
      await create('booked', slotTime(op.slot));
    } else if (op.k === 'settle') {
      const pending = [...live].filter(([, st]) => st === 'pending').map(([id]) => id);
      const id = pending[op.pick % Math.max(pending.length, 1)];
      if (id === undefined) continue;
      const bookedId = `s${String(counter++).padStart(3, '0')}`;
      await post(`/internal/transactions/${id}/settle`, {
        booked_txn_id: bookedId,
        booked_at: minutes('2026-09-20T00:00:00Z', newer++),
        amount_pence: 999,
      });
      live.delete(id);
      live.set(bookedId, 'booked');
    } else if (op.k === 'amend') {
      const pending = [...live].filter(([, st]) => st === 'pending').map(([id]) => id);
      const id = pending[op.pick % Math.max(pending.length, 1)];
      if (id === undefined) continue;
      await post(`/internal/transactions/${id}/amend`, { amount_pence: 500 + counter++ });
    } else {
      const ids = [...live.keys()];
      const id = ids[op.pick % Math.max(ids.length, 1)];
      if (id === undefined) continue;
      await post(`/internal/transactions/${id}/reverse`);
      live.delete(id);
      reversed.add(id);
    }
  }
  return { t, startBooked, reversed, isFinished: () => finished };
}

const NUM_RUNS = 300;
const SEED = 20260930;

/** The paging guarantee, checked against the keyset or the offset endpoint. */
function pagingProperty(mode: 'keyset' | 'legacy') {
  return fc.asyncProperty(scenarioArb, async (s) => {
    const seen: Transaction[] = [];
    let cursor: string | null = null;
    const fetchPage = async (t: ReturnType<typeof makeApp>) => {
      const path = `/v1/accounts/${ACCOUNT}/transactions${mode === 'legacy' ? '/legacy' : ''}`;
      const q: Record<string, string | number> = { limit: s.limit };
      if (mode === 'keyset' && cursor) q.cursor = cursor;
      if (mode === 'legacy') q.offset = seen.length;
      const res = await request(t.app).get(path).query(q);
      if (res.status !== 200) throw new Error(`${res.status} ${res.text}`);
      seen.push(...res.body.data);
      cursor = res.body.next_cursor ?? null;
      return Boolean(res.body.has_more);
    };

    const run = await drive(s, fetchPage);
    if (!run.isFinished()) {
      while (await fetchPage(run.t)) {
        /* drain */
      }
    }

    const ids = seen.map((r) => r.txn_id);
    expect(new Set(ids).size, 'a row was returned twice').toBe(ids.length);
    for (let i = 1; i < seen.length; i++) {
      const a = seen[i - 1]!;
      const b = seen[i]!;
      const ordered =
        a.booked_at! > b.booked_at! || (a.booked_at === b.booked_at && a.txn_id > b.txn_id);
      expect(ordered, 'rows out of order').toBe(true);
    }
    const mustSee = [...run.startBooked].filter((id) => !run.reversed.has(id));
    const missing = mustSee.filter((id) => !ids.includes(id));
    expect(missing, 'a row present for the whole scan was skipped').toEqual([]);
  });
}

describe('model-based pagination checks', () => {
  it('keyset: every row present for the whole scan appears exactly once, in order', async () => {
    await fc.assert(pagingProperty('keyset'), { numRuns: NUM_RUNS, seed: SEED });
  });

  it('sync: after the feed is drained the client map equals the server', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        const client = new SyncClient();
        const onPage = (t: ReturnType<typeof makeApp>) =>
          client.pullPage(syncFetcher(t.app, s.limit));
        const run = await drive(s, onPage);
        await client.pullAll(syncFetcher(run.t.app, s.limit));
        const rows = run.t.db
          .prepare('SELECT * FROM transactions WHERE account_id = ?')
          .all(ACCOUNT);
        expect(client.transactions).toEqual(
          new Map((rows as Transaction[]).map((r) => [r.txn_id, r])),
        );
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });

  it('offset: the same property fails and fast-check reports a counterexample', async () => {
    const result = await fc.check(pagingProperty('legacy'), { numRuns: NUM_RUNS, seed: SEED });
    expect(result.failed).toBe(true);
    expect(result.counterexample).not.toBeNull();
    expect(String(result.errorInstance)).toMatch(/returned twice|skipped/);
  });
});
