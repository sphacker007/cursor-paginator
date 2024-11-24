import { z } from 'zod';
import { ApiProblem } from '../errors.js';

export interface Filters {
  from?: string;
  to?: string;
  minAmount?: number;
  maxAmount?: number;
  category?: string;
}

/** Canonical UTC instant; sub-second precision is truncated, so stored strings sort chronologically. */
export function normaliseInstant(input: string): string {
  if (!/^\d{4}-\d{2}-\d{2}(T.+)?$/.test(input)) throw new Error('not an ISO 8601 instant');
  const ms = Date.parse(input);
  if (Number.isNaN(ms)) throw new Error('not an ISO 8601 instant');
  return new Date(ms)
    .toISOString()
    .replace('.000Z', 'Z')
    .replace(/\.\d{3}Z$/, 'Z');
}

export const instant = z.string().transform((s, ctx) => {
  try {
    return normaliseInstant(s);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be an ISO 8601 date or instant' });
    return z.NEVER;
  }
});

const pence = z
  .string()
  .regex(/^\d{1,12}$/, 'must be a non-negative integer')
  .transform(Number);

export const limitParam = z
  .string()
  .regex(/^\d{1,4}$/, 'must be an integer from 1 to 200')
  .transform(Number)
  .refine((n) => n >= 1 && n <= 200, 'must be an integer from 1 to 200');

export const filterShape = {
  from: instant.optional(),
  to: instant.optional(),
  min_amount: pence.optional(),
  max_amount: pence.optional(),
  category: z.string().min(1).max(40).optional(),
};

/** Runs a zod schema and converts failures to a 400 problem. */
export function parseOrProblem<T extends z.ZodType>(
  schema: T,
  input: unknown,
  code = 'invalid-parameter',
): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const detail = result.error.issues
    .map((i) => `${i.path.join('.') || 'request'}: ${i.message}`)
    .join('; ');
  throw new ApiProblem(400, code, 'Invalid request', detail);
}

export function toFilters(q: {
  from?: string;
  to?: string;
  min_amount?: number;
  max_amount?: number;
  category?: string;
}): Filters {
  if (q.min_amount !== undefined && q.max_amount !== undefined && q.min_amount > q.max_amount) {
    throw new ApiProblem(
      400,
      'invalid-parameter',
      'Invalid request',
      'min_amount exceeds max_amount',
    );
  }
  if (q.from !== undefined && q.to !== undefined && q.from >= q.to) {
    throw new ApiProblem(400, 'invalid-parameter', 'Invalid request', 'from must be before to');
  }
  return {
    from: q.from,
    to: q.to,
    minAmount: q.min_amount,
    maxAmount: q.max_amount,
    category: q.category,
  };
}
