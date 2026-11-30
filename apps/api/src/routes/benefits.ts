/**
 * Benefits administration: the plans the city offers (pension, health, dental,
 * life, disability, union dues…) and who is enrolled. Pay runs take each
 * person's shares automatically, with the right tax treatment.
 */
import { Router } from 'express';
import { z } from 'zod';
import { type AuthContext, authOf, requireFeature, requirePermission, requireWholeOrganization } from '../auth/middleware.js';
import { type Tx, audit, withTenant } from '../lib/db.js';
import { HttpError, conflict, notFound } from '../lib/errors.js';
import { h } from './context.js';

export const benefitsRouter = Router();
benefitsRouter.use(['/benefits', '/me/benefits'], requireFeature('payroll'));

/**
 * Who can be enrolled: active staff's names only, for a benefits administrator without the staff
 * directory. Benefits are administered for the whole organization (like every route here), so a
 * department-limited holder is refused rather than given everyone's names.
 */
benefitsRouter.get(
  '/benefits/people',
  requirePermission('benefits.manage'),
  requireWholeOrganization('benefits.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const people = await withTenant(a.tenantId, (tx) => tx.user.findMany({ where: { status: 'ACTIVE', anonymizedAt: null }, select: { id: true, firstName: true, lastName: true }, orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }] }));
    res.json(people.map((p) => ({ id: p.id, name: `${p.firstName} ${p.lastName}` })));
  }),
);

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const KINDS = ['PENSION', 'HEALTH', 'DENTAL', 'LIFE', 'DISABILITY', 'UNION_DUES', 'EAP', 'OTHER'] as const;
const planBody = z.object({
  name: z.string().trim().min(2).max(80),
  nameFr: z.string().trim().max(80).nullable().optional(),
  kind: z.enum(KINDS),
  provider: z.string().trim().max(80).nullable().optional(),
  employeePercent: z.number().min(0).max(100).default(0),
  employeeAmount: z.number().min(0).max(10_000).default(0),
  employerPercent: z.number().min(0).max(100).default(0),
  employerAmount: z.number().min(0).max(10_000).default(0),
  employerTaxable: z.boolean().default(false),
  active: z.boolean().default(true),
});

const planView = (p: { id: string; name: string; nameFr: string | null; kind: string; provider: string | null; employeePercent: unknown; employeeAmount: unknown; employerPercent: unknown; employerAmount: unknown; employerTaxable: boolean; active: boolean }) => ({
  ...p,
  employeePercent: Number(p.employeePercent),
  employeeAmount: Number(p.employeeAmount),
  employerPercent: Number(p.employerPercent),
  employerAmount: Number(p.employerAmount),
});

/**
 * Your own enrolment is someone else's job (SEC-26). When nobody else can do it (you're the city's
 * only HR administrator), you may, at the plan's own rates only, and it's audited as a self-change.
 */
async function assertMaySelfAdminister(tx: Tx, a: AuthContext, override: boolean) {
  const others = await tx.user.count({ where: { id: { not: a.userId }, status: 'ACTIVE', roles: { has: 'HR_ADMIN' } } });
  if (others) throw new HttpError(403, 'SELF_BENEFITS', 'Another HR administrator enrolls you in benefits or ends your enrolment.');
  if (override) throw new HttpError(403, 'SELF_BENEFITS', 'Your own enrolment uses the plan’s rates; another HR administrator would have to set a different amount.');
  await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'benefits.self_change', entity: 'User', entityId: a.userId, after: { reason: 'only HR administrator' } });
}

benefitsRouter.get(
  '/benefits',
  requirePermission('benefits.manage'),
  requireWholeOrganization('benefits.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const out = await withTenant(a.tenantId, async (tx) => {
      const [plans, enrollments] = await Promise.all([
        tx.benefitPlan.findMany({ orderBy: [{ active: 'desc' }, { kind: 'asc' }, { name: 'asc' }] }),
        tx.benefitEnrollment.findMany({ include: { user: { select: { id: true, firstName: true, lastName: true } } }, orderBy: { startsOn: 'desc' } }),
      ]);
      const today = new Date(new Date().toISOString().slice(0, 10));
      return {
        plans: plans.map((p) => ({ ...planView(p), enrolled: enrollments.filter((e) => e.planId === p.id && (!e.endsOn || e.endsOn >= today)).length })),
        enrollments: enrollments.map((e) => ({
          id: e.id,
          planId: e.planId,
          userId: e.userId,
          name: `${e.user.firstName} ${e.user.lastName}`,
          startsOn: e.startsOn.toISOString().slice(0, 10),
          endsOn: e.endsOn?.toISOString().slice(0, 10) ?? null,
          coverage: e.coverage,
          employeeAmount: e.employeeAmount != null ? Number(e.employeeAmount) : null,
        })),
      };
    });
    res.json(out);
  }),
);

benefitsRouter.post(
  '/benefits/plans',
  requirePermission('benefits.manage'),
  requireWholeOrganization('benefits.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const body = planBody.parse(req.body);
    const p = await withTenant(a.tenantId, async (tx) => {
      if (await tx.benefitPlan.findFirst({ where: { name: { equals: body.name, mode: 'insensitive' } } })) throw conflict('PLAN_EXISTS', 'There is already a plan with that name.');
      const created = await tx.benefitPlan.create({ data: { ...body, nameFr: body.nameFr ?? null, provider: body.provider ?? null, tenantId: a.tenantId } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'benefits.plan.create', entity: 'BenefitPlan', entityId: created.id, after: body });
      return created;
    });
    res.status(201).json(planView(p));
  }),
);

benefitsRouter.put(
  '/benefits/plans/:id',
  requirePermission('benefits.manage'),
  requireWholeOrganization('benefits.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const body = planBody.parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      if (!(await tx.benefitPlan.findUnique({ where: { id } }))) throw notFound('Plan');
      await tx.benefitPlan.update({ where: { id }, data: { ...body, nameFr: body.nameFr ?? null, provider: body.provider ?? null } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'benefits.plan.update', entity: 'BenefitPlan', entityId: id, after: body });
    });
    res.json({ ok: true });
  }),
);

benefitsRouter.post(
  '/benefits/enrollments',
  requirePermission('benefits.manage'),
  requireWholeOrganization('benefits.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.object({ planId: uuid, userId: uuid, startsOn: isoDate, coverage: z.string().trim().max(40).nullable().optional(), employeeAmount: z.number().min(0).max(10_000).nullable().optional() }).parse(req.body);
    const e = await withTenant(a.tenantId, async (tx) => {
      // Your own deductions are set by someone else (SEC-26), like your own bank account and roles.
      if (body.userId === a.userId) await assertMaySelfAdminister(tx, a, body.employeeAmount != null);
      if (!(await tx.benefitPlan.findUnique({ where: { id: body.planId } }))) throw notFound('Plan');
      if (!(await tx.user.findUnique({ where: { id: body.userId } }))) throw notFound('Person');
      const open = await tx.benefitEnrollment.findFirst({ where: { planId: body.planId, userId: body.userId, OR: [{ endsOn: null }, { endsOn: { gte: new Date(body.startsOn) } }] } });
      if (open) throw conflict('ALREADY_ENROLLED', 'This person is already enrolled in this plan. End that enrollment first.');
      const created = await tx.benefitEnrollment.create({ data: { tenantId: a.tenantId, planId: body.planId, userId: body.userId, startsOn: new Date(body.startsOn), coverage: body.coverage ?? null, employeeAmount: body.employeeAmount ?? null } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'benefits.enroll', entity: 'User', entityId: body.userId, after: body });
      return created;
    });
    res.status(201).json({ id: e.id });
  }),
);

benefitsRouter.post(
  '/benefits/enrollments/:id/end',
  requirePermission('benefits.manage'),
  requireWholeOrganization('benefits.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const { endsOn } = z.object({ endsOn: isoDate }).parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const e = await tx.benefitEnrollment.findUnique({ where: { id } });
      if (!e) throw notFound('Enrollment');
      if (e.userId === a.userId) await assertMaySelfAdminister(tx, a, false);
      await tx.benefitEnrollment.update({ where: { id }, data: { endsOn: new Date(endsOn) } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'benefits.end', entity: 'User', entityId: e.userId, after: { planId: e.planId, endsOn } });
    });
    res.json({ ok: true });
  }),
);

/** My benefits: what I'm enrolled in and what each costs me per pay. */
benefitsRouter.get(
  '/me/benefits',
  h(async (req, res) => {
    const a = authOf(req);
    const rows = await withTenant(a.tenantId, (tx) => tx.benefitEnrollment.findMany({ where: { userId: a.userId, OR: [{ endsOn: null }, { endsOn: { gte: new Date(new Date().toISOString().slice(0, 10)) } }] }, include: { plan: true } }));
    res.json(rows.map((e) => ({ id: e.id, plan: planView(e.plan), startsOn: e.startsOn.toISOString().slice(0, 10), endsOn: e.endsOn?.toISOString().slice(0, 10) ?? null, coverage: e.coverage, employeeAmount: e.employeeAmount != null ? Number(e.employeeAmount) : null })));
  }),
);
