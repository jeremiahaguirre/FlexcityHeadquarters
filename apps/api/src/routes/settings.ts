/** Organization settings (HR administrators): facilities, pay codes, rule overrides, retention, sign-in rules and more. */
import type { Prisma } from '../generated/prisma/client.js';
import { Router } from 'express';
import { z } from 'zod';
import { authOf, requireFeature, requirePermission, requireRecentAuth, requireWholeOrganization } from '../auth/middleware.js';
import { type Tx, audit, withTenant } from '../lib/db.js';
import { HttpError, forbidden, invalid, notFound } from '../lib/errors.js';
import { ACCESS_ROLES, vocabularyOf } from '../services/people/vocabulary.js';
import { ALLOWED_OVERRIDE_KEYS } from '../services/compliance/provincialRules.js';
import { h } from './context.js';
import { forgetFeatures, resolveFeatures, tenantSettings } from '../services/platform/features.js';
import { isWaiting, requestApproval } from '../services/approvals/approvals.js';
import { lockTenant } from '../lib/tenantSettings.js';
import { RETENTION_DEFAULTS, RETENTION_KEYS, RETENTION_LIMITS, readRetention } from '../services/privacy/retention.js';
import { offDaySummary } from '../services/payroll/holidayRules.js';
import { cityHolidayDates, cityRule, validRule } from '../services/payroll/cityHolidays.js';
import { reliabilityPolicy } from '../services/reliability/load.js';
import { RECOVERY_MODES, RULES, lastRestart, nextRestart } from '../services/reliability/score.js';

export const settingsRouter = Router();
settingsRouter.use('/settings', requirePermission('tenant.configure'), requireWholeOrganization('tenant.configure'));

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const province = z.enum(['BC', 'AB', 'SK', 'MB', 'ON', 'QC', 'NB', 'NS', 'PE', 'NL', 'YT', 'NT', 'NU']);
const timezone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return tz.startsWith('America/');
  } catch {
    return false;
  }
}, 'Use a Canadian time zone such as America/Toronto.');
const day = (s: string | null | undefined) => (s ? new Date(`${s}T00:00:00Z`) : null);
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

settingsRouter.get(
  '/settings',
  h(async (req, res) => {
    const a = authOf(req);
    const out = await withTenant(a.tenantId, async (tx) => {
      const [tenant, facilities, payCodes, overrides, calendar] = await Promise.all([
        tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId } }),
        tx.facility.findMany({ orderBy: { name: 'asc' } }),
        tx.payCodeMapping.findMany({ orderBy: [{ key: 'asc' }] }),
        tx.ruleOverride.findMany({ orderBy: [{ ruleKey: 'asc' }, { effectiveFrom: 'desc' }] }),
        tx.schoolCalendarPeriod.findMany({ orderBy: { startsOn: 'asc' } }),
      ]);
      return {
        organization: {
          name: tenant.name,
          subdomain: tenant.subdomain,
          logoUrl: tenant.logoUrl,
          themeColors: tenant.themeColors,
          defaultLocale: tenant.defaultLocale,
          timeFormat: tenant.timeFormat,
          payWeekStartDay: tenant.payWeekStartDay,
          vacationPayMode: tenant.vacationPayMode,
          payrollRetentionYears: tenant.payrollRetentionYears,
          features: (await tenantSettings(a.tenantId)).features,
        },
        facilities: await (async () => {
          const codes = [...new Set(facilities.map((f) => f.weatherSite ?? f.weatherSiteAuto).filter((x): x is string => !!x))];
          const sites = codes.length ? await tx.weatherSite.findMany({ where: { site: { in: codes } }, select: { site: true, nameEn: true, nameFr: true } }) : [];
          return facilities.map((f) => {
            const s = sites.find((x) => x.site === (f.weatherSite ?? f.weatherSiteAuto));
            return { ...f, latitude: f.latitude?.toNumber() ?? null, longitude: f.longitude?.toNumber() ?? null, weatherSiteName: s ? { en: s.nameEn, fr: s.nameFr ?? s.nameEn } : null };
          });
        })(),
        payCodes,
        ruleOverrides: overrides.map((o) => ({ ...o, effectiveFrom: iso(o.effectiveFrom), effectiveTo: iso(o.effectiveTo) })),
        schoolCalendar: calendar.map((c) => ({ id: c.id, kind: c.kind, name: c.name, startsOn: iso(c.startsOn), endsOn: iso(c.endsOn) })),
        allowedRuleKeys: [...ALLOWED_OVERRIDE_KEYS],
      };
    });
    res.json(out);
  }),
);

settingsRouter.patch(
  '/settings',
  h(async (req, res) => {
    const a = authOf(req);
    const body = z
      .object({
        name: z.string().min(2).max(120),
        logoUrl: z.string().url().startsWith('https://').nullable(),
        themeColors: z.object({ primary: hex, primaryHover: hex, primaryContrast: hex, accent: hex }).partial(),
        defaultLocale: z.enum(['en-CA', 'fr-CA']),
        timeFormat: z.enum(['auto', '12h', '24h']),
        payWeekStartDay: z.number().int().min(0).max(6),
        vacationPayMode: z.enum(['PAY_EACH_PERIOD', 'ACCRUE']),
        payrollRetentionYears: z.number().int().min(6).max(15),
      })
      .partial()
      .parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const row = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId } });
      // Only the fields that changed: the full row holds sealed payroll and bank-connection settings.
      const before = Object.fromEntries(Object.keys(body).map((k) => [k, (row as Record<string, unknown>)[k]]));
      await tx.tenant.update({ where: { id: a.tenantId }, data: body as Prisma.TenantUpdateInput });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'settings.update', entity: 'Tenant', entityId: a.tenantId, before, after: body });
    });
    res.json({ ok: true });
  }),
);

export const facilityBody = z.object({
  name: z.string().min(2).max(120),
  province,
  timezone,
  latitude: z.number().min(41).max(84).nullable(),
  longitude: z.number().min(-142).max(-52).nullable(),
  geoRadiusM: z.number().int().min(25).max(2000),
  costCenter: z.string().max(40).nullable(),
  rotationMinutes: z.number().int().min(10).max(120).optional(),
  maxOnChairMinutes: z.number().int().min(30).max(480).optional(),
  /** Demand forecast: how the weather is expected to move attendance. */
  exposure: z.enum(['INDOOR', 'OUTDOOR', 'MIXED']).optional(),
  venueKind: z.enum(['POOL', 'PARK', 'BEACH', 'ARENA', 'COMMUNITY_CENTRE', 'OTHER']).optional(),
  /** An ECCC city forecast site such as "bc-48"; null = the nearest to the coordinates. */
  weatherSite: z.string().trim().toLowerCase().regex(/^[a-z]{2}-\d{1,4}$/, 'A forecast site looks like bc-48.').nullable().optional(),
});

settingsRouter.post(
  '/settings/facilities',
  h(async (req, res) => {
    const a = authOf(req);
    const body = facilityBody.parse(req.body);
    const f = await withTenant(a.tenantId, (tx) => tx.facility.create({ data: { ...body, tenantId: a.tenantId } }));
    res.status(201).json({ id: f.id });
  }),
);

settingsRouter.patch(
  '/settings/facilities/:id',
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const body = facilityBody.partial().parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.facility.findUnique({ where: { id } });
      if (!before) throw notFound('Facility');
      // Moved: the weather job finds the nearest forecast site again.
      const moved = (body.latitude !== undefined && body.latitude !== before.latitude?.toNumber()) || (body.longitude !== undefined && body.longitude !== before.longitude?.toNumber());
      await tx.facility.update({ where: { id }, data: { ...body, ...(moved ? { weatherSiteAuto: null } : {}) } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'facility.update', entity: 'Facility', entityId: id, before, after: body });
    });
    res.json({ ok: true });
  }),
);

settingsRouter.put(
  '/settings/pay-codes',
  h(async (req, res) => {
    const a = authOf(req);
    const rows = z
      .array(
        z.object({
          key: z.enum(['REGULAR', 'OVERTIME_1_5', 'OVERTIME_2_0', 'STAT_WORKED', 'STAT_HOLIDAY_PAY', 'SHIFT_PREMIUM', 'VACATION_PAY', 'REPORTING_PAY', 'SCHEDULE_CHANGE_PREMIUM', 'STANDBY_PAY', 'CALLBACK_PAY', 'REIMBURSEMENT', 'LEAVE_PAY']),
          positionId: uuid.nullable(),
          code: z.string().trim().min(1).max(40),
        }),
      )
      .max(200)
      .parse(req.body);
    const seen = new Set(rows.map((r) => `${r.key}|${r.positionId}`));
    if (seen.size !== rows.length) throw invalid('PAY_TYPE_TWICE', 'Each pay type can be mapped once per position.');
    await withTenant(a.tenantId, async (tx) => {
      await tx.payCodeMapping.deleteMany({});
      if (rows.length) await tx.payCodeMapping.createMany({ data: rows.map((r) => ({ ...r, tenantId: a.tenantId })) });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'paycodes.replace', entity: 'Tenant', entityId: a.tenantId, after: rows });
    });
    res.json({ ok: true, count: rows.length });
  }),
);

/** Collective-agreement overrides. Values are type-checked per key. */
settingsRouter.post(
  '/settings/rule-overrides',
  h(async (req, res) => {
    const a = authOf(req);
    const body = z
      .object({ province: province.nullable(), ruleKey: z.string(), value: z.unknown(), effectiveFrom: isoDate, effectiveTo: isoDate.nullable(), source: z.string().min(3).max(200) })
      .parse(req.body);
    if (!ALLOWED_OVERRIDE_KEYS.has(body.ruleKey)) throw invalid('RULE_NOT_OVERRIDABLE', `Rules that can be overridden: ${[...ALLOWED_OVERRIDE_KEYS].join(', ')}.`);
    if (body.effectiveTo && body.effectiveTo < body.effectiveFrom) throw invalid('ENDS_BEFORE_START', 'The end date must be after the start date.');
    const v = body.value;
    const okValue =
      body.ruleKey === 'overtime.method'
        ? v === 'stacked' || v === 'greater_of'
        : body.ruleKey === 'vacation.tiers'
          ? Array.isArray(v) && v.every((t) => typeof t?.minYears === 'number' && typeof t?.percent === 'number' && t.percent > 0 && t.percent <= 20)
          : v === null || (typeof v === 'number' && v > 0 && v <= 80);
    if (!okValue) throw invalid('RULE_VALUE_INVALID', 'That value is not valid for this rule.');
    const o = await withTenant(a.tenantId, async (tx) => {
      const created = await tx.ruleOverride.create({
        data: { tenantId: a.tenantId, province: body.province, ruleKey: body.ruleKey, value: body.value as Prisma.InputJsonValue, effectiveFrom: day(body.effectiveFrom)!, effectiveTo: day(body.effectiveTo), source: body.source },
      });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'rule.override', entity: 'RuleOverride', entityId: created.id, after: body });
      return created;
    });
    res.status(201).json({ id: o.id });
  }),
);

settingsRouter.delete(
  '/settings/rule-overrides/:id',
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    await withTenant(a.tenantId, async (tx) => {
      await tx.ruleOverride.delete({ where: { id } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'rule.override.delete', entity: 'RuleOverride', entityId: id });
    });
    res.status(204).end();
  }),
);

settingsRouter.put(
  '/settings/school-calendar',
  h(async (req, res) => {
    const a = authOf(req);
    const periods = z
      .array(z.object({ kind: z.enum(['TERM', 'BREAK']), name: z.string().min(2).max(80), startsOn: isoDate, endsOn: isoDate }))
      .max(60)
      .parse(req.body);
    for (const p of periods) if (p.endsOn < p.startsOn) throw invalid('ENDS_BEFORE_START', `"${p.name}" ends before it starts.`, { name: p.name });
    await withTenant(a.tenantId, async (tx) => {
      await tx.schoolCalendarPeriod.deleteMany({});
      if (periods.length) {
        await tx.schoolCalendarPeriod.createMany({ data: periods.map((p) => ({ tenantId: a.tenantId, kind: p.kind, name: p.name, startsOn: day(p.startsOn)!, endsOn: day(p.endsOn)! })) });
      }
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'schoolcalendar.replace', entity: 'Tenant', entityId: a.tenantId, after: periods });
    });
    res.json({ ok: true, count: periods.length });
  }),
);

// ------------------------------------------------- Names for the built-in roles

/** The organization's profile (aquatic, municipal, private) and its own names for the built-in roles. */
settingsRouter.get(
  '/settings/role-labels',
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await withTenant(a.tenantId, (tx) => vocabularyOf(tx, a.tenantId)));
  }),
);

/**
 * Which default words to use (`profile`: AQUATIC, MUNICIPAL, PRIVATE, or null to work it out) and the
 * organization's own names (`roleLabels`): a role left out (or null) goes back to the default words.
 */
settingsRouter.put(
  '/settings/role-labels',
  h(async (req, res) => {
    const a = authOf(req);
    // Names show in every department: set for the whole organization.
    if (a.scope) throw forbidden('Role names are set for the whole organization, by HR.');
    const name = z.string().trim().min(2).max(60);
    const entry = z.object({ en: name, fr: name }).nullable().optional();
    const b = z
      .object({ profile: z.enum(['AQUATIC', 'MUNICIPAL', 'PRIVATE']).nullable(), roleLabels: z.object(Object.fromEntries(ACCESS_ROLES.map((r) => [r, entry]))).strict() })
      .strict()
      .parse(req.body);
    const labels = Object.fromEntries(Object.entries(b.roleLabels).filter(([, v]) => v));
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { roleLabels: true, roleVocabulary: true } });
      await tx.tenant.update({ where: { id: a.tenantId }, data: { roleLabels: labels, roleVocabulary: b.profile } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'settings.role_labels', entity: 'Tenant', entityId: a.tenantId, before: { profile: before.roleVocabulary, roleLabels: before.roleLabels }, after: { profile: b.profile, roleLabels: labels } });
    });
    res.json(await withTenant(a.tenantId, (tx) => vocabularyOf(tx, a.tenantId)));
  }),
);

// ------------------------------------------------- City holidays and closure days

const cityHolidayBody = z.object({
  name: z.string().trim().min(2).max(80),
  nameFr: z.string().trim().min(2).max(80),
  kind: z.enum(['PAID', 'CLOSURE']),
  date: isoDate,
  recurrence: z.enum(['NONE', 'YEARLY_DATE', 'YEARLY_NTH_WEEKDAY', 'YEARLY_LAST_WEEKDAY', 'EASTER_OFFSET']).default('NONE'),
  untilYear: z.number().int().min(2000).max(2200).nullable().default(null),
  province: province.nullable().default(null),
});
const CITY_HOLIDAY_ERRORS: Record<string, string> = {
  UNTIL_BEFORE_START: 'The last year is before the first date.',
  NTH_WEEKDAY_FIFTH: 'A fifth weekday of the month isn’t there every year. Use “last weekday of the month” instead.',
  NOT_LAST_WEEKDAY: 'For “last weekday of the month”, pick a date that is the last such weekday of its month.',
};
const cityHolidayOut = (r: Parameters<typeof cityRule>[0], from: string, to: string) => {
  const c = cityRule(r);
  return { ...c, next: cityHolidayDates(c, from, to) };
};
/** Holidays change pay in every department: set for the whole organization, never by a role limited to departments. */
function orgWide(a: { scope: unknown }) {
  if (a.scope) throw forbidden('Holidays are set for the whole organization, by HR.');
}
function checkRule(b: z.infer<typeof cityHolidayBody>) {
  const bad = validRule(b);
  if (bad) throw new HttpError(400, bad, CITY_HOLIDAY_ERRORS[bad]!);
}

/** The organization's own holidays and closure days, each with its days in the coming year. */
settingsRouter.get(
  '/settings/city-holidays',
  h(async (req, res) => {
    const a = authOf(req);
    orgWide(a);
    const from = new Date().toISOString().slice(0, 10);
    const to = new Date(Date.now() + 366 * 86_400_000).toISOString().slice(0, 10);
    const rows = await withTenant(a.tenantId, (tx) => tx.tenantHoliday.findMany({ orderBy: [{ date: 'asc' }, { name: 'asc' }] }));
    res.json({ holidays: rows.map((r) => cityHolidayOut(r, from, to)) });
  }),
);

settingsRouter.post(
  '/settings/city-holidays',
  h(async (req, res) => {
    const a = authOf(req);
    orgWide(a);
    const b = cityHolidayBody.parse(req.body);
    checkRule(b);
    const row = await withTenant(a.tenantId, async (tx) => {
      if ((await tx.tenantHoliday.count()) >= 100) throw new HttpError(400, 'TOO_MANY_HOLIDAYS', 'An organization can keep up to 100 holidays and closure days.');
      const r = await tx.tenantHoliday.create({ data: { ...b, tenantId: a.tenantId, date: day(b.date)! } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'cityholiday.create', entity: 'TenantHoliday', entityId: r.id, after: b });
      return r;
    });
    res.status(201).json({ id: row.id });
  }),
);

settingsRouter.patch(
  '/settings/city-holidays/:id',
  h(async (req, res) => {
    const a = authOf(req);
    orgWide(a);
    const id = uuid.parse(req.params.id);
    const b = cityHolidayBody.parse(req.body);
    checkRule(b);
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.tenantHoliday.findUnique({ where: { id } });
      if (!before) throw notFound('Holiday');
      await tx.tenantHoliday.update({ where: { id }, data: { ...b, date: day(b.date)! } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'cityholiday.update', entity: 'TenantHoliday', entityId: id, before: cityRule(before), after: b });
    });
    res.json({ ok: true });
  }),
);

settingsRouter.delete(
  '/settings/city-holidays/:id',
  h(async (req, res) => {
    const a = authOf(req);
    orgWide(a);
    const id = uuid.parse(req.params.id);
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.tenantHoliday.findUnique({ where: { id } });
      if (!before) throw notFound('Holiday');
      await tx.tenantHoliday.delete({ where: { id } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'cityholiday.delete', entity: 'TenantHoliday', entityId: id, before: cityRule(before) });
    });
    res.status(204).end();
  }),
);

/** How long routine records are kept (notifications, the email log). */
settingsRouter.get(
  '/settings/retention',
  requirePermission('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    const t = await withTenant(a.tenantId, (tx) => tx.tenant.findFirstOrThrow({ select: { retentionSettings: true } }));
    const waiting = await withTenant(a.tenantId, (tx) => isWaiting(tx, 'retention_shorter'));
    res.json({ ...readRetention(t.retentionSettings), waiting, defaults: RETENTION_DEFAULTS, limits: RETENTION_LIMITS });
  }),
);

/** Keeping records longer applies at once; deleting them sooner waits for a second person (the owner's decision 3). */
settingsRouter.put(
  '/settings/retention',
  requirePermission('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    const body = z
      .object({
        notificationsDays: z.number().int().min(RETENTION_LIMITS.notificationsDays[0]).max(RETENTION_LIMITS.notificationsDays[1]),
        emailLogDays: z.number().int().min(RETENTION_LIMITS.emailLogDays[0]).max(RETENTION_LIMITS.emailLogDays[1]),
        familiesInactiveDays: z.number().int().min(RETENTION_LIMITS.familiesInactiveDays[0]).max(RETENTION_LIMITS.familiesInactiveDays[1]).optional(),
        bookingsDays: z.number().int().min(RETENTION_LIMITS.bookingsDays[0]).max(RETENTION_LIMITS.bookingsDays[1]).optional(),
        messagesDays: z.number().int().min(RETENTION_LIMITS.messagesDays[0]).max(RETENTION_LIMITS.messagesDays[1]).optional(),
        surveysDays: z.number().int().min(RETENTION_LIMITS.surveysDays[0]).max(RETENTION_LIMITS.surveysDays[1]).optional(),
      })
      .parse(req.body);
    const out = await withTenant(a.tenantId, async (tx) => {
      await lockTenant(tx, a.tenantId);
      const before = await tx.tenant.findFirstOrThrow({ select: { retentionSettings: true } });
      const now = readRetention(before.retentionSettings);
      // A period the request leaves out stays as it is.
      const b = { ...now, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) };
      const changes = RETENTION_KEYS.filter((k) => b[k] < now[k]).map((k) => ({ key: k, from: now[k], to: b[k] }));
      const saved = { ...b, ...Object.fromEntries(changes.map((c) => [c.key, c.from])) };
      const approval = changes.length ? await requestApproval(tx, a, 'retention_shorter', { changes }) : null;
      // Nothing kept longer: nothing to save yet.
      if (RETENTION_KEYS.every((k) => saved[k] === now[k])) return { saved, approval };
      // The reliability score's recovery choice lives alongside: keep it.
      const kept = (before.retentionSettings as Record<string, unknown> | null)?.reliability;
      await tx.tenant.update({ where: { id: a.tenantId }, data: { retentionSettings: { ...saved, ...(kept ? { reliability: kept as Prisma.InputJsonValue } : {}) } } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'settings.retention', entity: 'Tenant', entityId: a.tenantId, before: now, after: saved });
      return { saved, approval };
    });
    res.json({ ...out.saved, approval: out.approval ? { id: out.approval.id, status: out.approval.status } : null });
  }),
);

/**
 * How the advisory reliability score recovers: gradually with good attendance (the default),
 * a fresh start every year on a chosen date (Jan 1, or a fiscal or season year), or both.
 * Earlier events are never deleted; they stop counting for the score. Discipline records are separate.
 */
const reliabilityView = async (tx: Tx) => {
  const p = await reliabilityPolicy(tx);
  const now = new Date();
  const resets = p.mode !== 'GRADUAL';
  return { ...p, rules: RULES, lastRestartAt: resets ? lastRestart(now, p) : null, nextRestartAt: resets ? nextRestart(now, p) : null };
};

settingsRouter.get(
  '/settings/reliability',
  requireFeature('reliability'),
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await withTenant(a.tenantId, reliabilityView));
  }),
);

settingsRouter.put(
  '/settings/reliability',
  requireFeature('reliability'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = z
      .object({ mode: z.enum(RECOVERY_MODES), resetMonth: z.number().int().min(1).max(12).default(1), resetDay: z.number().int().min(1).max(31).default(1) })
      .refine((v) => v.resetDay <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][v.resetMonth - 1]!, { message: 'That day isn’t in that month.', path: ['resetDay'] })
      .parse(req.body);
    const out = await withTenant(a.tenantId, async (tx) => {
      await lockTenant(tx, a.tenantId);
      const t = await tx.tenant.findFirstOrThrow({ select: { retentionSettings: true } });
      const current = (t.retentionSettings as Record<string, unknown> | null) ?? {};
      await tx.tenant.update({ where: { id: a.tenantId }, data: { retentionSettings: { ...(current as Prisma.InputJsonObject), reliability: b } } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'settings.reliability', entity: 'Tenant', entityId: a.tenantId, before: current.reliability ?? null, after: b });
      return reliabilityView(tx);
    });
    res.json(out);
  }),
);

/**
 * Which access levels need a second factor (passkey or provider MFA). HR always does. `codes`: whether
 * a one-time code by email or text counts as the second factor too (on unless HR turns it off).
 */
const ALL_ROLES = ['HR_ADMIN', 'AQUATIC_SUPERVISOR', 'HEAD_LIFEGUARD', 'STAFF', 'FRONT_DESK', 'UNION_STEWARD', 'EMPLOYEE'] as const;

settingsRouter.get(
  '/settings/mfa',
  requirePermission('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    const t = await withTenant(a.tenantId, (tx) => tx.tenant.findFirstOrThrow({ select: { mfaRoles: true, mfaCodes: true } }));
    res.json({ roles: t.mfaRoles, all: ALL_ROLES, everyone: ALL_ROLES.every((r) => t.mfaRoles.includes(r)), codes: t.mfaCodes });
  }),
);

settingsRouter.put(
  '/settings/mfa',
  requirePermission('tenant.configure'),
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    if (!a.mfa) throw new HttpError(403, 'PASSKEY_REQUIRED', 'Sign in with your passkey to change who needs one.');
    const b = z.object({ roles: z.array(z.enum(ALL_ROLES)).max(ALL_ROLES.length), codes: z.boolean().optional() }).parse(req.body);
    const roles = [...new Set<(typeof ALL_ROLES)[number]>(['HR_ADMIN', ...b.roles])];
    const codes = await withTenant(a.tenantId, async (tx) => {
      const before = await tx.tenant.findFirstOrThrow({ select: { mfaRoles: true, mfaCodes: true } });
      const codes = b.codes ?? before.mfaCodes;
      await tx.tenant.update({ where: { id: a.tenantId }, data: { mfaRoles: roles, mfaCodes: codes } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'settings.mfa', entity: 'Tenant', entityId: a.tenantId, before: { roles: before.mfaRoles, codes: before.mfaCodes }, after: { roles, codes } });
      return codes;
    });
    forgetFeatures(a.tenantId);
    res.json({ roles, codes });
  }),
);

/**
 * Whether the organization uses seniority: when it does, seniority dates and hours break ties in the
 * overtime order, call-outs and the scheduling assistant, and show on people's records. The Dev console
 * can switch it too (Features).
 */
settingsRouter.get(
  '/settings/seniority',
  requirePermission('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    const t = await withTenant(a.tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { features: true } }));
    res.json({ useSeniority: resolveFeatures(t.features).seniority });
  }),
);

settingsRouter.put(
  '/settings/seniority',
  requirePermission('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    const { useSeniority } = z.object({ useSeniority: z.boolean() }).parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { features: true, featureChoices: true } });
      // The organization's own choice: releases leave it alone (services/platform/releases.ts).
      await tx.tenant.update({ where: { id: a.tenantId }, data: { features: { ...(t.features as Record<string, boolean>), seniority: useSeniority }, featureChoices: [...new Set([...t.featureChoices, 'seniority'])] } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'settings.seniority', entity: 'Tenant', entityId: a.tenantId, after: { useSeniority } });
    });
    forgetFeatures(a.tenantId);
    res.json({ useSeniority });
  }),
);

/**
 * When a statutory holiday falls on a weekend: whether the organization closes on the day the law
 * fixes or on the next weekday (collective agreements), and what someone gets when a holiday falls
 * on their own day off where the province lets the employer choose. Each facility province's
 * default comes back so the screen can explain it.
 */
settingsRouter.get(
  '/settings/holidays',
  requirePermission('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    const out = await withTenant(a.tenantId, async (tx) => {
      const [t, facilities] = await Promise.all([
        tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { holidayObservance: true, holidayOffDayRule: true } }),
        tx.facility.findMany({ select: { province: true } }),
      ]);
      const provinces = [...new Set(facilities.map((f) => f.province))].sort();
      return { observance: t.holidayObservance, offDayRule: t.holidayOffDayRule, provinces: provinces.map(offDaySummary) };
    });
    res.json(out);
  }),
);

settingsRouter.put(
  '/settings/holidays',
  requirePermission('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.object({ observance: z.enum(['STATUTORY', 'NEXT_WEEKDAY']), offDayRule: z.enum(['SUBSTITUTE', 'PAY']).nullable() }).parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { holidayObservance: true, holidayOffDayRule: true } });
      await tx.tenant.update({ where: { id: a.tenantId }, data: { holidayObservance: body.observance, holidayOffDayRule: body.offDayRule } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'settings.holidays', entity: 'Tenant', entityId: a.tenantId, before: { observance: before.holidayObservance, offDayRule: before.holidayOffDayRule }, after: body });
    });
    res.json(body);
  }),
);
