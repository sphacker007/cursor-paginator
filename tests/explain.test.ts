import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { buildKeysetQuery, buildOffsetQuery } from '../src/pagination/keyset.js';

function plan(db: ReturnType<typeof openDatabase>, q: { sql: string; args: (string | number)[] }) {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[];
  return rows.map((r) => r.detail).join('\n');
}

describe('query plans', () => {
  const db = openDatabase();
  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('a', 'a');
  const after = { b: '2026-09-01T00:00:00Z', t: 'x' };

  it('keyset query searches idx_txn_keyset with no temporary sort', () => {
    for (const filters of [
      {},
      { category: 'travel' },
      { minAmount: 100, to: '2026-10-01T00:00:00Z' },
    ]) {
      for (const cursor of [null, after]) {
        const p = plan(db, buildKeysetQuery('a', filters, cursor, 25));
        expect(p).toContain('USING INDEX idx_txn_keyset');
        expect(p).not.toContain('USE TEMP B-TREE');
      }
    }
  });

  it('the offset baseline uses the same index', () => {
    const p = plan(db, buildOffsetQuery('a', {}, 25, 100));
    expect(p).toContain('USING INDEX idx_txn_keyset');
    expect(p).not.toContain('USE TEMP B-TREE');
  });

  it('the row-value comparison is part of the index search', () => {
    const p = plan(db, buildKeysetQuery('a', {}, after, 25));
    expect(p).toMatch(
      /SEARCH transactions USING INDEX idx_txn_keyset \(account_id=\? AND \(booked_at,txn_id\)<\(\?,\?\)\)/,
    );
  });
});
