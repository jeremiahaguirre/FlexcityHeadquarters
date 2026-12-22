import { beforeEach, describe, expect, it, vi } from 'vitest';
import { idleHeader, installActivity, noteInput, resetActivity } from './activity';
import { endsFrom, timeoutStep } from './sessionTimeout';

const MIN = 60_000;
const T0 = 1_800_000_000_000;
/** Asked at T0: 30 minutes idle left, 12 hours in all. */
const fresh = endsFrom({ idleLeft: 1800, left: 12 * 3600, idleMinutes: 30 }, T0);

describe('when to warn about automatic sign-out', () => {
  it('nothing to say while there is plenty of time', () => {
    expect(timeoutStep(fresh, T0 + 10 * MIN, T0 - 1000)).toBe('none');
  });
  it('tells the API every few minutes that someone is using a screen that makes no requests', () => {
    expect(timeoutStep(fresh, T0 + 2 * MIN, T0 + MIN)).toBe('none');
    expect(timeoutStep(fresh, T0 + 3 * MIN, T0 + MIN)).toBe('ask');
  });
  it('checks with the API before warning, then warns, and asks again when touched or now and then', () => {
    expect(timeoutStep(fresh, T0 + 28.5 * MIN, T0 - 1000)).toBe('ask');
    const at = T0 + 28.5 * MIN;
    const confirmed = endsFrom({ idleLeft: 90, left: 11 * 3600, idleMinutes: 30 }, at);
    expect(timeoutStep(confirmed, at + 5000, T0 - 1000)).toBe('idle');
    expect(timeoutStep(confirmed, at + 5000, at + 4000)).toBe('ask');
    expect(timeoutStep(confirmed, at + 20_000, T0 - 1000)).toBe('ask');
  });
  it('at the end it asks the API, which signs out: never the device alone', () => {
    expect(timeoutStep(fresh, T0 + 30 * MIN, T0 - 1000)).toBe('ask');
  });
  it('warns five minutes before the longest sign-in allowed is up', () => {
    const e = endsFrom({ idleLeft: 1800, left: 290, idleMinutes: 30 }, T0);
    expect(timeoutStep(e, T0 + 1000, T0 - 1000)).toBe('ending');
  });
});

describe('activity', () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
    resetActivity();
  });

  it('a new tab counts as use; a page that reloads by itself doesn’t', () => {
    expect(idleHeader()).toEqual({ 'x-fh-idle': '0' });
    noteInput(Date.now() - 10 * MIN);
    resetActivity(); // the reload
    expect(Number(idleHeader()['x-fh-idle'])).toBeGreaterThanOrEqual(600);
  });

  it('only what a person does counts, not events made by a script', () => {
    noteInput(Date.now() - 10 * MIN);
    let on: ((e: Event) => void) | undefined;
    installActivity({ addEventListener: (_: string, fn: never) => void (on = fn), removeEventListener: () => undefined } as never);
    on!({ isTrusted: false } as Event);
    expect(Number(idleHeader()['x-fh-idle'])).toBeGreaterThanOrEqual(600);
    on!({ isTrusted: true } as Event);
    expect(idleHeader()).toEqual({ 'x-fh-idle': '0' });
  });
});
