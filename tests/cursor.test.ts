import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';
import { ApiProblem } from '../src/errors.js';
import { decodeCursor, encodeCursor, queryHash } from '../src/pagination/cursor.js';
import { KEY_ONE, KEY_TWO, KEYS, tamper } from './helpers.js';

const qh = queryHash({ scope: 'keyset', account: 'a' });
const pos = { b: '2026-09-01T00:00:00Z', t: 'x1' };

function problemOf(fn: () => unknown): ApiProblem {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ApiProblem);
    return e as ApiProblem;
  }
  throw new Error('expected a problem');
}

describe('cursor', () => {
  it('round-trips a position', () => {
    expect(decodeCursor(KEYS, encodeCursor(KEYS, pos, qh), qh)).toEqual(pos);
  });

  it('has the documented shape: base64url JSON { v, kid, pos, qh }, a dot, then the HMAC', () => {
    const token = encodeCursor(KEYS, pos, qh);
    const [body, sig] = token.split('.') as [string, string];
    expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual({
      v: 1,
      kid: 'k2',
      pos,
      qh,
    });
    expect(Buffer.from(sig, 'base64url')).toHaveLength(32);
  });

  it('rejects a flipped payload character as cursor-invalid', () => {
    const p = problemOf(() => decodeCursor(KEYS, tamper(encodeCursor(KEYS, pos, qh)), qh));
    expect([p.status, p.code]).toEqual([400, 'cursor-invalid']);
  });

  it('rejects a truncated signature and malformed tokens', () => {
    const token = encodeCursor(KEYS, pos, qh);
    for (const bad of [token.slice(0, -4), 'nodot', '.', 'a.b.c', '%%%.%%%']) {
      expect(problemOf(() => decodeCursor(KEYS, bad, qh)).code).toBe('cursor-invalid');
    }
  });

  it('accepts a cursor signed by the previous key and rejects a retired key', () => {
    const old = encodeCursor({ current: KEY_ONE }, pos, qh);
    expect(decodeCursor(KEYS, old, qh)).toEqual(pos);
    const retired = { current: KEY_TWO };
    expect(problemOf(() => decodeCursor(retired, old, qh)).code).toBe('cursor-invalid');
  });

  it('rejects a payload that claims a known kid but was signed with another secret', () => {
    const forged = encodeCursor({ current: { kid: 'k2', secret: 'not-the-secret' } }, pos, qh);
    expect(problemOf(() => decodeCursor(KEYS, forged, qh)).code).toBe('cursor-invalid');
  });

  it('reports a different query as cursor-query-mismatch', () => {
    const other = queryHash({ scope: 'keyset', account: 'a', category: 'travel' });
    const p = problemOf(() => decodeCursor(KEYS, encodeCursor(KEYS, pos, qh), other));
    expect([p.status, p.code]).toEqual([400, 'cursor-query-mismatch']);
  });

  it('rejects a signature with stray characters appended', () => {
    const token = encodeCursor(KEYS, pos, qh);
    for (const suffix of ['=', '!!', '*', '\n']) {
      expect(problemOf(() => decodeCursor(KEYS, token + suffix, qh)).code).toBe('cursor-invalid');
    }
  });

  it('refuses keys where previous reuses the kid of current', () => {
    const clash = { current: KEY_ONE, previous: { kid: KEY_ONE.kid, secret: 'other-secret' } };
    expect(() =>
      createApp({ db: openDatabase(':memory:'), clock: () => new Date(), cursorKeys: clash }),
    ).toThrow(/different kid/);
  });

  it('hashes filters independently of key order and ignores undefined values', () => {
    expect(queryHash({ a: 1, b: 2 })).toBe(queryHash({ b: 2, a: 1, c: undefined }));
    expect(queryHash({ a: 1 })).not.toBe(queryHash({ a: 2 }));
  });
});
