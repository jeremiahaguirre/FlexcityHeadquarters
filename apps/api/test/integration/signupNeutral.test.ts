/**
 * Whether a child is enrolled is never told to a stranger (SEC-27), checked as a whole: the same
 * steps run in two cities that differ in one thing, whether the family there registered the child
 * the stranger names (Léa) or another one (Zoé). After every step, everything the stranger can see
 * must be the same in both: each answer (status, headers and body), every email to every address
 * they control, and the public page, spots left included. Only random references and ids may differ,
 * and the headers made from them or from the clock (OWN_TO_EACH_ANSWER). The form is also filled in
 * with unusual input in every field: what one case can store and the other can't would tell.
 *
 * What staff might say by phone or at the desk, how long an answer takes, and the cases below named
 * "known difference" aren't covered: SECURITY.md, the signup.ts row, "Remaining".
 */
import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
import { nameKey } from '../../src/services/programs/waitlist.js';
import { applyRetention } from '../../src/services/privacy/retention.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const BORN = inDays(-Math.round(4.5 * 365.25));
const OTHER_BIRTH_DATE = inDays(-Math.round(5.5 * 365.25));
const STRANGER = ['stranger1@example.net', 'stranger2@example.net'] as const;
const THIRD_BIRTH_DATE = inDays(-Math.round(5 * 365.25));
const FAMILY = 'family@example.ca';
const PARENT = 'parent2@example.org';

/** How the family got on file. Only a family registered at the desk is asked by email. */
const ON_FILE = ['desk', 'online', 'desk, name corrected since', 'desk, no birth date'] as const;
type OnFile = (typeof ON_FILE)[number];
type World = Awaited<ReturnType<typeof world>>;
type Asked = { id: string; email: string };
type Form = Record<string, unknown>;
/** Different for every answer by nature: the clock, the request's own id, and a hash of a body with a random reference in it. */
const OWN_TO_EACH_ANSWER = ['date', 'x-request-id', 'etag'];
const headersOf = (r: request.Response) => Object.fromEntries(Object.entries(r.headers as Record<string, string>).map(([k, v]) => [k, OWN_TO_EACH_ANSWER.includes(k) ? '<own>' : v]).sort());
let cities = 0;
let visits = 0;

async function world(enrolled: boolean, onFile: OnFile, capacity: number) {
  const sub = `neutral${String(++cities).padStart(5, '0')}`; // all as long: a length is compared too
  const s = await seedTenant(sub, 0);
  const tenantId = s.tenant.id;
  const staffMember = async (role: 'FRONT_DESK' | 'AQUATIC_SUPERVISOR') => {
    const u = await owner.user.create({ data: { tenantId, roles: [role], employmentStatus: 'PART_TIME', firstName: 'D', lastName: 'K', email: `${role.toLowerCase()}@${sub}.test` } });
    return { id: u.id, token: await signAccessToken({ sub: u.id, tid: tenantId, roles: [role], aat: Math.floor(Date.now() / 1000) }) };
  };
  const [desk, planner] = [await staffMember('FRONT_DESK'), await staffMember('AQUATIC_SUPERVISOR')];
  // Each call from its own address: the limit per address is the same for everyone, and not what is tested.
  const call = (r: request.Test) => r.set('x-tenant-subdomain', sub).set('x-forwarded-for', `10.${(++visits >> 16) & 255}.${(visits >> 8) & 255}.${visits & 255}`);
  const staff = async (method: 'get' | 'post' | 'put' | 'patch', path: string, body: object = {}, who = desk) => {
    const r = await call(request(server)[method](path)).auth(who.token, { type: 'bearer' }).send(body);
    if (r.status >= 300) throw new Error(`${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as unknown;
  };
  await staff('put', '/api/signup/settings', { enabled: true, terms: 'Follow staff instructions.', payment: 'Pay at the front desk.' });
  const campaign = await owner.lessonCampaign.create({ data: { tenantId, name: 'Summer lessons', startsOn: new Date(inDays(-40)), endsOn: new Date(inDays(80)), status: 'PUBLISHED', createdById: desk.id } });
  const set = (name: string, maxSwimmers: number) => owner.lessonClass.create({ data: { tenantId, campaignId: campaign.id, facilityId: s.facility.id, positionId: s.position.id, name, dayOfWeek: 6, daysOfWeek: [6], startMinute: 600, endMinute: 630, startsOn: new Date(inDays(-10)), endsOn: new Date(inDays(62)), maxSwimmers, priceCents: 9500, published: true } });
  const { id: setId } = await set('Preschool 2', capacity);
  await set('Preschool 3', 4);

  const signUp = (email: string, child: string, born = BORN, edit: (form: Form) => void = () => undefined) => {
    const form: Form = {
      setId,
      startedAt: Date.now() - 60_000,
      guardian: { firstName: 'Sam', lastName: 'Roy', email, phone: '250-555-0100' },
      emergency: { name: 'Luc Roy', phone: '250-555-0123' },
      participant: { firstName: child, lastName: 'Tremblay', dateOfBirth: born },
      consents: { terms: true, privacy: true, photo: false, adult: true, guardian: true },
    };
    edit(form);
    return call(request(server).post('/api/public/registrations')).send(form);
  };

  // The only difference between the two cities: which child the family registers.
  const child = enrolled ? 'Léa' : 'Zoé';
  if (onFile === 'online') expect((await signUp(FAMILY, child)).body.status).toBe('ENROLLED');
  else {
    const first = onFile === 'desk, name corrected since' && enrolled ? 'Lia' : child;
    const h = (await staff('post', '/api/households', { name: 'Tremblay', members: [{ role: 'GUARDIAN', firstName: 'Ada', lastName: 'Tremblay', phone: '250-555-0101', email: FAMILY }, { role: 'CHILD', firstName: first, lastName: 'Tremblay', dateOfBirth: onFile === 'desk, no birth date' ? null : BORN }] })) as { id: string };
    const m = await owner.member.findFirstOrThrow({ where: { householdId: h.id, role: 'CHILD' } });
    await staff('post', '/api/registrations', { setId, memberId: m.id, paymentMethod: 'DEBIT' });
    if (first !== child) await staff('patch', `/api/households/${h.id}/members/${m.id}`, { firstName: child });
  }
  const { id: theirs, memberId } = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: setId } });
  const cancel = (id: string) => staff('post', `/api/registrations/${id}/cancel`, { refund: false });
  const requests = async (email: string) => ((await staff('get', '/api/guardian-requests')) as Asked[]).filter((r) => r.email === email);
  let answers: unknown[] = [];
  let byLink = 0;
  let intoHeld = 0;
  /** The files an address made by signing up, whatever staff made of them since. */
  const made = async (email: string) => (await owner.household.findMany({ where: { tenantId, source: 'ONLINE', id: { in: [...(files.get(email) ?? [])] } }, include: { members: true } }));
  const files = new Map<string, Set<string>>();

  return {
    setId,
    /** A sign-up; its answer joins the stranger's view when the address is theirs. */
    signUp: async (email: string, name: string, born?: string, edit?: (form: Form) => void) => {
      const known = new Set((await owner.household.findMany({ where: { tenantId }, select: { id: true } })).map((h) => h.id));
      const r = await signUp(email, name, born, edit);
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(500);
      for (const h of await owner.household.findMany({ where: { tenantId, id: { notIn: [...known] } }, select: { id: true } })) files.set(email, (files.get(email) ?? new Set()).add(h.id));
      if ((STRANGER as readonly string[]).includes(email)) answers.push({ status: r.status, headers: headersOf(r), body: r.body as unknown });
      return r.status;
    },
    /** What staff normally do with an entry they don't want: reject the request, or cancel the registration. */
    staffRemove: async (email: string) => {
      for (const r of await requests(email)) await staff('post', `/api/guardian-requests/${r.id}/reject`);
      const own = (await made(email)).map((f) => f.id);
      for (const e of await owner.lessonEnrollment.findMany({ where: { householdId: { in: own }, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' } })) await cancel(e.id);
    },
    staffApprove: async (email: string) => {
      for (const r of await requests(email)) await staff('post', `/api/guardian-requests/${r.id}/approve`);
    },
    /** Staff take payment for an entry that is a registration; a request has nothing to pay. */
    staffPay: async (email: string) => {
      for (const e of await owner.lessonEnrollment.findMany({ where: { householdId: { in: (await made(email)).map((f) => f.id) }, status: 'ENROLLED' } })) {
        if (!(await owner.sale.count({ where: { enrollmentId: e.id } }))) await staff('post', `/api/online-registrations/${e.id}/pay`, { paymentMethod: 'DEBIT' });
      }
    },
    /** Staff correct the file an address made, if it has one: a request has none. */
    staffCorrect: async (email: string, who: 'CHILD' | 'GUARDIAN', change: object) => {
      for (const f of await made(email)) for (const m of f.members.filter((x) => x.role === who)) await staff('patch', `/api/households/${f.id}/members/${m.id}`, change);
    },
    /** Staff take an address off every file it is on: a separated parent, or an approval made by mistake. */
    takeOff: async (email: string) => {
      const on = await owner.member.findMany({ where: { tenantId, email } });
      for (const m of on) await staff('patch', `/api/households/${m.householdId}/members/${m.id}`, { email: null });
      return on.length;
    },
    /** Staff add or correct the birth date of the child the family registered. */
    familyBorn: async (dateOfBirth: string) => {
      const m = await owner.member.findUniqueOrThrow({ where: { id: memberId! } });
      await staff('patch', `/api/households/${m.householdId}/members/${m.id}`, { dateOfBirth });
    },
    /** A request is approved: by the family's link if they were sent one that still works, else by staff. */
    approved: async (email: string) => {
      for (const n of await owner.emailOutbox.findMany({ where: { tenantId, toEmail: FAMILY, template: 'signup_guardian_request' } })) {
        const p = n.params as { link: string; requesterEmail: string };
        if (p.requesterEmail !== email) continue;
        const r = await call(request(server).post(`/api/public/guardian-requests/${new URL(p.link).searchParams.get('token')!}`)).send({ approve: true });
        expect([200, 404, 409]).toContain(r.status);
        if (r.status === 200) byLink++;
      }
      for (const r of await requests(email)) await staff('post', `/api/guardian-requests/${r.id}/approve`);
    },
    byLink: () => byLink,
    /** The family answers no to every link it was emailed, if any. */
    familyRefuses: async () => {
      for (const n of await owner.emailOutbox.findMany({ where: { tenantId, toEmail: FAMILY, template: 'signup_guardian_request' } })) {
        const token = new URL(String((n.params as { link: string }).link)).searchParams.get('token')!;
        const r = await call(request(server).post(`/api/public/guardian-requests/${token}`)).send({ approve: false });
        expect([200, 404, 409]).toContain(r.status);
      }
    },
    familyCancels: async () => {
      if ((await owner.lessonEnrollment.findUniqueOrThrow({ where: { id: theirs } })).status !== 'CANCELLED') await cancel(theirs);
    },
    /** Staff put an address's entry ahead of the line, if it is a registration waiting: into a held spot, or first in line. */
    passLine: async (email: string) => {
      for (const e of await owner.lessonEnrollment.findMany({ where: { householdId: { in: (await made(email)).map((f) => f.id) }, status: 'WAITLISTED' } })) {
        const { takes, ahead, seen } = (await staff('get', `/api/registrations/${e.id}/pass-line`)) as { takes: { id: string } | null; ahead: unknown[]; seen: string };
        if (takes) intoHeld++;
        if (takes || ahead.length) await staff('post', `/api/registrations/${e.id}/pass-line`, { reason: 'Moved here from a cancelled class', seen });
      }
    },
    /** How often that used a spot a request held. */
    intoHeld: () => intoHeld,
    /** What an approval that registered the child on the family's own file used to leave: the key of the form as typed. */
    olderRow: async (email: string, child: string) => {
      const key = createHash('sha256').update(JSON.stringify([email, nameKey(`${child} Tremblay`), BORN])).digest('hex');
      expect((await owner.lessonEnrollment.updateMany({ where: { classId: setId, status: 'ENROLLED', householdId: { not: null }, source: 'ONLINE', memberId }, data: { signupKey: key } })).count).toBe(1);
    },
    /** Every registration in the set is cancelled. */
    cancelAll: async () => {
      for (const e of await owner.lessonEnrollment.findMany({ where: { classId: setId, status: { not: 'CANCELLED' } } })) await cancel(e.id);
    },
    familyRegistersAgain: () => staff('post', '/api/registrations', { setId, memberId, paymentMethod: 'DEBIT' }),
    addSpot: async () => {
      const { maxSwimmers } = await owner.lessonClass.findUniqueOrThrow({ where: { id: setId } });
      await staff('patch', `/api/campaigns/${campaign.id}/sets/${setId}`, { capacity: maxSwimmers + 1 }, planner);
    },
    /** One spot less, unless that many are taken. */
    removeSpot: async () => {
      const { maxSwimmers } = await owner.lessonClass.findUniqueOrThrow({ where: { id: setId } });
      const r = await call(request(server).patch(`/api/campaigns/${campaign.id}/sets/${setId}`)).auth(planner.token, { type: 'bearer' }).send({ capacity: Math.max(1, maxSwimmers - 1) });
      expect([200, 409]).toContain(r.status);
    },
    linksExpire: () => owner.guardianRequest.updateMany({ where: { tenantId }, data: { expiresAt: new Date(Date.now() - 1000) } }),
    /** The set's last day becomes `day`, and holds end the day after, as if that much time had passed. */
    lastDay: async (day: string) => {
      await owner.lessonClass.update({ where: { id: setId }, data: { endsOn: new Date(day) } });
      await owner.guardianRequest.updateMany({ where: { classId: setId, OR: [{ status: 'PENDING' }, { decidedById: null }] }, data: { holdUntil: new Date(Date.parse(day) + 86_400_000) } });
    },
    retention: () => withTenant(tenantId, (tx) => applyRetention(tx), { prisma: appDb }),
    /** The spots left at this moment join the stranger's view, without a comparison yet. */
    look: async () => void answers.push({ spotsLeft: ((await call(request(server).get('/api/public/signup'))).body.programs as Array<{ sets: Array<{ spotsLeft: number }> }>).flatMap((x) => x.sets.map((y) => y.spotsLeft)) }),
    /** Everything the stranger can observe, with random values and the city's own name taken out. */
    seen: async () => {
      const page = await call(request(server).get('/api/public/signup'));
      const mail = await owner.emailOutbox.findMany({ where: { tenantId, toEmail: { in: [...STRANGER] } }, orderBy: { createdAt: 'asc' }, select: { toEmail: true, template: true, locale: true, params: true } });
      const out = JSON.stringify({ answers, mail, page: { status: page.status, headers: headersOf(page), body: page.body as unknown } });
      answers = [];
      return JSON.parse(out.replaceAll(s.tenant.name, '<city>').replaceAll(sub, '<city>').replace(/R-[A-Z2-9]{6}/g, 'R-<random>').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')) as { answers: unknown[]; mail: Array<{ toEmail: string; template: string }>; page: { body: { programs: Array<{ sets: Array<{ spotsLeft: number }> }> } } };
    },
    /** What the stranger can't see, for the checks on the decision itself. */
    state: async () => {
      const all = await owner.lessonEnrollment.findMany({ where: { classId: setId, status: { not: 'CANCELLED' } } });
      const born = await owner.member.findMany({ where: { id: { in: all.map((e) => e.memberId!) } }, select: { id: true, dateOfBirth: true } });
      return {
        children: all.map((e) => {
          const date = born.find((m) => m.id === e.memberId)?.dateOfBirth?.toISOString().slice(0, 10) ?? '';
          // While the family's corrected registration stands, both spellings name that one child.
          const both = onFile === 'desk, name corrected since' && enrolled && date === BORN && all.some((x) => x.id === theirs && born.find((m) => m.id === x.memberId)?.dateOfBirth?.toISOString().slice(0, 10) === BORN);
          return `${both ? e.swimmerName.replace('Lia', 'Léa') : e.swimmerName} ${date}`.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
        }),
        taken: all.filter((e) => e.status === 'ENROLLED').length + (await owner.guardianRequest.count({ where: { classId: setId, holdsSpot: true, holdUntil: { gt: new Date() } } })),
        capacity: (await owner.lessonClass.findUniqueOrThrow({ where: { id: setId } })).maxSwimmers,
        familyAsked: await owner.emailOutbox.count({ where: { tenantId, toEmail: FAMILY, template: 'signup_guardian_request' } }),
        // The second parent, once approved, is on the family's file too.
        othersAsked: await owner.emailOutbox.count({ where: { tenantId, toEmail: { notIn: [FAMILY, PARENT] }, template: 'signup_guardian_request' } }),
      };
    },
  };
}

type Step = [what: string, run: (w: World) => Promise<unknown>];
const [a, b] = STRANGER;
const tries = (email: string, name = 'Léa', born?: string): Step => [`${email} signs up ${name}${born ? ' (other birth date)' : ''}`, (w) => w.signUp(email, name, born)];
const someoneElse = (name: string): Step => [`another family signs up ${name}`, (w) => w.signUp(`${name.toLowerCase()}@example.org`, name)];
const parentTries: Step = ['the second parent signs up Léa', (w) => w.signUp(PARENT, 'Léa')];
const removes = (email: string): Step => [`staff remove ${email}’s entry`, (w) => w.staffRemove(email)];
const takesOffParent: Step = ['staff take the second parent off the file', (w) => w.takeOff(PARENT)];
const passes = (name: string): Step => [`staff put ${name} ahead of the line`, (w) => w.passLine(`${name.toLowerCase()}@example.org`)];
const approvesParent: Step = ['staff approve the second parent', (w) => w.staffApprove(PARENT)];
const refuses: Step = ['the family says no', (w) => w.familyRefuses()];
const cancels: Step = ['the family cancels', (w) => w.familyCancels()];
const registersAgain: Step = ['the family registers again', (w) => w.familyRegistersAgain()];
const addsSpot: Step = ['staff add a spot', (w) => w.addSpot()];
const loses: Step = ['staff remove a spot', (w) => w.removeSpot()];
const pays = (email: string): Step => [`staff take payment for ${email}’s entry`, (w) => w.staffPay(email)];
const corrects = (email: string, who: 'CHILD' | 'GUARDIAN', change: object): Step => [`staff correct ${email}’s file, if any: ${Object.keys(change).join(', ')}`, (w) => w.staffCorrect(email, who, change)];
const familyBorn = (born: string): Step => [`the family’s child gets ${born === BORN ? 'the same' : 'another'} birth date on file`, (w) => w.familyBorn(born)];
const approved: Step = ['the second parent’s request is approved, by the family if it can', (w) => w.approved(PARENT)];
const linksExpire: Step = ['the links expire', (w) => w.linksExpire()];
const lastDayToday: Step = ['it is the last day', (w) => w.lastDay(inDays(0))];
const over: Step = ['the set is over', (w) => w.lastDay(inDays(-1))];
const longOver: Step = ['a month later, old requests are deleted', async (w) => { await w.lastDay(inDays(-40)); await w.retention(); }];

/** Runs each step in both cities and compares what the stranger sees after it. */
async function same(onFile: OnFile, capacity: number, steps: Step[]) {
  const [known, unknown] = [await world(true, onFile, capacity), await world(false, onFile, capacity)];
  expect(await known.seen()).toEqual(await unknown.seen());
  const before = new Map<World, number>();
  let done = `family on file: ${onFile}, ${capacity} spots`;
  for (const [what, run] of steps) {
    done += ` > ${what}`;
    await run(known);
    await run(unknown);
    expect(await known.seen(), done).toEqual(await unknown.seen());
    // And, in both: one registration per child, no spot given twice, and nobody but a family
    // registered at the desk is ever emailed someone's request.
    for (const w of [known, unknown]) {
      const { children, taken, capacity: max, familyAsked, othersAsked } = await w.state();
      // Only staff correcting a file can show that two registrations were one child's all along.
      const twice = children.length - new Set(children).size;
      if (!/birth date on file$|^staff correct /.test(what)) expect(twice, done).toBeLessThanOrEqual(before.get(w) ?? 0);
      before.set(w, twice);
      expect(taken, done).toBeLessThanOrEqual(max);
      expect(othersAsked, done).toBe(0);
      if (onFile === 'online' || (onFile === 'desk, no birth date' && !done.includes('birth date on file'))) expect(familyAsked, done).toBe(0);
    }
  }
  return { known, unknown };
}

const SCENARIOS: Array<[name: string, capacity: number, steps: Step[]]> = [
  ['one address, repeats', 6, [tries(a), tries(a), tries(a, 'lea'), tries(a, 'LÉA')]],
  ['two addresses, repeats', 6, [tries(a), tries(b), tries(a), tries(b), tries(b, 'lea')]],
  ['other spellings and birth dates', 9, [tries(a), tries(a, 'Lia'), tries(b, 'Lia'), tries(b), tries(a, 'Léa', OTHER_BIRTH_DATE), tries(b, 'Léa', OTHER_BIRTH_DATE), tries(a, 'Lia'), tries(a, 'Léa', OTHER_BIRTH_DATE)]],
  ['a full set with a waitlist', 1, [tries(a), someoneElse('Later'), tries(b), tries(a), cancels, tries(b), addsSpot, addsSpot, addsSpot, tries(a)]],
  ['the last spot', 2, [tries(a), tries(b), tries(a), removes(a), tries(a), removes(b), tries(b)]],
  ['staff remove the stranger, who tries again', 6, [tries(a), removes(a), tries(a), tries(a), removes(a), tries(b), tries(a)]],
  ['staff remove one of two addresses, then both', 6, [tries(a), tries(b), removes(a), tries(b), tries(a), tries(a), removes(b), tries(b), removes(a), removes(b), tries(b), tries(a)]],
  ['the family says no', 3, [tries(a), refuses, tries(a), tries(b), refuses, tries(b), someoneElse('Later'), removes(a), tries(a)]],
  ['the family cancels', 6, [tries(a), cancels, tries(a), tries(b), tries(b), removes(a), tries(a), tries(a)]],
  ['the family cancels before the stranger tries', 6, [cancels, tries(a), tries(a), tries(b), tries(b)]],
  ['the family cancels and registers again', 4, [tries(a), cancels, tries(a), registersAgain, tries(a), tries(b), removes(a), tries(a)]],
  ['someone else’s request is approved', 4, [tries(a), parentTries, someoneElse('Later'), tries(b), approvesParent, tries(a), tries(b), removes(a), tries(a), removes(b), tries(b)]],
  ['the family cancels, and the child gets the spot the second parent’s request held', 3, [parentTries, cancels, approvesParent, tries(a), tries(b), tries(a), removes(a), tries(a)]],
  ['the same, with the stranger’s own entry there first and removed as usual', 3, [tries(a), parentTries, someoneElse('Later'), cancels, removes(a), approvesParent, tries(a), tries(b), tries(a), removes(b), tries(b)]],
  ['the family says yes to someone else’s request', 4, [tries(a), parentTries, someoneElse('Later'), tries(b), approved, tries(a), tries(b), removes(a), tries(a), removes(b), tries(b)]],
  ['the family’s child gets another birth date after a request', 4, [tries(a), familyBorn(THIRD_BIRTH_DATE), tries(a), tries(b), tries(b), removes(a), tries(a), someoneElse('Later'), removes(b), tries(b), addsSpot, tries(a)]],
  ['the family’s child gets the birth date that was typed', 4, [tries(a), familyBorn(BORN), tries(a), tries(b), tries(b), removes(a), tries(a)]],
  ['the birth date shows another child, who gets the spot the request held', 4, [parentTries, familyBorn(THIRD_BIRTH_DATE), approvesParent, tries(a), tries(b), tries(a), removes(a), tries(a)]],
  ['the same, with the stranger’s own entry there first and removed as usual', 4, [tries(a), parentTries, familyBorn(THIRD_BIRTH_DATE), removes(a), approvesParent, tries(a), tries(b), tries(a), removes(b), tries(b)]],
  ['an approved parent sends the form again after the child’s birth date is corrected', 5, [tries(a), parentTries, approvesParent, familyBorn(THIRD_BIRTH_DATE), parentTries, parentTries, tries(b), tries(a), tries(b), removes(b), tries(b)]],
  ['an approved parent is taken off the file, and sends the form again', 6, [tries(a), parentTries, approvesParent, takesOffParent, parentTries, parentTries, tries(b), removes(a), tries(a)]],
  ['the same, after the child’s birth date is corrected', 6, [tries(a), parentTries, approvesParent, familyBorn(THIRD_BIRTH_DATE), takesOffParent, parentTries, parentTries, tries(b), tries(a), removes(b), tries(b)]],
  ['the desk passes the line, into the spot the stranger’s request holds', 2, [tries(a), someoneElse('Later'), someoneElse('Last'), tries(b), passes('Last'), tries(a), tries(b), addsSpot, addsSpot, tries(a), addsSpot, addsSpot, addsSpot, tries(b)]],
  ['the same, then entries are removed and the family cancels', 3, [tries(a), tries(b), someoneElse('Later'), someoneElse('Last'), passes('Last'), passes('Later'), removes(b), tries(b), cancels, removes(a), tries(a), addsSpot, addsSpot, removes(b), tries(b)]],
  ['the family says no, and the desk uses the spot', 2, [tries(a), refuses, someoneElse('Later'), passes('Later'), tries(a), removes(a), tries(a), addsSpot, addsSpot]],
  ['staff correct small things on the stranger’s file', 6, [tries(a), corrects(a, 'GUARDIAN', { phone: '250-555-0111', lastName: 'Roi' }), corrects(a, 'CHILD', { firstName: 'Lea', safetyNote: 'None' }), tries(a), tries(b), tries(b), removes(a), tries(a)]],
  ['staff correct the child on the stranger’s file', 6, [tries(a), corrects(a, 'CHILD', { firstName: 'Mia', dateOfBirth: THIRD_BIRTH_DATE }), tries(a), tries(b), tries(b), tries(a, 'lea'), removes(a), tries(a), removes(b), tries(b)]],
  ['staff correct the address on the stranger’s file', 6, [tries(a), corrects(a, 'GUARDIAN', { email: 'corrected@example.net' }), tries(a), tries(b), removes(a), tries(a), tries(b)]],
  ['staff take payment for the stranger’s entry', 3, [tries(a), pays(a), tries(a), tries(b), pays(b), someoneElse('Later'), removes(a), tries(a), tries(b)]],
  ['the set is made smaller', 4, [tries(a), loses, tries(b), loses, loses, tries(a), someoneElse('Later'), removes(a), loses, tries(a), removes(b), loses, addsSpot, tries(b)]],
  ['the links expire, the set ends, old requests are deleted', 6, [tries(a), linksExpire, tries(a), tries(b), lastDayToday, tries(a), tries(b), over, tries(a), longOver, tries(a)]],
];

/** Every field of the form: how to put a value there. Text fields also get it inside an ordinary value. */
const FIELDS: Record<string, { usual?: string; put: (form: Form, v: unknown) => void }> = Object.fromEntries(
  ([['website', ''], ['startedAt'], ['setId'], ['address', '1 Lake Rd'], ['locale'], ['guardian.firstName', 'Sam'], ['guardian.lastName', 'Roy'], ['guardian.email', a], ['guardian.phone', '250-555-0100'], ['emergency.name', 'Luc Roy'], ['emergency.phone', '250-555-0123'], ['participant.firstName', 'Léa'], ['participant.lastName', 'Tremblay'], ['participant.dateOfBirth', BORN], ['participant.safetyNote', 'Asthma'], ['participant.self'], ['consents.terms'], ['consents.photo'], ['consents.guardian']] as Array<[string, string?]>).map(([path, usual]) => {
    const [x, y] = path.split('.') as [string, string?];
    return [path, { usual, put: (form: Form, v: unknown) => void (y ? ((form[x] as Form)[y] = v) : (form[x] = v)) }];
  }),
);
/** Half surrogate pairs, NUL and other control characters, invisible and combining ones, other scripts, markup, and too much or nothing. */
const ODD_TEXT = ['\ud800', '\udfff', '\udc00\ud800', '\u0000', '\u0001\u001f\u007f', '\u0085\u009f', '\t\r\n', '\u2028\u2029', '\u200b\u200d\ufeff', '\u202e', '\ufffe\uffff\ufffd', 'e\u0301', '\u0301', 'ﬁ İ ı ß', '😀👩‍👧', '日本語 עברית', "'; DROP TABLE x; --", '\\u0000 \\ud800 \\', '{"a":1}', '<b>&amp;</b>', '%s %00 ${x}', '', '   ', 'x'.repeat(59), 'x'.repeat(5000), '\ud800'.repeat(300)];
const ODD_VALUES: unknown[] = [null, 0, -1, 1e308, true, [], ['x'], {}, { toString: 'x' }];
const ODD_DATES = ['2020-02-31', '2021-02-29', '2020-13-01', '2020-00-10', '0000-01-01', '0001-01-01', '1899-12-31', '9999-12-31', '2020-1-1', `${BORN}T00:00:00Z`, ` ${BORN}`, `+${BORN}`, 'infinity', inDays(1), inDays(400)];
const oddText = (rnd: () => number) => Array.from({ length: 1 + Math.floor(rnd() * 12) }, () => { const n = rnd(); return n < 0.4 ? String.fromCharCode(Math.floor(rnd() * 0x10000)) : n < 0.6 ? String.fromCharCode(0xd800 + Math.floor(rnd() * 0x800)) : n < 0.8 ? String.fromCharCode(Math.floor(rnd() * 0xa0)) : ODD_TEXT[Math.floor(rnd() * 20)]!; }).join('');
const triesOdd = (email: string, field: string, v: unknown): Step => [`${email} signs up Léa with ${field} = ${JSON.stringify(v)?.slice(0, 80)}`, (w) => w.signUp(email, 'Léa', BORN, (form) => FIELDS[field]!.put(form, v))];

describe('a stranger sees the same whether or not the child is enrolled, after every step', () => {
  describe.each(ON_FILE)('the family is on file: %s', (onFile) => {
    it.each(SCENARIOS)('%s', async (_name, capacity, steps) => {
      await same(onFile, capacity, steps);
    }, 60_000);
  });

  // Each value from an address with no entry, the case where the two write different things; then
  // sent again where that matters. Compared once per value: both answers, the emails, and the spots left before and after.
  describe.each(['desk', 'online'] as const)('unusual input, the family is on file: %s', (onFile) => {
    it.each(Object.keys(FIELDS))('in %s', async (field) => {
      const { usual } = FIELDS[field]!;
      // The fields a sign-up sent again is recognized by.
      const recognized = field.startsWith('participant.') || field === 'guardian.email';
      // What the storage might refuse, whoever is on file; the rest once, for the family that is emailed.
      const storage = ODD_TEXT.slice(0, 5);
      const inside = (x: string) => (usual === undefined ? [] : [`${usual.slice(0, 2)}${x}${usual.slice(2)}`]);
      const values = onFile === 'online' ? [...storage, ...storage.flatMap(inside)] : [...ODD_VALUES, ...(field === 'participant.dateOfBirth' ? ODD_DATES : []), ...ODD_TEXT, ...ODD_TEXT.slice(0, 8).flatMap(inside)];
      await same(onFile, 6, values.map((v): Step => {
        const [what, sends] = triesOdd(a, field, v);
        return [what, async (w) => {
          if ((await sends(w)) !== 201) return; // refused: nothing to send again or remove
          await w.look();
          if (recognized) await sends(w);
          await w.staffRemove(a);
        }];
      }));
    }, 180_000);
  });

  // A fixed list of random orders, the same on every run. NEUTRAL_WALKS=300 looks further.
  it.each(Array.from({ length: Number(process.env.NEUTRAL_WALKS ?? 8) }, (_, i) => i + 1))('in a random order (%i)', async (seed) => {
    let x = seed;
    const rnd = () => {
      x = (x + 0x6d2b79f5) | 0;
      let t = Math.imul(x ^ (x >>> 15), 1 | x);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const pick = <T,>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]!;
    let others = 0;
    const steps = Array.from({ length: 12 }, (): Step => {
      const n = rnd();
      if (n < 0.08) return triesOdd(pick(STRANGER), pick(Object.keys(FIELDS)), oddText(rnd));
      if (n < 0.45) return tries(pick(STRANGER), pick(['Léa', 'Léa', 'Léa', 'lea', 'Lia']), pick([undefined, undefined, undefined, OTHER_BIRTH_DATE]));
      if (n < 0.6) return removes(pick(STRANGER));
      if (n < 0.7) return someoneElse(`Later${++others}`);
      if (n < 0.78) return refuses;
      if (n < 0.82) return cancels;
      if (n < 0.85) return pays(pick(STRANGER));
      if (n < 0.88) return familyBorn(pick([BORN, THIRD_BIRTH_DATE]));
      if (n < 0.91) return corrects(pick(STRANGER), 'CHILD', pick([{ firstName: 'Mia' }, { dateOfBirth: THIRD_BIRTH_DATE }, { safetyNote: 'None' }]));
      if (n < 0.94) return loses;
      return n < 0.98 ? addsSpot : linksExpire;
    });
    await same(pick(ON_FILE), pick([1, 2, 3, 6]), steps);
  }, 60_000);

  it('the comparison isn’t empty: only the real family was asked, and a difference shows', async () => {
    const { known, unknown } = await same('desk', 6, [tries(a), tries(b)]);
    expect([(await known.state()).familyAsked, (await unknown.state()).familyAsked]).toEqual([2, 0]);
    await known.signUp(a, 'Léa');
    expect(await known.seen()).toMatchObject({ answers: [{ status: 201, body: { reference: 'R-<random>', status: 'ENROLLED', priceCents: 9500 } }], mail: [{ toEmail: a, template: 'signup_confirmation' }, { toEmail: b, template: 'signup_confirmation' }, { toEmail: a, template: 'signup_already_registered' }] });
    await known.signUp('later@example.org', 'Later');
    expect(await known.seen()).not.toEqual(await unknown.seen());
  });

  it('the desk uses a request’s spot where the child is enrolled, and there is none to use where not: the stranger sees no difference', async () => {
    const [known, unknown] = [await world(true, 'desk', 2), await world(false, 'desk', 2)];
    for (const [, run] of [tries(a), someoneElse('Later'), passes('Later')]) for (const w of [known, unknown]) await run(w);
    expect([known.intoHeld(), unknown.intoHeld()]).toEqual([1, 0]);
    expect(await known.seen()).toEqual(await unknown.seen());
  });

  // The same steps in two cities where the child was enrolled and the person approved, then taken off
  // the file. In one, the child is not registered any more: the form sent again must not tell which.
  it.each([
    ['as approved', []],
    ['after the birth date is corrected', [familyBorn(THIRD_BIRTH_DATE)]],
    ['after the family had cancelled, and approving registered the child', [cancels]],
    ['the same, approved before such a registration stopped keeping what was typed', [cancels, ['an older row', (w) => w.olderRow(a, 'Léa')]]],
  ] as Array<[string, Step[]]>)('someone approved, then taken off the file, can’t find out whether the child is still registered: %s', async (_name, between) => {
    const [still, gone] = [await world(true, 'desk', 6), await world(true, 'desk', 6)];
    const approvesA: Step = ['staff approve the stranger', (w) => w.staffApprove(a)];
    for (const w of [still, gone]) {
      for (const [, run] of between[0]?.[0] === cancels[0] ? [tries(a), cancels, approvesA, ...between.slice(1)] : [tries(a), approvesA, ...between]) await run(w);
      expect(await w.takeOff(a)).toBe(1);
    }
    await gone.cancelAll();
    const spots = (v: Awaited<ReturnType<World['seen']>>) => v.page.body.programs[0]!.sets[0]!.spotsLeft;
    const before = [await still.seen(), await gone.seen()].map(spots);
    for (const w of [still, gone]) await w.signUp(a, 'Léa');
    const [x, y] = [await still.seen(), await gone.seen()];
    expect([x.answers, x.mail]).toEqual([y.answers, y.mail]);
    expect([spots(x) - before[0]!, spots(y) - before[1]!]).toEqual([-1, -1]);
    // And no second registration: a request, for staff to decide.
    expect((await still.state()).children).toHaveLength(1);
  }, 60_000);

  it('known difference: approving another person while the stranger’s own entry is still there frees a spot or not', async () => {
    // Where the child was unknown, the stranger's entry is the child's registration, so approving the
    // parent frees the spot their request held. Where the family had cancelled, the child takes it
    // (the owner's decision). Everything else is still the same. SECURITY.md states this.
    const [known, unknown] = [await world(true, 'desk', 6), await world(false, 'desk', 6)];
    for (const [, run] of [tries(a), parentTries, cancels, approvesParent]) for (const w of [known, unknown]) await run(w);
    const [x, y] = [await known.seen(), await unknown.seen()];
    const spots = (v: typeof x) => v.page.body.programs[0]!.sets.map((s) => s.spotsLeft);
    expect([spots(x), spots(y)]).toEqual([[4, 4], [5, 4]]);
    expect([x.answers, x.mail]).toEqual([y.answers, y.mail]);
  });

  it('known difference: approving another person’s request, with no entry of the stranger’s, frees its spot only if the child had one', async () => {
    // Where the child was unknown, the second parent's sign-up is the registration: there is nothing
    // to approve. SECURITY.md states this.
    const [known, unknown] = [await world(true, 'desk', 6), await world(false, 'desk', 6)];
    for (const [, run] of [parentTries, approved]) for (const w of [known, unknown]) await run(w);
    expect([known.byLink(), unknown.byLink()]).toEqual([1, 0]);
    const spots = async (w: World) => (await w.seen()).page.body.programs[0]!.sets.map((s) => s.spotsLeft);
    expect([await spots(known), await spots(unknown)]).toEqual([[5, 4], [4, 4]]);
  });

  it('known difference: signing up with what staff wrote on the stranger’s own file, which only a registration has', async () => {
    // Sent again as typed the first time, it reads the same (above). Staff correcting a file the
    // stranger made, then the stranger typing the correction: a repeat there, a new child elsewhere.
    const [known, unknown] = [await world(true, 'desk', 6), await world(false, 'desk', 6)];
    for (const [, run] of [tries(a), corrects(a, 'CHILD', { firstName: 'Mia' }), tries(a, 'Mia')]) for (const w of [known, unknown]) await run(w);
    const last = async (w: World) => (await w.seen()).mail.map((m) => m.template);
    expect([await last(known), await last(unknown)]).toEqual([['signup_confirmation', 'signup_confirmation'], ['signup_confirmation', 'signup_already_registered']]);
  });

  it('known difference: signing up with another birth date after staff remove the one on the stranger’s own file', async () => {
    // A registration with no birth date on file counts as the same child, so any date is a repeat there.
    const [known, unknown] = [await world(true, 'desk', 6), await world(false, 'desk', 6)];
    for (const [, run] of [tries(a), corrects(a, 'CHILD', { dateOfBirth: null }), tries(a, 'Léa', OTHER_BIRTH_DATE)]) for (const w of [known, unknown]) await run(w);
    const last = async (w: World) => (await w.seen()).mail.map((m) => m.template);
    expect([await last(known), await last(unknown)]).toEqual([['signup_confirmation', 'signup_confirmation'], ['signup_confirmation', 'signup_already_registered']]);
  });
});
