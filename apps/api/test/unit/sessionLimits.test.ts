import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADMIN_LIMITS, STAFF_LIMITS, idleMsOf, pastLimit } from '../../src/auth/sessions.js';

const MIN = 60_000;
const now = Date.UTC(2026, 11, 22, 18);
const at = (startedMin: number, activeMin: number) => ({ startedAt: new Date(now - startedMin * MIN), lastActiveAt: new Date(now - activeMin * MIN) });

describe('automatic sign-out limits (SECURITY.md decision 2)', () => {
  it('staff: 30 minutes without use, 12 hours in all', () => {
    expect(pastLimit(at(60, 29.9), STAFF_LIMITS, now)).toBeNull();
    expect(pastLimit(at(60, 30), STAFF_LIMITS, now)).toBe('idle');
    expect(pastLimit(at(719.9, 0), STAFF_LIMITS, now)).toBeNull();
    expect(pastLimit(at(720, 0), STAFF_LIMITS, now)).toBe('absolute');
  });

  it('HR-level powers: 15 minutes and 4 hours', () => {
    expect(pastLimit(at(60, 14.9), ADMIN_LIMITS, now)).toBeNull();
    expect(pastLimit(at(60, 15), ADMIN_LIMITS, now)).toBe('idle');
    expect(pastLimit(at(240, 0), ADMIN_LIMITS, now)).toBe('absolute');
  });

  it('reads the idle header as seconds, and anything else as just now', () => {
    expect(idleMsOf('90')).toBe(90_000);
    for (const v of [undefined, '', '-5', '1e9', 'NaN', '99999999']) expect(idleMsOf(v)).toBe(0);
  });

  it('every access token the API signs names its session, or is a support visit or quick punch', () => {
    const src = join(import.meta.dirname, '../../src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.startsWith('generated'));
    const calls = files.flatMap((f) => readFileSync(join(src, f), 'utf8').split('\n').filter((l) => l.includes('signAccessToken({')).map((l) => `${f}: ${l.trim()}`));
    expect(calls.length).toBeGreaterThanOrEqual(8);
    expect(calls.filter((c) => !/\bsid: |\bsup: |\bquick: true/.test(c))).toEqual([]);
  });
});
