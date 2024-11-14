import Database from 'better-sqlite3';

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  account_id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  txn_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(account_id),
  status TEXT NOT NULL CHECK (status IN ('booked', 'pending')),
  authorised_at TEXT NOT NULL,
  booked_at TEXT,
  amount_pence INTEGER NOT NULL CHECK (amount_pence > 0),
  merchant TEXT NOT NULL,
  category TEXT NOT NULL,
  CHECK ((status = 'booked') = (booked_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_txn_keyset
  ON transactions (account_id, booked_at DESC, txn_id DESC);

CREATE TABLE IF NOT EXISTS changes (
  account_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  txn_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('added', 'modified', 'removed')),
  PRIMARY KEY (account_id, seq)
) WITHOUT ROWID;
`;

/** Opens (or creates) a database and makes sure the schema exists. */
export function openDatabase(path = ':memory:'): Db {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  if (path !== ':memory:') db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  return db;
}
