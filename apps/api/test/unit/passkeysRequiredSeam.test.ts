/**
 * Tenant.passkeysRequired (D-38) is on for every organization; nothing in the product may turn it
 * off. Only the integration fixtures and load seeds do, for tests about other rules. This keeps any
 * source file, route or seed from starting to write it (review of #172).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const api = new URL('../..', import.meta.url).pathname;
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === 'generated' || f === 'node_modules') return [];
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') || p.endsWith('.mjs') ? [p] : [];
  });

describe('the every-role passkey switch', () => {
  it('is only read by the product, never written', () => {
    const naming = [...files(join(api, 'src')), ...files(join(api, 'scripts')), join(api, 'prisma/seed.ts')]
      .filter((f) => readFileSync(f, 'utf8').includes('passkeysRequired'))
      .map((f) => relative(api, f))
      .sort();
    // The settings loader reads it; requireAuth applies it.
    expect(naming).toEqual(['src/auth/middleware.ts', 'src/services/platform/features.ts']);
  });
});
