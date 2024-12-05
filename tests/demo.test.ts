import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const strip = (s: string) =>
  s.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');

describe('demo script', () => {
  it('shows offset duplicating and skipping while keyset and sync lose nothing', () => {
    const out = strip(
      execFileSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'scripts/demo.ts')], {
        cwd: root,
        encoding: 'utf8',
      }),
    ).replace(/[ \t]+/g, ' ');
    expect(out).toContain('offset (legacy) 807 819 11 3');
    expect(out).toContain('keyset 807 811 0 0');
    expect(out).toContain('sync (change feed) 819 819 0 0');
    expect(out).toContain('client 2106416 pence, server 2106416 pence');
  });
});
