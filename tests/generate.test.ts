import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { ACCOUNTS, NOW, PLANTED, TIE_AT, TIE_COUNT, generate } from '../scripts/generate.js';

const build = (seed?: number) => {
  const db = openDatabase();
  const result = generate(db, seed);
  return { db, result };
};

describe('seeded fixture', () => {
  const { db, result } = build();
  const n = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

  it('is deterministic for a seed and differs between seeds', () => {
    const dump = (d: typeof db) =>
      JSON.stringify(d.prepare('SELECT * FROM transactions ORDER BY txn_id').all());
    expect(dump(build(7).db)).toBe(dump(db));
    expect(dump(build(8).db)).not.toBe(dump(db));
  });

  it('has 3 accounts and about 2,400 created transactions', () => {
    expect(n('SELECT COUNT(*) AS n FROM accounts')).toBe(ACCOUNTS.length);
    expect(result.created).toBeGreaterThan(2300);
    expect(result.created).toBeLessThan(2500);
  });

  it('keeps the window to 90 days and amounts lognormal around a 1,800 pence median', () => {
    const rows = db
      .prepare('SELECT amount_pence, booked_at FROM transactions WHERE booked_at IS NOT NULL')
      .all() as {
      amount_pence: number;
      booked_at: string;
    }[];
    const sorted = rows.map((r) => r.amount_pence).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    expect(median).toBeGreaterThan(1500);
    expect(median).toBeLessThan(2100);
    const oldest = rows.reduce((m, r) => (r.booked_at < m ? r.booked_at : m), NOW);
    expect(Date.parse(NOW) - Date.parse(oldest)).toBeLessThanOrEqual(90 * 86_400_000);
  });

  it('uses 30 merchants in 8 categories', () => {
    expect(n('SELECT COUNT(DISTINCT merchant) AS n FROM transactions')).toBeGreaterThanOrEqual(25);
    expect(n('SELECT COUNT(DISTINCT category) AS n FROM transactions')).toBe(8);
  });

  it('plants a 40-row tie group at one booked_at', () => {
    expect(n('SELECT COUNT(*) AS n FROM transactions WHERE booked_at = ?', TIE_AT)).toBe(TIE_COUNT);
  });

  it('settles pending rows with new ids, adds tips and reverses about 1%', () => {
    expect(result.settled).toBeGreaterThan(80);
    expect(result.tipped).toBeGreaterThan(0);
    expect(result.reversed).toBeGreaterThan(10);
    expect(n("SELECT COUNT(*) AS n FROM changes WHERE kind = 'removed'")).toBe(
      result.settled + result.reversed,
    );
  });

  it('plants a pending restaurant payment for the tip scenario', () => {
    const row = db.prepare('SELECT * FROM transactions WHERE txn_id = ?').get(PLANTED.tipPendingId);
    expect(row).toMatchObject({ status: 'pending', category: 'restaurants', amount_pence: 4200 });
  });
});
