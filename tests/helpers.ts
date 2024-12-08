import request from 'supertest';
import { createApp } from '../src/app.js';
import { openDatabase, type Db } from '../src/db.js';
import type { CursorKeys } from '../src/pagination/cursor.js';
import { createTransaction } from '../src/ledger/writes.js';
import type { SyncPage, Transaction } from '../src/types.js';

export const KEY_ONE = { kid: 'k1', secret: 'first-test-secret' };
export const KEY_TWO = { kid: 'k2', secret: 'second-test-secret' };
export const KEYS: CursorKeys = { current: KEY_TWO, previous: KEY_ONE };

export const ACCOUNT = 'acc_t';
export const T0 = '2026-09-01T00:00:00Z';

export interface TestApp {
  db: Db;
  app: ReturnType<typeof createApp>;
  setNow: (iso: string) => void;
}

export function makeApp(keys: CursorKeys = KEYS, accounts: string[] = [ACCOUNT]): TestApp {
  const db = openDatabase();
  for (const id of accounts) db.prepare('INSERT INTO accounts VALUES (?, ?)').run(id, id);
  let now = new Date('2026-09-30T12:00:00Z');
  const app = createApp({ db, clock: () => now, cursorKeys: keys });
  return { db, app, setNow: (iso) => (now = new Date(iso)) };
}

export const minutes = (base: string, n: number): string =>
  new Date(Date.parse(base) + n * 60_000).toISOString().replace('.000Z', 'Z');

/** Inserts a booked row directly through the ledger. */
export function putBooked(
  db: Db,
  txnId: string,
  bookedAt: string,
  extra: Partial<Transaction> = {},
): Transaction {
  return createTransaction(db, {
    txn_id: txnId,
    account_id: ACCOUNT,
    status: 'booked',
    authorised_at: bookedAt,
    booked_at: bookedAt,
    amount_pence: 1000,
    merchant: 'Test Merchant',
    category: 'groceries',
    ...extra,
  });
}

export function putPending(db: Db, txnId: string, at: string, extra: Partial<Transaction> = {}) {
  return createTransaction(db, {
    txn_id: txnId,
    account_id: ACCOUNT,
    status: 'pending',
    authorised_at: at,
    booked_at: null,
    amount_pence: 1000,
    merchant: 'Test Merchant',
    category: 'restaurants',
    ...extra,
  });
}

export interface KeysetBody {
  data: Transaction[];
  has_more: boolean;
  next_cursor: string | null;
}

export async function keysetPage(
  app: TestApp['app'],
  query: Record<string, string | number> = {},
  account = ACCOUNT,
): Promise<KeysetBody> {
  const res = await request(app).get(`/v1/accounts/${account}/transactions`).query(query);
  if (res.status !== 200) throw new Error(`keyset page failed: ${res.status} ${res.text}`);
  return res.body as KeysetBody;
}

export async function legacyPage(
  app: TestApp['app'],
  query: Record<string, string | number> = {},
  account = ACCOUNT,
): Promise<{ data: Transaction[]; has_more: boolean }> {
  const res = await request(app).get(`/v1/accounts/${account}/transactions/legacy`).query(query);
  if (res.status !== 200) throw new Error(`legacy page failed: ${res.status} ${res.text}`);
  return res.body as { data: Transaction[]; has_more: boolean };
}

export function syncFetcher(app: TestApp['app'], limit: number, account = ACCOUNT) {
  return async (cursor: string | null): Promise<SyncPage> => {
    const q: Record<string, string | number> = { limit };
    if (cursor) q.cursor = cursor;
    const res = await request(app).get(`/v1/accounts/${account}/transactions/sync`).query(q);
    if (res.status !== 200) throw new Error(`sync page failed: ${res.status} ${res.text}`);
    return res.body as SyncPage;
  };
}

/** Flips one character inside the payload segment of a cursor. */
export function tamper(cursor: string): string {
  const [body, sig] = cursor.split('.') as [string, string];
  const i = Math.floor(body.length / 2);
  const flipped = body[i] === 'A' ? 'B' : 'A';
  return `${body.slice(0, i)}${flipped}${body.slice(i + 1)}.${sig}`;
}

export const keyOf = (t: Transaction): [string, string] => [t.booked_at as string, t.txn_id];
