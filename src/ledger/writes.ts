import type { Db } from '../db.js';
import { ApiProblem } from '../errors.js';
import type { ChangeKind, Status, Transaction } from '../types.js';

const COLUMNS =
  'txn_id, account_id, status, authorised_at, booked_at, amount_pence, merchant, category';

export interface NewTransaction {
  txn_id: string;
  account_id: string;
  status: Status;
  authorised_at: string;
  booked_at: string | null;
  amount_pence: number;
  merchant: string;
  category: string;
}

export interface SettleInput {
  booked_txn_id: string;
  booked_at: string;
  amount_pence?: number;
}

export interface AmendInput {
  amount_pence?: number;
  merchant?: string;
  category?: string;
}

export function getTransaction(db: Db, txnId: string): Transaction | undefined {
  return db.prepare(`SELECT ${COLUMNS} FROM transactions WHERE txn_id = ?`).get(txnId) as
    Transaction | undefined;
}

export function accountExists(db: Db, accountId: string): boolean {
  return db.prepare('SELECT 1 FROM accounts WHERE account_id = ?').get(accountId) !== undefined;
}

/** Appends to the change feed. Must run inside the same SQLite transaction as the write. */
function recordChange(db: Db, accountId: string, txnId: string, kind: ChangeKind): void {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM changes WHERE account_id = ?')
    .get(accountId) as { seq: number };
  db.prepare('INSERT INTO changes (account_id, seq, txn_id, kind) VALUES (?, ?, ?, ?)').run(
    accountId,
    row.seq,
    txnId,
    kind,
  );
}

function insertRow(db: Db, t: NewTransaction): void {
  db.prepare(`INSERT INTO transactions (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    t.txn_id,
    t.account_id,
    t.status,
    t.authorised_at,
    t.booked_at,
    t.amount_pence,
    t.merchant,
    t.category,
  );
}

function requireNew(db: Db, txnId: string): void {
  if (getTransaction(db, txnId)) {
    throw new ApiProblem(409, 'duplicate-transaction', 'Duplicate transaction', txnId);
  }
}

/** Inserts a transaction and its `added` change atomically. */
export function createTransaction(db: Db, t: NewTransaction): Transaction {
  return db.transaction(() => {
    if (!accountExists(db, t.account_id)) {
      throw new ApiProblem(404, 'account-not-found', 'Account not found', t.account_id);
    }
    requireNew(db, t.txn_id);
    insertRow(db, t);
    recordChange(db, t.account_id, t.txn_id, 'added');
    return getTransaction(db, t.txn_id) as Transaction;
  })();
}

function requireExisting(db: Db, txnId: string): Transaction {
  const row = getTransaction(db, txnId);
  if (!row) throw new ApiProblem(404, 'transaction-not-found', 'Transaction not found', txnId);
  return row;
}

/**
 * Settles a pending transaction: the pending row is removed and a booked row with a new id
 * (and possibly a new amount) is added, both in one transaction.
 */
export function settleTransaction(
  db: Db,
  pendingId: string,
  input: SettleInput,
): { removed: string; added: Transaction } {
  return db.transaction(() => {
    const pending = requireExisting(db, pendingId);
    if (pending.status !== 'pending') {
      throw new ApiProblem(409, 'not-pending', 'Transaction is not pending', pendingId);
    }
    requireNew(db, input.booked_txn_id);
    db.prepare('DELETE FROM transactions WHERE txn_id = ?').run(pendingId);
    recordChange(db, pending.account_id, pendingId, 'removed');
    insertRow(db, {
      ...pending,
      txn_id: input.booked_txn_id,
      status: 'booked',
      booked_at: input.booked_at,
      amount_pence: input.amount_pence ?? pending.amount_pence,
    });
    recordChange(db, pending.account_id, input.booked_txn_id, 'added');
    return { removed: pendingId, added: getTransaction(db, input.booked_txn_id) as Transaction };
  })();
}

/** Removes a transaction (booked or pending) and records the removal. */
export function reverseTransaction(db: Db, txnId: string): { removed: string } {
  return db.transaction(() => {
    const row = requireExisting(db, txnId);
    db.prepare('DELETE FROM transactions WHERE txn_id = ?').run(txnId);
    recordChange(db, row.account_id, txnId, 'removed');
    return { removed: txnId };
  })();
}

/** Changes a pending transaction in place. Booked rows are immutable. */
export function amendTransaction(db: Db, txnId: string, input: AmendInput): Transaction {
  return db.transaction(() => {
    const row = requireExisting(db, txnId);
    if (row.status !== 'pending') {
      throw new ApiProblem(409, 'not-pending', 'Booked transactions are immutable', txnId);
    }
    db.prepare(
      'UPDATE transactions SET amount_pence = ?, merchant = ?, category = ? WHERE txn_id = ?',
    ).run(
      input.amount_pence ?? row.amount_pence,
      input.merchant ?? row.merchant,
      input.category ?? row.category,
      txnId,
    );
    recordChange(db, row.account_id, txnId, 'modified');
    return getTransaction(db, txnId) as Transaction;
  })();
}
