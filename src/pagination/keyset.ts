import type { Db } from '../db.js';
import type { Transaction } from '../types.js';
import type { Filters } from './filters.js';

export const COLUMNS =
  'txn_id, account_id, status, authorised_at, booked_at, amount_pence, merchant, category';

/** Position of the last row returned: the immutable, unique key (booked_at, txn_id). */
export interface KeysetPos {
  b: string;
  t: string;
}

export interface BuiltQuery {
  sql: string;
  args: (string | number)[];
}

function where(accountId: string, f: Filters): { clauses: string[]; args: (string | number)[] } {
  const clauses = ['account_id = ?', "status = 'booked'"];
  const args: (string | number)[] = [accountId];
  if (f.from !== undefined) {
    clauses.push('booked_at >= ?');
    args.push(f.from);
  }
  if (f.to !== undefined) {
    clauses.push('booked_at < ?');
    args.push(f.to);
  }
  if (f.minAmount !== undefined) {
    clauses.push('amount_pence >= ?');
    args.push(f.minAmount);
  }
  if (f.maxAmount !== undefined) {
    clauses.push('amount_pence <= ?');
    args.push(f.maxAmount);
  }
  if (f.category !== undefined) {
    clauses.push('category = ?');
    args.push(f.category);
  }
  return { clauses, args };
}

const ORDER = 'ORDER BY booked_at DESC, txn_id DESC';

/** Fetches `limit + 1` rows strictly after `after` in (booked_at DESC, txn_id DESC) order. */
export function buildKeysetQuery(
  accountId: string,
  filters: Filters,
  after: KeysetPos | null,
  limit: number,
): BuiltQuery {
  const { clauses, args } = where(accountId, filters);
  if (after) {
    clauses.push('(booked_at, txn_id) < (?, ?)');
    args.push(after.b, after.t);
  }
  return {
    sql: `SELECT ${COLUMNS} FROM transactions WHERE ${clauses.join(' AND ')} ${ORDER} LIMIT ?`,
    args: [...args, limit + 1],
  };
}

/** The offset baseline, kept only so the two approaches can be compared. */
export function buildOffsetQuery(
  accountId: string,
  filters: Filters,
  limit: number,
  offset: number,
): BuiltQuery {
  const { clauses, args } = where(accountId, filters);
  return {
    sql: `SELECT ${COLUMNS} FROM transactions WHERE ${clauses.join(' AND ')} ${ORDER} LIMIT ? OFFSET ?`,
    args: [...args, limit + 1, offset],
  };
}

export interface Page {
  rows: Transaction[];
  hasMore: boolean;
}

function run(db: Db, q: BuiltQuery, limit: number): Page {
  const rows = db.prepare(q.sql).all(...q.args) as Transaction[];
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

export function fetchKeysetPage(
  db: Db,
  accountId: string,
  filters: Filters,
  after: KeysetPos | null,
  limit: number,
): Page {
  return run(db, buildKeysetQuery(accountId, filters, after, limit), limit);
}

export function fetchOffsetPage(
  db: Db,
  accountId: string,
  filters: Filters,
  limit: number,
  offset: number,
): Page {
  return run(db, buildOffsetQuery(accountId, filters, limit, offset), limit);
}
