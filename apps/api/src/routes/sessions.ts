/**
 * Where someone is signed in (the owner's decision 2): their own list, ending one sign-in or all the
 * others, and HR ending everything a person has open. An ended sign-in stops at its next request.
 */
import { Router } from 'express';
import { z } from 'zod';
import { type AuthContext, authOf, requirePermission } from '../auth/middleware.js';
import { endAccess, endSessions, forgetSessionClock, lockSessions, pastLimit } from '../auth/sessions.js';
import type { UserSession } from '../generated/prisma/client.js';
import { type Tx, audit, withTenant } from '../lib/db.js';
import { invalid, notFound } from '../lib/errors.js';
import { notify } from '../services/notifications/notifier.js';
import { forgetSessions } from '../services/people/customRoles.js';
import { assertMayChangeIdentity } from '../services/people/emailChange.js';
import { assertUserInScope } from '../services/people/scope.js';
import { h } from './context.js';

export const sessionsRouter = Router();
const uuid = z.string().uuid();

/** The person's open sign-ins that hold a place, newest first, and this one. */
async function openOf(tx: Tx, a: AuthContext): Promise<UserSession[]> {
  if (!a.session) return [];
  const { id, limits } = a.session;
  const open = await tx.userSession.findMany({ where: { userId: a.userId, endedAt: null }, orderBy: [{ startedAt: 'desc' }, { id: 'asc' }] });
  return open.filter((s) => s.id === id || (s.admittedAt && !pastLimit(s, limits)));
}

/** Devices that still take quick punch (routes/quick.ts) though the sign-in that remembered them is over. */
const quickOnly = (tx: Tx, a: AuthContext, open: UserSession[]) =>
  tx.trustedDevice.findMany({
    where: { userId: a.userId, revokedAt: null, expiresAt: { gt: new Date() }, sessionsVersion: a.sessionsVersion ?? 0, OR: [{ sessionId: null }, { sessionId: { notIn: open.map((s) => s.id) } }] },
    orderBy: { createdAt: 'desc' },
  });

sessionsRouter.get(
  '/me/sessions',
  h(async (req, res) => {
    const a = authOf(req);
    const [open, devices] = await withTenant(a.tenantId, async (tx) => {
      const mine = await openOf(tx, a);
      return [mine, await quickOnly(tx, a, mine)] as const;
    });
    res.json({
      most: a.session?.limits.sessions ?? null,
      sessions: open.map((s) => ({ id: s.id, device: s.device, startedAt: s.startedAt, lastActiveAt: s.lastActiveAt, current: s.id === a.session?.id })),
      devices: devices.map((d) => ({ id: d.id, device: d.device, rememberedAt: d.createdAt, expiresAt: d.expiresAt })),
    });
  }),
);

/** Ends these of the person's sign-ins, and quick punch on their devices. */
async function end(tx: Tx, a: AuthContext, ids: string[], action: string) {
  for (const id of ids) await endSessions(tx, { userId: a.userId, id }, 'ended');
  await tx.trustedDevice.updateMany({ where: { userId: a.userId, sessionId: { in: ids }, revokedAt: null }, data: { revokedAt: new Date() } });
  await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action, entity: 'User', entityId: a.userId, after: { ended: ids.length } });
}

/** Signs out everywhere else, and forgets every other device's quick punch. */
sessionsRouter.delete(
  '/me/sessions',
  h(async (req, res) => {
    const a = authOf(req);
    const here = a.session?.id;
    if (!here) throw notFound('Session');
    const ids = await withTenant(a.tenantId, async (tx) => {
      await lockSessions(tx, a.userId, 'end');
      // Every one still open, listed or not: one may still owe its second factor, and one from the
      // version before has only its refresh tokens until it next refreshes.
      const rows = await tx.userSession.findMany({ where: { userId: a.userId, id: { not: here } }, select: { id: true, endedAt: true } });
      const tokens = await tx.refreshToken.findMany({ where: { userId: a.userId, revokedAt: null, expiresAt: { gt: new Date() }, familyId: { notIn: [here, ...rows.map((s) => s.id)] } }, select: { familyId: true } });
      const others = [...new Set([...rows.filter((s) => !s.endedAt).map((s) => s.id), ...tokens.map((s) => s.familyId)])];
      await end(tx, a, others, 'session.ended_others');
      await tx.trustedDevice.updateMany({ where: { userId: a.userId, revokedAt: null, OR: [{ sessionId: null }, { sessionId: { not: here } }] }, data: { revokedAt: new Date() } });
      return others;
    });
    for (const id of ids) await forgetSessionClock(id);
    res.json({ ended: ids.length });
  }),
);

sessionsRouter.delete(
  '/me/sessions/:id',
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    await withTenant(a.tenantId, async (tx) => {
      await lockSessions(tx, a.userId, 'end');
      if (!(await tx.userSession.count({ where: { id, userId: a.userId, endedAt: null } }))) throw notFound('Session');
      await end(tx, a, [id], 'session.ended');
    });
    await forgetSessionClock(id);
    res.status(204).end();
  }),
);

/** Forgets quick punch on a device whose sign-in is already over. */
sessionsRouter.delete(
  '/me/quick-devices/:id',
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const { count } = await withTenant(a.tenantId, (tx) => tx.trustedDevice.updateMany({ where: { id, userId: a.userId, revokedAt: null }, data: { revokedAt: new Date() } }));
    if (!count) throw notFound('Device');
    res.status(204).end();
  }),
);

/** HR ends everything a person has open: a lost phone, a shared computer left signed in. They can sign in again. */
sessionsRouter.post(
  '/users/:id/end-sessions',
  requirePermission('users.write'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    if (id === a.userId) throw invalid('OWN_SESSIONS', 'End your own sign-ins from your profile.');
    const ended = await withTenant(a.tenantId, async (tx) => {
      await assertUserInScope(tx, a, id);
      const person = await tx.user.findUnique({ where: { id }, select: { id: true, roles: true } });
      if (!person) throw notFound('Person');
      // As for deactivating them: nobody can keep signing out someone whose access goes beyond theirs.
      await assertMayChangeIdentity(tx, a, person, 'sessions');
      await lockSessions(tx, id, 'end');
      const open = await tx.userSession.count({ where: { userId: id, endedAt: null } });
      // The version too: access tokens and quick punch's short ones stop at once.
      await tx.user.update({ where: { id }, data: { sessionsVersion: { increment: 1 } } });
      await endAccess(tx, { userId: id });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'session.ended_by_hr', entity: 'User', entityId: id, after: { ended: open } });
      await notify(tx, a.tenantId, [{ userId: id, type: 'sessions_ended_by_hr', link: '/profile' }]);
      return open;
    });
    await forgetSessions(id);
    res.json({ ended });
  }),
);
