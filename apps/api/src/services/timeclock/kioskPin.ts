/**
 * The kiosk PIN's guessing limits, shared by the facility kiosk (routes/kiosk.ts) and quick punch on
 * a person's own phone (routes/quick.ts), so guesses on one count on the other.
 */
import { count, once, record, reserve } from '../../auth/rateLimit.js';
import { verifyPassword } from '../../auth/tokens.js';

/**
 * Wrong PINs only: someone punching in and out all day is never locked.
 * - per employee number: 5 wrong PINs in 15 minutes lock that number for 15 minutes, doubling with
 *   each further lock within 24 hours, up to 24 hours (unknown numbers count the same, so a lock
 *   never says whether a number exists);
 * - per tablet: 15 wrong PINs in 15 minutes (someone trying many numbers) pause the whole tablet
 *   for 15 minutes;
 * - per tablet, all punches: 240 in 15 minutes (a shift change at a big facility fits).
 */
export const KIOSK_LIMITS = { pinFailures: 5, pinWindowMs: 15 * 60_000, pinBaseLockMs: 15 * 60_000, pinMaxLockMs: 24 * 3_600_000, tabletFailures: 15, tabletWindowMs: 15 * 60_000, tabletLockMs: 15 * 60_000, tabletRequests: 240 };
const DAY_MS = 86_400_000;

export const pinKey = (tenantId: string, employeeNumber: string) => `kiosk-pin:${tenantId}:${employeeNumber}`;

/** The current lock on an employee number, if any: the nth lock today lasts base × 2^(n−1). */
async function pinLocked(key: string): Promise<boolean> {
  const locks = await count(`${key}:locks`, DAY_MS);
  if (!locks) return false;
  const ms = Math.min(KIOSK_LIMITS.pinMaxLockMs, KIOSK_LIMITS.pinBaseLockMs * 2 ** (locks - 1));
  return (await count(`${key}:locks`, ms)) > 0;
}

/**
 * Takes a place among the number's allowed wrong PINs before the PIN is checked, so a burst of
 * parallel guesses can't all slip under the limit; a right PIN gives it back. Null while locked.
 */
export async function reservePin(key: string): Promise<(() => Promise<void>) | null> {
  if (await pinLocked(key)) return null;
  return reserve(key, KIOSK_LIMITS.pinFailures, KIOSK_LIMITS.pinWindowMs);
}

/** A dummy check for an unknown number or one without a PIN: the same work, the same timing. */
export async function pinMatches(pin: string, hash: string | null | undefined): Promise<boolean> {
  return hash ? verifyPassword(`kiosk:${pin}`, hash) : verifyPassword(`kiosk:${pin}`, 'scrypt$AAAA$AAAA').then(() => false);
}

/**
 * After a wrong PIN: the failure that reaches the limit locks the number (once: the check and the
 * lock are one step per key). Returns how long that new lock lasts and how many today, or null.
 */
export async function lockAfterFailure(key: string): Promise<{ locks: number; minutes: number } | null> {
  const locks = await once(`${key}:locks`, async () => {
    if ((await count(key, KIOSK_LIMITS.pinWindowMs)) < KIOSK_LIMITS.pinFailures || (await pinLocked(key))) return null;
    await record(`${key}:locks`);
    return count(`${key}:locks`, DAY_MS);
  });
  return locks ? { locks, minutes: Math.min(KIOSK_LIMITS.pinMaxLockMs, KIOSK_LIMITS.pinBaseLockMs * 2 ** (locks - 1)) / 60_000 } : null;
}
