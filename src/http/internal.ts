import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db.js';
import {
  amendTransaction,
  createTransaction,
  reverseTransaction,
  settleTransaction,
} from '../ledger/writes.js';
import { instant, parseOrProblem } from '../pagination/filters.js';
import type { Clock } from '../types.js';

const text = z.string().min(1).max(80);
const amount = z.number().int().min(1).max(1_000_000_000);

const createBody = z
  .object({
    account_id: text,
    txn_id: text,
    status: z.enum(['booked', 'pending']).default('booked'),
    authorised_at: instant.optional(),
    booked_at: instant.optional(),
    amount_pence: amount,
    merchant: text,
    category: z.string().min(1).max(40),
  })
  .strict();

const settleBody = z
  .object({
    booked_txn_id: text.optional(),
    booked_at: instant.optional(),
    amount_pence: amount.optional(),
  })
  .strict();

const amendBody = z
  .object({
    amount_pence: amount.optional(),
    merchant: text.optional(),
    category: z.string().min(1).max(40).optional(),
  })
  .strict();

const isoNow = (clock: Clock) => instant.parse(clock().toISOString());

/** Write endpoints used by the ledger itself. There is no authentication: keep them off the public edge. */
export function internalRoutes(db: Db, clock: Clock): Router {
  const router = Router();

  router.post('/internal/transactions', (req, res) => {
    const b = parseOrProblem(createBody, req.body ?? {}, 'invalid-body');
    const now = isoNow(clock);
    const created = createTransaction(db, {
      txn_id: b.txn_id,
      account_id: b.account_id,
      status: b.status,
      authorised_at: b.authorised_at ?? b.booked_at ?? now,
      booked_at: b.status === 'booked' ? (b.booked_at ?? now) : null,
      amount_pence: b.amount_pence,
      merchant: b.merchant,
      category: b.category,
    });
    res.status(201).json(created);
  });

  router.post('/internal/transactions/:id/settle', (req, res) => {
    const b = parseOrProblem(settleBody, req.body ?? {}, 'invalid-body');
    const id = req.params.id as string;
    res.json(
      settleTransaction(db, id, {
        booked_txn_id: b.booked_txn_id ?? `bk-${id}`,
        booked_at: b.booked_at ?? isoNow(clock),
        amount_pence: b.amount_pence,
      }),
    );
  });

  router.post('/internal/transactions/:id/reverse', (req, res) => {
    res.json(reverseTransaction(db, req.params.id as string));
  });

  router.post('/internal/transactions/:id/amend', (req, res) => {
    const b = parseOrProblem(amendBody, req.body ?? {}, 'invalid-body');
    res.json(amendTransaction(db, req.params.id as string, b));
  });

  return router;
}
