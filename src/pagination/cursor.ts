import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ApiProblem } from '../errors.js';

export interface SigningKey {
  kid: string;
  secret: string;
}

/** `current` signs new cursors; `previous` is still accepted while clients drain. */
export interface CursorKeys {
  current: SigningKey;
  previous?: SigningKey;
}

interface Payload {
  v: 1;
  kid: string;
  pos: unknown;
  qh: string;
}

const invalid = (detail: string) => new ApiProblem(400, 'cursor-invalid', 'Invalid cursor', detail);

function sign(secret: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

/** Hash of the normalised query. Keys are sorted and undefined values dropped. */
export function queryHash(query: Record<string, unknown>): string {
  const canonical = Object.keys(query)
    .filter((k) => query[k] !== undefined)
    .sort()
    .map((k) => [k, query[k]]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32);
}

/** base64url(JSON {v, kid, pos, qh}) + "." + base64url(HMAC-SHA256 over the first segment). */
export function encodeCursor(keys: CursorKeys, pos: unknown, qh: string): string {
  const payload: Payload = { v: 1, kid: keys.current.kid, pos, qh };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(keys.current.secret, body).toString('base64url')}`;
}

/** Verifies signature, key id and query hash; returns the position for the caller to validate. */
export function decodeCursor(keys: CursorKeys, token: string, expectedQh: string): unknown {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw invalid('Malformed cursor');
  const [body, sig] = parts as [string, string];

  let payload: Payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload;
  } catch {
    throw invalid('Malformed cursor');
  }
  if (payload === null || typeof payload !== 'object' || payload.v !== 1) {
    throw invalid('Unsupported cursor version');
  }

  const key = [keys.current, keys.previous].find((k) => k !== undefined && k.kid === payload.kid);
  if (!key) throw invalid('Cursor was signed with an unknown or retired key');

  const expected = sign(key.secret, body);
  const given = Buffer.from(sig, 'base64url');
  // Buffer.from ignores characters outside the base64url alphabet, so also require the canonical
  // encoding: a signature with anything appended or altered must not verify.
  if (
    sig !== expected.toString('base64url') ||
    given.length !== expected.length ||
    !timingSafeEqual(given, expected)
  ) {
    throw invalid('Cursor signature does not match');
  }

  if (payload.qh !== expectedQh) {
    throw new ApiProblem(
      400,
      'cursor-query-mismatch',
      'Cursor does not match this query',
      'The cursor was issued for a different account, endpoint or set of filters',
    );
  }
  return payload.pos;
}
