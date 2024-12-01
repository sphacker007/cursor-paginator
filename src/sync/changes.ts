import type { Db } from '../db.js';
import { getTransaction } from '../ledger/writes.js';
import type { ChangeKind, Transaction } from '../types.js';

export interface ChangesPage {
  added: Transaction[];
  modified: Transaction[];
  removed: string[];
  /** Highest change sequence consumed; the next page starts after it. */
  lastSeq: number;
  hasMore: boolean;
}

interface ChangeRow {
  seq: number;
  txn_id: string;
  kind: ChangeKind;
}

/**
 * Reads up to `limit` change rows with seq > afterSeq and collapses them to one entry per
 * transaction, reporting each at its latest state. A transaction that is already gone again by
 * the time of the read (and not reported as removed in this page) is skipped: its removal is in
 * a later page, so a client that applies pages in order still converges.
 */
export function fetchChanges(
  db: Db,
  accountId: string,
  afterSeq: number,
  limit: number,
): ChangesPage {
  const rows = db
    .prepare(
      `SELECT seq, txn_id, kind FROM changes
       WHERE account_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(accountId, afterSeq, limit + 1) as ChangeRow[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const byTxn = new Map<string, { first: ChangeKind; last: ChangeKind }>();
  for (const r of page) {
    const seen = byTxn.get(r.txn_id);
    if (seen) seen.last = r.kind;
    else byTxn.set(r.txn_id, { first: r.kind, last: r.kind });
  }

  const added: Transaction[] = [];
  const modified: Transaction[] = [];
  const removed: string[] = [];
  for (const [txnId, { first, last }] of byTxn) {
    if (last === 'removed') {
      removed.push(txnId);
      continue;
    }
    const current = getTransaction(db, txnId);
    if (!current) continue;
    (first === 'added' ? added : modified).push(current);
  }

  const lastSeq = page.length > 0 ? (page[page.length - 1] as ChangeRow).seq : afterSeq;
  return { added, modified, removed, lastSeq, hasMore };
}
