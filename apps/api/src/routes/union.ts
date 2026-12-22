import { type RequestHandler, Router } from 'express';
import { z } from 'zod';
import { authOf, requireFeature } from '../auth/middleware.js';
import { config } from '../config.js';
import { HttpError } from '../lib/errors.js';
import { UNION_CHECK_HEADER, unionAccessOf } from '../lib/unionAccess.js';
import { UnionHub } from '../services/union/unionHub.js';
import { h, keys } from './context.js';

/**
 * Union Hub. Access is decided by membership of the union local (stewards manage
 * it), not by employer roles: an HR administrator with no membership is refused.
 * Mounted only when UNION_DATABASE_URL is configured.
 *
 * unionHubRoutes: the routes alone, for the separate service (unionApp.ts), where the main API has
 * already checked the feature (lib/unionAccess.ts). unionRouter: with the feature check, in the API.
 */
export const unionHubRoutes = Router();
export const unionRouter = Router();
unionRouter.use('/union', requireFeature('union'));
// Never open to an FH support visit, here as well as in requireAuth (SEC-24): the router matches
// whatever the letter case, so this holds even if the path test there were bypassed.
unionRouter.use('/union', (req, _res, next) => next(req.auth?.support ? new HttpError(403, 'SUPPORT_NOT_RECORDS', 'Individual records aren’t part of support access.') : undefined));
unionRouter.use(unionHubRoutes);
/**
 * In separate mode (UNION_HUB_MODE=separate) the main API doesn't answer for the hub, but it is
 * where the hub checks each request's sign-in (lib/unionAccess.ts): requireAuth and requireConsent
 * have run, as for every API route, then the union feature; the answer is who and which
 * organization, nothing more. Mounted on /union by routes/features.ts.
 */
export const unionCheck: RequestHandler = (req, res, next) => {
  if (process.env.UNION_HUB_MODE !== 'separate') return next();
  if (req.header(UNION_CHECK_HEADER) !== '1') return next(new HttpError(404, 'UNION_ELSEWHERE', 'The Union Hub is served by its own service.'));
  // Never for an FH support visit, here as on unionRouter (SEC-24): requireAuth refuses it first,
  // and the hub never learns of a visit (the AuthContext it rebuilds has no support field).
  if (req.auth?.support) return next(new HttpError(403, 'SUPPORT_NOT_RECORDS', 'Individual records aren’t part of support access.'));
  requireFeature('union')(req, res, (err?: unknown) => (err ? next(err) : void res.json(unionAccessOf(authOf(req)))));
};
const uuid = z.string().uuid();
let hub: UnionHub | undefined;
const getHub = () => {
  const url = config().UNION_DATABASE_URL;
  if (!url) throw new HttpError(404, 'NOT_ENABLED', 'The Union Hub is not enabled for this organization.');
  hub ??= UnionHub.fromUrl(url, keys());
  return hub;
};

unionHubRoutes.get(
  '/union/locals',
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await getHub().listLocals(a.tenantId, a.userId));
  }),
);

unionHubRoutes.get(
  '/union/locals/:local/threads',
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await getHub().listThreads(a.tenantId, uuid.parse(req.params.local), a.userId));
  }),
);

unionHubRoutes.post(
  '/union/locals/:local/threads',
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.object({ title: z.string().trim().min(3).max(140), body: z.string().trim().min(1).max(8000) }).parse(req.body);
    const id = await getHub().createThread(a.tenantId, uuid.parse(req.params.local), a.userId, body.title, body.body);
    res.status(201).json({ id });
  }),
);

unionHubRoutes.get(
  '/union/locals/:local/threads/:thread',
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await getHub().readThread(uuid.parse(req.params.local), a.userId, uuid.parse(req.params.thread), a.tenantId));
  }),
);

unionHubRoutes.post(
  '/union/locals/:local/threads/:thread/messages',
  h(async (req, res) => {
    const a = authOf(req);
    const { body } = z.object({ body: z.string().trim().min(1).max(8000) }).parse(req.body);
    const id = await getHub().postMessage(uuid.parse(req.params.local), a.userId, uuid.parse(req.params.thread), body, a.tenantId);
    res.status(201).json({ id });
  }),
);

unionHubRoutes.get(
  '/union/locals/:local/seniority',
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await getHub().seniorityRoster(uuid.parse(req.params.local), a.userId, a.tenantId));
  }),
);

unionHubRoutes.get(
  '/union/locals/:local/directory',
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await getHub().directory(a.tenantId, uuid.parse(req.params.local), a.userId));
  }),
);

unionHubRoutes.post(
  '/union/locals/:local/members',
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.object({ userId: uuid, isSteward: z.boolean().default(false) }).parse(req.body);
    await getHub().addMember(a.tenantId, uuid.parse(req.params.local), a.userId, body.userId, body.isSteward);
    res.status(204).end();
  }),
);

/** A steward removes a member from the local (SEC-23); their access ends at once. */
unionHubRoutes.delete(
  '/union/locals/:local/members/:user',
  h(async (req, res) => {
    const a = authOf(req);
    await getHub().removeMember(a.tenantId, uuid.parse(req.params.local), a.userId, uuid.parse(req.params.user));
    res.status(204).end();
  }),
);

/** A steward lifts a suspension (SEC-23), once the person no longer manages staff. */
unionHubRoutes.post(
  '/union/locals/:local/members/:user/reinstate',
  h(async (req, res) => {
    const a = authOf(req);
    await getHub().reinstate(a.tenantId, uuid.parse(req.params.local), a.userId, uuid.parse(req.params.user));
    res.status(204).end();
  }),
);

export async function closeUnionHub(): Promise<void> {
  await hub?.close();
  hub = undefined;
}
