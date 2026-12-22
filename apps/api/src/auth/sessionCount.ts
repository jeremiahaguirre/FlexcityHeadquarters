import { audit, withTenant } from '../lib/db.js';
import { notify } from '../services/notifications/notifier.js';
import { type SessionLimits, endSessions, forgetSessionClock, lockSessions, pastLimit, sessionRefusal } from './sessions.js';

/**
 * Gives a new sign-in one of the person's places (decision 2). With every place taken, a second
 * factor (`proven`) ends the oldest sign-in and tells the person; without one the answer is false,
 * and the new sign-in can do nothing but give it. Called on the session's first request that owes
 * nothing else, so every way of signing in goes through here.
 */
export async function admitSession(s: { tenantId: string; userId: string; id: string; limits: SessionLimits; proven: boolean; device: string | null }): Promise<boolean> {
  const replaced = await withTenant(s.tenantId, async (tx) => {
    // One at a time per person: two sign-ins at once can't both take the last place.
    await lockSessions(tx, s.userId, 'end');
    const open = await tx.userSession.findMany({ where: { userId: s.userId, endedAt: null }, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }] });
    const mine = open.find((o) => o.id === s.id);
    if (!mine) throw sessionRefusal('ended');
    if (mine.admittedAt) return [];
    const others = open.filter((o) => o.id !== s.id && o.admittedAt && !pastLimit(o, s.limits));
    const over = others.slice(0, Math.max(0, others.length - s.limits.sessions + 1));
    if (over.length && !s.proven) return null;
    for (const o of over) await endSessions(tx, { userId: s.userId, id: o.id }, 'replaced');
    await tx.userSession.update({ where: { id: s.id }, data: { admittedAt: new Date(), device: s.device } });
    if (over.length) {
      await notify(tx, s.tenantId, [{ userId: s.userId, type: 'session_replaced', params: { count: s.limits.sessions }, link: '/profile' }]);
      await audit(tx, { tenantId: s.tenantId, actorId: s.userId, action: 'session.replaced', entity: 'User', entityId: s.userId, after: { ended: over.length } });
    }
    return over.map((o) => o.id);
  });
  if (!replaced) return false;
  for (const id of [...replaced, s.id]) await forgetSessionClock(id);
  return true;
}
