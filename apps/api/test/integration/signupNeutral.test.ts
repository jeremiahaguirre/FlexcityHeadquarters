/**
 * Whether a child is enrolled is never told to a stranger (SEC-27), checked as a whole: the same
 * steps run in two cities that differ in one thing, whether the family there registered the child
 * the stranger names (Léa) or another one (Zoé). After every step, everything the stranger can see
 * must be the same in both: each answer (status, header names and body), every email to every
 * address they control, and the public page, spots left included. Only random references and ids
 * may differ.
 *
 * What staff might say by phone or at the desk, how long an answer takes, and the one order of
 * staff decisions below ("known difference") aren't covered: SECURITY.md, the signup.ts row, "Remaining".
 */
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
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
const FAMILY = 'family@example.ca';
const PARENT = 'parent2@example.org';

/** How the family got on file. Only a family registered at the desk is asked by email. */
const ON_FILE = ['desk', 'online', 'desk, name corrected since', 'desk, no birth date'] as const;
type OnFile = (typeof ON_FILE)[number];
type World = Awaited<ReturnType<typeof world>>;
type Asked = { id: string; email: string };
let cities = 0;
let visits = 0;

async function world(enrolled: boolean, onFile: OnFile, capacity: number) {
  const sub = `neutral${++cities}`;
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

  const signUp = (email: string, child: string, born = BORN) =>
    call(request(server).post('/api/public/registrations')).send({
      setId,
      startedAt: Date.now() - 60_000,
      guardian: { firstName: 'Sam', lastName: 'Roy', email, phone: '250-555-0100' },
      emergency: { name: 'Luc Roy', phone: '250-555-0123' },
      participant: { firstName: child, lastName: 'Tremblay', dateOfBirth: born },
      consents: { terms: true, privacy: true, photo: false, adult: true, guardian: true },
    });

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

  return {
    setId,
    /** A sign-up; its answer joins the stranger's view when the address is theirs. */
    signUp: async (email: string, name: string, born?: string) => {
      const r = await signUp(email, name, born);
      if ((STRANGER as readonly string[]).includes(email)) answers.push({ status: r.status, headers: Object.keys(r.headers as object).sort(), body: r.body as unknown });
    },
    /** What staff normally do with an entry they don't want: reject the request, or cancel the registration. */
    staffRemove: async (email: string) => {
      for (const r of await requests(email)) await staff('post', `/api/guardian-requests/${r.id}/reject`);
      const files = await owner.household.findMany({ where: { tenantId, source: 'ONLINE' }, include: { members: { where: { email: { not: null } }, orderBy: { createdAt: 'asc' }, take: 1 } } });
      // Whoever made the file: a second parent added to it later didn't make its registrations.
      const own = files.filter((f) => f.members[0]?.email === email).map((f) => f.id);
      for (const e of await owner.lessonEnrollment.findMany({ where: { householdId: { in: own }, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' } })) await cancel(e.id);
    },
    staffApprove: async (email: string) => {
      for (const r of await requests(email)) await staff('post', `/api/guardian-requests/${r.id}/approve`);
    },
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
    familyRegistersAgain: () => staff('post', '/api/registrations', { setId, memberId, paymentMethod: 'DEBIT' }),
    addSpot: async () => {
      const { maxSwimmers } = await owner.lessonClass.findUniqueOrThrow({ where: { id: setId } });
      await staff('patch', `/api/campaigns/${campaign.id}/sets/${setId}`, { capacity: maxSwimmers + 1 }, planner);
    },
    linksExpire: () => owner.guardianRequest.updateMany({ where: { tenantId }, data: { expiresAt: new Date(Date.now() - 1000) } }),
    /** The set's last day becomes `day`, and holds end the day after, as if that much time had passed. */
    lastDay: async (day: string) => {
      await owner.lessonClass.update({ where: { id: setId }, data: { endsOn: new Date(day) } });
      await owner.guardianRequest.updateMany({ where: { classId: setId, OR: [{ status: 'PENDING' }, { decidedById: null }] }, data: { holdUntil: new Date(Date.parse(day) + 86_400_000) } });
    },
    retention: () => withTenant(tenantId, (tx) => applyRetention(tx), { prisma: appDb }),
    /** Everything the stranger can observe, with random values and the city's own name taken out. */
    seen: async () => {
      const page = await call(request(server).get('/api/public/signup'));
      const mail = await owner.emailOutbox.findMany({ where: { tenantId, toEmail: { in: [...STRANGER] } }, orderBy: { createdAt: 'asc' }, select: { toEmail: true, template: true, locale: true, params: true } });
      const out = JSON.stringify({ answers, mail, page: { status: page.status, body: page.body as unknown } });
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
          const both = onFile === 'desk, name corrected since' && enrolled && date === BORN && all.some((x) => x.id === theirs);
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
const approvesParent: Step = ['staff approve the second parent', (w) => w.staffApprove(PARENT)];
const refuses: Step = ['the family says no', (w) => w.familyRefuses()];
const cancels: Step = ['the family cancels', (w) => w.familyCancels()];
const registersAgain: Step = ['the family registers again', (w) => w.familyRegistersAgain()];
const addsSpot: Step = ['staff add a spot', (w) => w.addSpot()];
const linksExpire: Step = ['the links expire', (w) => w.linksExpire()];
const lastDayToday: Step = ['it is the last day', (w) => w.lastDay(inDays(0))];
const over: Step = ['the set is over', (w) => w.lastDay(inDays(-1))];
const longOver: Step = ['a month later, old requests are deleted', async (w) => { await w.lastDay(inDays(-40)); await w.retention(); }];

/** Runs each step in both cities and compares what the stranger sees after it. */
async function same(onFile: OnFile, capacity: number, steps: Step[]) {
  const [known, unknown] = [await world(true, onFile, capacity), await world(false, onFile, capacity)];
  expect(await known.seen()).toEqual(await unknown.seen());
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
      expect(new Set(children).size, done).toBe(children.length);
      expect(taken, done).toBeLessThanOrEqual(max);
      expect(othersAsked, done).toBe(0);
      if (onFile === 'online' || onFile === 'desk, no birth date') expect(familyAsked, done).toBe(0);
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
  ['the links expire, the set ends, old requests are deleted', 6, [tries(a), linksExpire, tries(a), tries(b), lastDayToday, tries(a), tries(b), over, tries(a), longOver, tries(a)]],
];

describe('a stranger sees the same whether or not the child is enrolled, after every step', () => {
  describe.each(ON_FILE)('the family is on file: %s', (onFile) => {
    it.each(SCENARIOS)('%s', async (_name, capacity, steps) => {
      await same(onFile, capacity, steps);
    }, 60_000);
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
      if (n < 0.45) return tries(pick(STRANGER), pick(['Léa', 'Léa', 'Léa', 'lea', 'Lia']), pick([undefined, undefined, undefined, OTHER_BIRTH_DATE]));
      if (n < 0.6) return removes(pick(STRANGER));
      if (n < 0.7) return someoneElse(`Later${++others}`);
      if (n < 0.78) return refuses;
      if (n < 0.84) return cancels;
      return n < 0.92 ? addsSpot : linksExpire;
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
});
