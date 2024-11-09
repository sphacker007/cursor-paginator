import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, type Db } from '../src/db.js';
import { createTransaction, reverseTransaction, settleTransaction } from '../src/ledger/writes.js';

export const SEED = 7;
export const ACCOUNTS = ['acc_1', 'acc_2', 'acc_3'] as const;
/** End of the 90 day window; the fixture's "now". */
export const NOW = '2026-09-30T12:00:00Z';
/** The nightly batch: 40 transactions in acc_1 share this exact booked_at. */
export const TIE_AT = '2026-09-14T00:00:00Z';
export const TIE_COUNT = 40;

const DAY = 86_400_000;
const NOW_MS = Date.parse(NOW);
const START_MS = NOW_MS - 90 * DAY;
const BASE_PER_ACCOUNT = 780;

export const MERCHANTS: readonly (readonly [string, string])[] = [
  ['Greenfield Grocers', 'groceries'],
  ['Corner Market', 'groceries'],
  ['Harvest Wholefoods', 'groceries'],
  ['Daily Basket', 'groceries'],
  ['Saffron Kitchen', 'restaurants'],
  ['The Salt Cellar', 'restaurants'],
  ['Noodle Bar 9', 'restaurants'],
  ['Harbour Fish Bar', 'restaurants'],
  ['Brightline Rail', 'transport'],
  ['CityRide', 'transport'],
  ['Metro Pass', 'transport'],
  ['Quickfuel', 'transport'],
  ['Northwind Airways', 'travel'],
  ['Staywell Hotels', 'travel'],
  ['Coastline Ferries', 'travel'],
  ['Hearth Energy', 'utilities'],
  ['ClearWater', 'utilities'],
  ['FibreNet', 'utilities'],
  ['Mobilo', 'utilities'],
  ['Reel Cinema', 'entertainment'],
  ['Stream Plus', 'entertainment'],
  ['Arcade Club', 'entertainment'],
  ['Tune Box', 'entertainment'],
  ['Kestrel Outfitters', 'shopping'],
  ['Paper & Pine', 'shopping'],
  ['Volt Electronics', 'shopping'],
  ['Homeware House', 'shopping'],
  ['Elm Pharmacy', 'health'],
  ['Pulse Gym', 'health'],
  ['Clear Optics', 'health'],
];

/** Mulberry32: a small seeded PRNG so every run of the generator is identical. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number): string =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** Rows and events the demo and tests rely on. */
export const PLANTED = {
  /** A pending restaurant payment that the demo settles with a tip. */
  tipPendingId: 't-planted-tip-pending',
  tipAccount: 'acc_1',
  tipAmountPence: 4200,
  tipSettledAmountPence: 4830,
  tipBookedId: 't-planted-tip-booked',
  /** A correction booked 30 days before NOW (a backdated insert). */
  correction: {
    account_id: 'acc_1',
    txn_id: 't-planted-correction',
    booked_at: iso(NOW_MS - 30 * DAY),
    amount_pence: 2399,
    merchant: 'Greenfield Grocers',
    category: 'groceries',
  },
} as const;

interface Event {
  at: number;
  run: () => void;
}

export interface GenerateResult {
  created: number;
  settled: number;
  tipped: number;
  reversed: number;
}

/** Writes the seeded fixture through the same ledger functions the API uses. */
export function generate(db: Db, seed = SEED): GenerateResult {
  const rnd = prng(seed);
  const normal = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const amount = () => Math.max(50, Math.round(Math.exp(Math.log(1800) + 0.9 * normal())));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;

  for (const id of ACCOUNTS) {
    db.prepare('INSERT INTO accounts VALUES (?, ?)').run(id, `Account ${id}`);
  }

  const events: Event[] = [];
  const result: GenerateResult = { created: 0, settled: 0, tipped: 0, reversed: 0 };
  const create = (
    id: string,
    account: string,
    status: 'booked' | 'pending',
    at: number,
    cents: number,
    m: readonly [string, string],
  ) => {
    createTransaction(db, {
      txn_id: id,
      account_id: account,
      status,
      authorised_at: iso(at),
      booked_at: status === 'booked' ? iso(at) : null,
      amount_pence: cents,
      merchant: m[0],
      category: m[1],
    });
    result.created += 1;
  };

  const scheduleReversal = (id: string, bookedMs: number) => {
    if (rnd() >= 0.01) return;
    const at = bookedMs + Math.floor((1 + rnd() * 9) * DAY);
    if (at > NOW_MS) return;
    events.push({
      at,
      run: () => {
        reverseTransaction(db, id);
        result.reversed += 1;
      },
    });
  };

  for (const account of ACCOUNTS) {
    for (let n = 1; n <= BASE_PER_ACCOUNT; n++) {
      const at = START_MS + Math.floor(rnd() * (NOW_MS - START_MS - DAY));
      const merchant = pick(MERCHANTS);
      const cents = amount();
      const seq = String(n).padStart(4, '0');
      const bookedId = `t-${account}-${seq}`;
      if (rnd() < 0.05) {
        const pendingId = `p-${account}-${seq}`;
        events.push({ at, run: () => create(pendingId, account, 'pending', at, cents, merchant) });
        const settleAt = at + Math.floor((1 + rnd() * 2) * DAY);
        const tip = merchant[1] === 'restaurants' && rnd() < 0.2;
        const settledCents = tip ? Math.round(cents * (1.1 + rnd() * 0.15)) : cents;
        if (settleAt <= NOW_MS) {
          events.push({
            at: settleAt,
            run: () => {
              settleTransaction(db, pendingId, {
                booked_txn_id: bookedId,
                booked_at: iso(settleAt),
                amount_pence: settledCents,
              });
              result.settled += 1;
              if (tip) result.tipped += 1;
            },
          });
          scheduleReversal(bookedId, settleAt);
        }
      } else {
        events.push({ at, run: () => create(bookedId, account, 'booked', at, cents, merchant) });
        scheduleReversal(bookedId, at);
      }
    }
  }

  const tieAt = Date.parse(TIE_AT);
  for (let n = 1; n <= TIE_COUNT; n++) {
    const id = `t-acc_1-batch-${String(n).padStart(2, '0')}`;
    const cents = amount();
    const merchant = pick(MERCHANTS);
    events.push({ at: tieAt, run: () => create(id, 'acc_1', 'booked', tieAt, cents, merchant) });
  }

  const tipAt = NOW_MS - 14 * 3_600_000;
  events.push({
    at: tipAt,
    run: () =>
      create(PLANTED.tipPendingId, PLANTED.tipAccount, 'pending', tipAt, PLANTED.tipAmountPence, [
        'Saffron Kitchen',
        'restaurants',
      ]),
  });

  // Stable order: time first, then the order the events were scheduled in.
  events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.at - b.e.at || a.i - b.i)
    .forEach(({ e }) => e.run());
  return result;
}

function main(): void {
  const args = process.argv.slice(2);
  const opt = (name: string, fallback: string) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? (args[i + 1] as string) : fallback;
  };
  const out = opt('--out', '.tmp/fixture.sqlite');
  mkdirSync(dirname(out), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) rmSync(out + suffix, { force: true });
  const db = openDatabase(out);
  const r = generate(db, Number(opt('--seed', String(SEED))));
  const rows = db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number };
  const changes = db.prepare('SELECT COUNT(*) AS n FROM changes').get() as { n: number };
  db.close();
  console.log(
    `wrote ${out}: ${r.created} created, ${r.settled} settled (${r.tipped} with a tip), ` +
      `${r.reversed} reversed; ${rows.n} rows, ${changes.n} changes`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
