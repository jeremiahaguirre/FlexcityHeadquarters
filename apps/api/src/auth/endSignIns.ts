import type { Tx } from '../lib/db.js';
import { forgetSessions } from '../services/people/customRoles.js';
import { lockSessions } from './tokens.js';

/**
 * Ends every session a person has and every unused emailed or hand-off link, in the caller's
 * transaction: refreshes in progress too (under the lock), and access tokens through the version.
 * Used when a single sign-on link from before the linking rule goes (SEC-06): a session that link
 * opened mustn't outlive it, whether the hourly run clears it or the person's own sign-in replaces it.
 */
export async function endAllSignIns(tx: Tx, userId: string): Promise<void> {
  await lockSessions(tx, userId, 'end');
  await tx.user.update({ where: { id: userId }, data: { sessionsVersion: { increment: 1 } } });
  await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  await tx.authToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } });
  await forgetSessions(userId, tx);
}
