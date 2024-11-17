import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db.js';
import { ApiProblem } from '../errors.js';
import { accountExists } from '../ledger/writes.js';
import { decodeCursor, encodeCursor, queryHash, type CursorKeys } from '../pagination/cursor.js';
import {
  filterShape,
  limitParam,
  parseOrProblem,
  toFilters,
  type Filters,
} from '../pagination/filters.js';
import { fetchKeysetPage, fetchOffsetPage, type KeysetPos } from '../pagination/keyset.js';
import { fetchChanges } from '../sync/changes.js';

const posSchema = z.object({ b: z.string(), t: z.string() }).strict();
const syncPosSchema = z.object({ seq: z.number().int().min(0) }).strict();

const keysetQuery = z
  .object({ ...filterShape, limit: limitParam.optional(), cursor: z.string().min(1).optional() })
  .strict();
const offsetQuery = z
  .object({
    ...filterShape,
    limit: limitParam.optional(),
    offset: z
      .string()
      .regex(/^\d{1,9}$/, 'must be a non-negative integer')
      .transform(Number)
      .optional(),
  })
  .strict();
const syncQuery = z
  .object({ limit: limitParam.optional(), cursor: z.string().min(1).optional() })
  .strict();

const DEFAULT_LIMIT = 50;

function filtersKey(f: Filters): Record<string, unknown> {
  return { from: f.from, to: f.to, min: f.minAmount, max: f.maxAmount, category: f.category };
}

export function transactionRoutes(db: Db, keys: CursorKeys): Router {
  const router = Router();

  const requireAccount = (id: string) => {
    if (!accountExists(db, id)) {
      throw new ApiProblem(404, 'account-not-found', 'Account not found', id);
    }
  };

  router.get('/v1/accounts/:id/transactions', (req, res) => {
    const accountId = req.params.id as string;
    requireAccount(accountId);
    const q = parseOrProblem(keysetQuery, req.query);
    const filters = toFilters(q);
    const limit = q.limit ?? DEFAULT_LIMIT;
    const qh = queryHash({ scope: 'keyset', account: accountId, ...filtersKey(filters) });

    let after: KeysetPos | null = null;
    if (q.cursor !== undefined) {
      const pos = decodeCursor(keys, q.cursor, qh);
      after = parseOrProblem(posSchema, pos, 'cursor-invalid');
    }

    const { rows, hasMore } = fetchKeysetPage(db, accountId, filters, after, limit);
    const last = rows[rows.length - 1];
    const next =
      hasMore && last
        ? encodeCursor(
            keys,
            { b: last.booked_at as string, t: last.txn_id } satisfies KeysetPos,
            qh,
          )
        : null;
    res.json({ data: rows, has_more: hasMore, next_cursor: next });
  });

  router.get('/v1/accounts/:id/transactions/legacy', (req, res) => {
    const accountId = req.params.id as string;
    requireAccount(accountId);
    const q = parseOrProblem(offsetQuery, req.query);
    const limit = q.limit ?? DEFAULT_LIMIT;
    const offset = q.offset ?? 0;
    const { rows, hasMore } = fetchOffsetPage(db, accountId, toFilters(q), limit, offset);
    res.json({ data: rows, has_more: hasMore, offset, limit });
  });

  router.get('/v1/accounts/:id/transactions/sync', (req, res) => {
    const accountId = req.params.id as string;
    requireAccount(accountId);
    const q = parseOrProblem(syncQuery, req.query);
    const limit = q.limit ?? DEFAULT_LIMIT;
    const qh = queryHash({ scope: 'sync', account: accountId });

    let afterSeq = 0;
    if (q.cursor !== undefined) {
      const pos = decodeCursor(keys, q.cursor, qh);
      afterSeq = parseOrProblem(syncPosSchema, pos, 'cursor-invalid').seq;
    }

    const page = fetchChanges(db, accountId, afterSeq, limit);
    res.json({
      added: page.added,
      modified: page.modified,
      removed: page.removed,
      next_cursor: encodeCursor(keys, { seq: page.lastSeq }, qh),
      has_more: page.hasMore,
    });
  });

  return router;
}
