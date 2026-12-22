/**
 * In-browser stand-in for the API, used only by the static demo build.
 * GET requests replay responses recorded from a real local stack
 * (demoFixtures.ts); changes are accepted but not kept. The shift board is
 * simulated so claiming, overtime approval and refusal reasons can be tried; a few everyday
 * actions (a sent message, an answered survey, saved preferences or bids) last for the visit
 * (demoSession.ts).
 * Real eligibility and overtime decisions are made server-side by the API.
 */
import { ApiError } from './apiError';
import { demoConsoleNotes, demoWhatsNew } from './demoUpdates';
import { DEMO_ACCOUNTS, DEMO_PASSWORD, type DemoAccount } from './demo';
import { type DemoRole, type Fixtures, loadFixtures } from './demoFixtures';
import { demoLocale, frenchSample } from './demoFrench';
import * as plan from './demoPlanner';
import { loadSession, saveSession, sessionRead, sessionWrite } from './demoSession';
import type { Board } from './planner';
import type { FillWeek } from './fill';
import type { TemplatesView } from './shiftTemplates';
import { liveTimes } from './demoLive';

const FACILITY = { name: 'Lakeview Aquatic Centre', timezone: 'America/Vancouver' };
const OFFSET = '-07:00';
const STORE_KEY = 'flexcity-demo-v2';
const PLATFORM_KEY = 'flexcity-demo-platform';

interface DemoShift {
  offerId: string;
  day: number; // days from today
  start: string; // HH:MM facility-local
  end: string;
  position: { name: string; nameFr: string };
  /** A refusal this demo shift always returns, to show how reasons are explained. */
  alwaysBlocked?: string;
}

const LIFEGUARD = { name: 'Lifeguard', nameFr: 'Sauveteur' };
const INSTRUCTOR = { name: 'Swim Instructor', nameFr: 'Moniteur de natation' };

const SHIFTS: DemoShift[] = [
  { offerId: 'o1', day: 2, start: '15:00', end: '19:00', position: LIFEGUARD },
  { offerId: 'o2', day: 2, start: '16:00', end: '20:00', position: INSTRUCTOR },
  { offerId: 'o3', day: 3, start: '06:00', end: '17:00', position: LIFEGUARD },
  { offerId: 'o4', day: 5, start: '09:00', end: '13:00', position: INSTRUCTOR, alwaysBlocked: 'CERTIFICATION_EXPIRES' },
  { offerId: 'o5', day: 6, start: '12:00', end: '16:00', position: LIFEGUARD },
];

interface State {
  signedIn: boolean;
  account?: string;
  read?: boolean;
  claimed: string[]; // offer ids assigned to the demo user
  pending: string[]; // offer ids awaiting supervisor approval
}

function load(): State {
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (raw) return JSON.parse(raw) as State;
  } catch {
    /* storage unavailable — fall through */
  }
  return { signedIn: false, claimed: [], pending: [] };
}

function save(s: State) {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify(s));
  } catch {
    /* demo still works for this page view */
  }
}

function localDay(offsetDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const hours = (s: DemoShift) => (minutes(s.end) - minutes(s.start)) / 60;
const overlaps = (a: DemoShift, b: DemoShift) => a.day === b.day && minutes(a.start) < minutes(b.end) && minutes(a.end) > minutes(b.start);

function toOffer(s: DemoShift, state: State) {
  const date = localDay(s.day);
  const localStartsAt = `${date}T${s.start}:00.000${OFFSET}`;
  const localEndsAt = `${date}T${s.end}:00.000${OFFSET}`;
  return {
    id: s.offerId,
    status: state.pending.includes(s.offerId) ? 'PENDING_APPROVAL' : 'OPEN',
    shift: {
      id: `s-${s.offerId}`,
      version: 0,
      startsAt: new Date(localStartsAt).toISOString(),
      endsAt: new Date(localEndsAt).toISOString(),
      localStartsAt,
      localEndsAt,
      facility: FACILITY,
      position: s.position,
    },
  };
}

/** The sample child on a waitlist, and when this page view gave them the spot a request held. */
const WAITING = { id: 'demo-waiting-child', household: '91adb7f9-e94b-4ba6-83d8-ed9833fe1c7c' };
let spotTaken: string | null = null;
/** What happened to the sample changes waiting for a second person, until the page is reloaded. */
const secondApprovals = new Map<string, { status: 'APPROVED' | 'DECLINED' | 'CANCELLED'; at: string; note: string | null }>();
/** Changes the visitor asked for: they wait, as nobody else is here to approve. */
const secondAsked: Array<{ id: string; kind: string; about: string | null; at: string; detail?: Array<{ key: string; from: number; to: number }> }> = [];
const secondWaiting = (kind: string) => secondAsked.find((x) => x.kind === kind && !secondApprovals.has(x.id));
const askSecond = (kind: string, about: string | null = null, detail?: (typeof secondAsked)[number]['detail']) => {
  if (secondWaiting(kind)) throw new ApiError(409, 'APPROVAL_PENDING', 'This change is already waiting for a second person.');
  const asked = { id: `demo-asked-${secondAsked.length + 1}`, kind, about, at: new Date().toISOString(), detail };
  secondAsked.push(asked);
  return { id: asked.id, status: 'PENDING' };
};

const delay = () => new Promise((r) => setTimeout(r, 200));
const roleOf = (email: string) => email.split('@')[0] as DemoRole;

const cache = new Map<string, Promise<Fixtures>>();
const fixtures = (role: DemoRole | 'public' | 'platform') => {
  if (!cache.has(role)) cache.set(role, loadFixtures(role));
  return cache.get(role)!;
};

const SAMPLE_CSV = [
  'employee_number,pay_code,hours,rate,amount,cost_centre,period_start,period_end',
  'E101,REG,62.50,24.75,1546.88,CC-405-AQUATICS,{{start}},{{end}}',
  'E103,REG,48.00,22.50,1080.00,CC-405-AQUATICS,{{start}},{{end}}',
  'E103,OT_1.5,3.00,33.75,101.25,CC-405-AQUATICS,{{start}},{{end}}',
  'E103,VAC_PAY_4,0.00,0.00,47.25,CC-405-AQUATICS,{{start}},{{end}}',
].join('\r\n');

/** Answers a request the way the API would, with the sample city's own words in French when the demo is in French. */
export async function demoApi<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const body = await answer<T>(path, init);
  return demoLocale() === 'fr-CA' ? frenchSample(body) : body;
}

async function answer<T>(path: string, init: { method?: string; body?: unknown }): Promise<T> {
  await delay();
  const state = load();
  const method = init.method ?? 'GET';

  if (path === '/api/public/jobs' || path === '/api/public/signup') return (await fixtures('public')).get(path) as T;
  // Public sign-up: open times from the recorded sample whatever date is picked; sign-ups aren't sent anywhere.
  const slots = /^\/api\/public\/services\/([^/]+)\/slots/.exec(path);
  if (slots) return (((await fixtures('public')).get('slots') as Record<string, unknown[]> | undefined)?.[slots[1]!] ?? []) as T;
  if (path === '/api/public/registrations' && method === 'POST') return { reference: 'R-DEMO42', status: 'ENROLLED', priceCents: 9500 } as T;
  if (path === '/api/public/bookings' && method === 'POST') return { reference: 'B-DEMO42' } as T;
  // A request to add a guardian (SEC-27), as the family on file sees it from their emailed link.
  if (path.startsWith('/api/public/guardian-requests/')) {
    if (method === 'POST') return { ok: true } as T;
    return { requester: 'Alex Martin', email: 'alex.martin@example.ca', phone: '250-555-0142', participant: 'Léa Tremblay', set: 'Preschool 2', expiresAt: new Date(Date.now() + 13 * 86_400_000).toISOString() } as T;
  }

  if (path === '/api/auth/login' && method === 'POST') {
    const { email, password } = (init.body ?? {}) as { email?: string; password?: string };
    const account = String(email).toLowerCase() as DemoAccount;
    if (!DEMO_ACCOUNTS.includes(account) || password !== DEMO_PASSWORD) {
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    const me = (await fixtures(roleOf(account))).get('/api/me') as { id: string; firstName: string; roles: string[] };
    save({ signedIn: true, account, claimed: [], pending: [] });
    plan.savePlan(null);
    saveSession(null);
    return { accessToken: 'demo', user: { id: me.id, firstName: me.firstName, roles: me.roles, locale: 'en-CA' } } as T;
  }
  if (path === '/api/auth/logout') {
    save({ signedIn: false, claimed: [], pending: [] });
    plan.savePlan(null);
    saveSession(null);
    return undefined as T;
  }
  // Confirming a new sign-in email: the demo has no mailbox, so any link is accepted.
  if (path === '/api/auth/email-change/confirm' && method === 'POST') return { ok: true } as T;
  if (path.startsWith('/api/auth/')) throw new ApiError(404, 'NOT_IN_DEMO', 'This feature is not available in the demo.');

  if (!state.signedIn || !state.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Not signed in');
  const data = await fixtures(roleOf(state.account));
  // Where they're signed in: this device and one more; for HR, which has one place, a phone that still takes quick punch.
  if (path === '/api/me/sessions' && method === 'GET') {
    const { deviceLabel } = await import('../../../api/src/auth/deviceLabel');
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const admin = roleOf(state.account) === 'hr';
    return {
      most: admin ? 1 : 3,
      sessions: [
        { id: 'demo-here', device: deviceLabel(navigator.userAgent), startedAt: ago(20), lastActiveAt: ago(0), current: true },
        ...(admin ? [] : [{ id: 'demo-other', device: 'Safari, iPhone', startedAt: ago(200), lastActiveAt: ago(12), current: false }]),
      ],
      devices: admin ? [{ id: 'demo-phone', device: 'Safari, iPhone', rememberedAt: ago(200), expiresAt: ago(200 - 30 * 24 * 60) }] : [],
    } as T;
  }
  // Changes that need two people: one from the other HR administrator to answer, and whatever the visitor asks for.
  if (path === '/api/second-approvals' && method === 'GET') {
    const hr = roleOf(state.account) === 'hr';
    const row = (id: string, kind: string, about: string | null, mine: boolean, at: string, detail: unknown = null) => {
      const d = secondApprovals.get(id);
      return { id, kind, about, detail, status: d?.status ?? 'PENDING', requestedBy: mine ? 'Alex Martin' : 'Jordan Roy', mine, canDecide: !mine && !d, nobody: false, decidedBy: d ? 'Alex Martin' : null, note: d?.note ?? null, createdAt: at, decidedAt: d?.at ?? null, expiresAt: new Date(Date.parse(at) + 7 * 86_400_000).toISOString() };
    };
    return { requests: hr ? [...secondAsked.map((x) => row(x.id, x.kind, x.about, true, x.at, x.detail)).reverse(), row('demo-approval', 'second_approver', 'Sam Tremblay', false, new Date(Date.now() - 5 * 3_600_000).toISOString())] : [], secondApprover: secondApprovals.get('demo-approval')?.status === 'APPROVED' ? { id: 'demo-second-approver', name: 'Sam Tremblay', active: true } : null, canName: hr } as T;
  }
  const second = /^\/api\/second-approvals\/(demo-[a-z0-9-]+)(\/decision)?$/.exec(path);
  if (second && method !== 'GET') {
    const b = (init.body ?? {}) as { approve?: boolean; note?: string | null };
    secondApprovals.set(second[1]!, { status: method === 'DELETE' ? 'CANCELLED' : b.approve ? 'APPROVED' : 'DECLINED', at: new Date().toISOString(), note: b.note ?? null });
    return (method === 'DELETE' ? undefined : { id: second[1], status: b.approve ? 'APPROVED' : 'DECLINED' }) as T;
  }
  if (path === '/api/second-approvals/approver' && method === 'PUT') {
    const { userId } = (init.body ?? {}) as { userId: string | null };
    const name = ((data.get('/api/users') as Array<{ id: string; name: string }> | undefined) ?? []).find((p) => p.id === userId)?.name ?? null;
    return { approval: askSecond('second_approver', name) } as T;
  }
  // Downloading everything, and deleting records sooner, need a second person too.
  if (path === '/api/data-export' && method === 'GET' && data.get(path)) {
    const asked = secondWaiting('data_export');
    return { ...(data.get(path) as object), approval: asked ? { status: 'PENDING', until: new Date(Date.parse(asked.at) + 7 * 86_400_000).toISOString() } : { status: 'NONE', until: null } } as T;
  }
  if (path === '/api/data-export/request' && method === 'POST') {
    if (!secondWaiting('data_export')) askSecond('data_export');
    return { approval: { status: 'PENDING', until: new Date(Date.now() + 7 * 86_400_000).toISOString() } } as T;
  }
  if (path === '/api/settings/retention' && data.get(path)) {
    const now = data.get(path) as Record<string, number>;
    if (method === 'GET') return { ...now, waiting: !!secondWaiting('retention_shorter') } as T;
    const b = (init.body ?? {}) as Record<string, number>;
    const shorter = Object.keys(b).filter((k) => b[k]! < now[k]!).map((k) => ({ key: k, from: now[k]!, to: b[k]! }));
    const approval = shorter.length ? askSecond('retention_shorter', null, shorter) : null;
    const saved = { ...now, ...b, ...Object.fromEntries(shorter.map((c) => [c.key, c.from])) };
    return { ...saved, approval } as T;
  }
  // What's new: a sample note (lib/demoUpdates.ts), not part of the recordings.
  const updates = demoWhatsNew(path, method);
  if (updates !== undefined) return updates as T;

  // Member services' requests to add a guardian (SEC-27): four samples: one a first sign-up nobody has checked, with another spelling of the name, one with two birth dates to compare, one the same with the first registration cancelled; deciding goes through the generic write below.
  if (path === '/api/guardian-requests' && method === 'GET') {
    return [{ id: 'demo-guardian-request', reference: 'R-DEMO77', requester: 'Alex Martin', email: 'alex.martin@example.ca', phone: '250-555-0142', participant: 'Léa Tremblay', typedName: 'Léa Tremblay', birthDate: '2022-05-14', onFile: { name: 'Léa Tremblay', birthDate: '2022-05-14' }, nameDiffers: false, set: 'Preschool 2', householdId: 'demo-household', family: ['Marie Tremblay'], familyChecked: true, familyAsked: true, familyRefused: false, registrationCancelled: false, differentChild: false, birthDateMissing: false, holdsSpot: !spotTaken, spotTakenAt: spotTaken, childStatus: 'ENROLLED', createdAt: new Date(Date.now() - 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 13 * 86_400_000).toISOString() }, { id: 'demo-guardian-request-2', reference: 'R-DEMO78', requester: 'Jordan Roy', email: 'jordan.roy@example.ca', phone: '250-555-0143', participant: 'Noah Roy', typedName: 'Noé Roy', birthDate: '2022-01-30', onFile: { name: 'Noah Roy', birthDate: '2022-01-30' }, nameDiffers: true, set: 'Preschool 2', householdId: 'demo-household-2', family: ['Sam Roy'], familyChecked: false, familyAsked: false, familyRefused: false, registrationCancelled: false, differentChild: false, birthDateMissing: false, holdsSpot: true, spotTakenAt: null, childStatus: 'ENROLLED', createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 12 * 86_400_000).toISOString() },
      { id: 'demo-guardian-request-3', reference: 'R-DEMO79', requester: 'Casey Gagnon', email: 'casey.gagnon@example.ca', phone: '250-555-0144', participant: 'Emma Gagnon', typedName: 'Emma Gagnon', birthDate: '2022-03-08', onFile: { name: 'Emma Gagnon', birthDate: '2022-08-03' }, nameDiffers: false, set: 'Preschool 2', householdId: 'demo-household-3', family: ['Robin Gagnon'], familyChecked: true, familyAsked: false, familyRefused: false, registrationCancelled: false, differentChild: true, birthDateMissing: false, holdsSpot: true, spotTakenAt: null, childStatus: null, createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 11 * 86_400_000).toISOString() },
      { id: 'demo-guardian-request-4', reference: 'R-DEMO80', requester: 'Taylor Caron', email: 'taylor.caron@example.ca', phone: '250-555-0145', participant: 'Zoé Caron', typedName: 'Zoé Caron', birthDate: '2022-02-11', onFile: { name: 'Zoé Caron', birthDate: '2022-11-02' }, nameDiffers: false, set: 'Preschool 2', householdId: 'demo-household-4', family: ['Dominique Caron'], familyChecked: true, familyAsked: false, familyRefused: false, registrationCancelled: true, differentChild: true, birthDateMissing: false, holdsSpot: true, spotTakenAt: null, childStatus: null, createdAt: new Date(Date.now() - 4 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 10 * 86_400_000).toISOString() }] as T;
  }
  // A child on the waitlist, to pass it on purpose: the first sample's request holds the spot they get, and is then the one to call.
  if (path === `/api/households/${WAITING.household}` && method === 'GET') {
    const h = data.get(path) as { members: Array<{ role: string }>; enrollments: unknown[] } | undefined;
    const child = { ...h?.members.find((m) => m.role === 'CHILD'), id: WAITING.id, firstName: 'Mia', dateOfBirth: '2022-09-12', ageMonths: 51, safetyNote: null };
    if (h) return { ...h, members: [...h.members, child], enrollments: [...h.enrollments, { id: WAITING.id, memberId: WAITING.id, swimmerName: 'Mia Singh', status: spotTaken ? 'ENROLLED' : 'WAITLISTED', priceCents: 8000, paid: false, set: { name: 'Preschool 2', startsOn: '2026-11-23', endsOn: '2027-01-17', daysOfWeek: [6], startMinute: 600 } }] } as T;
  }
  if (path === `/api/registrations/${WAITING.id}/pass-line`) {
    if (method === 'GET') return { free: false, takes: { id: 'demo-guardian-request', requester: 'Alex Martin', phone: '250-555-0142', participant: 'Léa Tremblay', own: false, childHasSpot: true }, ahead: [{ name: 'Theo Bouchard', requester: null, own: false }], seen: 'demo' } as T;
    spotTaken = new Date().toISOString();
    return { status: 'ENROLLED' } as T;
  }
  if (path === '/api/shiftboard/offers') {
    return SHIFTS.filter((s) => !state.claimed.includes(s.offerId)).map((s) => toOffer(s, state)) as T;
  }
  const claim = /^\/api\/offers\/([^/]+)\/claim$/.exec(path);
  if (claim && method === 'POST') {
    const shift = SHIFTS.find((s) => s.offerId === claim[1]);
    if (!shift || state.claimed.includes(shift.offerId) || state.pending.includes(shift.offerId)) {
      throw new ApiError(409, 'SHIFT_ALREADY_CLAIMED', 'This shift has already been claimed.');
    }
    const blocks: Array<{ code: string }> = [];
    if (shift.alwaysBlocked) blocks.push({ code: shift.alwaysBlocked });
    const mine = SHIFTS.filter((s) => state.claimed.includes(s.offerId) || state.pending.includes(s.offerId));
    if (mine.some((m) => overlaps(m, shift))) blocks.push({ code: 'OVERLAPPING_SHIFT' });
    if (blocks.length) throw new ApiError(422, 'NOT_ELIGIBLE', 'You are not eligible for this shift.', { blocks });
    // BC: overtime after 8 hours in a day.
    const ot = hours(shift) - 8;
    if (ot > 0) {
      save({ ...state, pending: [...state.pending, shift.offerId] });
      return { outcome: 'PENDING_APPROVAL', overtimeHours: ot.toFixed(2) } as T;
    }
    save({ ...state, claimed: [...state.claimed, shift.offerId] });
    return { outcome: 'ASSIGNED' } as T;
  }

  if (path.startsWith('/api/notifications/read')) {
    save({ ...state, read: true });
    return { updated: 1 } as T;
  }
  if (path.startsWith('/api/notifications') && method === 'GET') {
    const r = data.get('/api/notifications') as { items: Array<{ readAt: string | null }>; unreadCount: number };
    if (!state.read) return r as T;
    const items = r.items.map((n) => ({ ...n, readAt: n.readAt ?? new Date().toISOString() }));
    return { items, unreadCount: 0 } as T;
  }

  if (method === 'DOWNLOAD') {
    const q = new URL(path, 'http://demo').searchParams;
    const start = q.get('periodStart') ?? '';
    const end = start ? new Date(Date.parse(`${start}T12:00:00Z`) + (Number(q.get('weeks') ?? 2) * 7 - 1) * 86_400_000).toISOString().slice(0, 10) : '';
    const csv = SAMPLE_CSV.replaceAll('{{start}}', start).replaceAll('{{end}}', end);
    return { ok: true, blob: new Blob([csv], { type: 'text/csv' }), headers: new Headers() } as T;
  }

  // The schedule builder's batch check is a POST that only reads: replay the recorded answer.
  if (path === '/api/schedule/planner/eligibility' && method === 'POST') return (data.get(path) ?? { users: [], reasons: [], shifts: {}, days: {}, evaluations: 0, ms: 0 }) as T;
  // HR's conversation lookup (a POST with a reason): the recorded person's list, only for that person.
  const lookup = /^\/api\/messages-admin\/people\/([^/]+)\/conversations$/.exec(path);
  if (lookup && method === 'POST') {
    const name = ((data.get('/api/messages/people') as { people?: Array<{ id: string; name: string }> } | undefined)?.people ?? []).find((p) => p.id === lookup[1])?.name;
    const list = (data.get(path) as Array<{ members: Array<string | null> }> | undefined) ?? [];
    return (name ? list.filter((c) => c.members.includes(name)) : []) as T;
  }
  const session = loadSession();
  if (method !== 'GET') {
    const kept = sessionWrite(session, path, method, (init.body ?? {}) as Record<string, unknown>, { me: data.get('/api/me') as { id: string }, templates: data.get('/api/schedule/templates') as TemplatesView | undefined });
    if (kept) {
      saveSession(kept.state);
      return kept.response as T;
    }
  }
  const planned = plannerApi(data, path, method, (init.body ?? {}) as Record<string, unknown>);
  if (planned !== undefined) return planned as T;

  if (method === 'GET') {
    const body = data.get(path);
    if (body === undefined) throw new ApiError(404, 'NOT_IN_DEMO', 'This feature is not available in the demo.');
    // An open punch or a running lone-work session runs up to now (the French sample text is applied in demoApi above).
    return liveTimes(path, sessionRead(session, path, body)) as T;
  }

  // Changes look like they worked, but nothing is kept (the banner says so).
  return { id: 'demo', ok: true, outcome: 'ASSIGNED', outOfRange: false, reasons: [], locationStatus: 'ON_SITE' } as T;
}

/** The board the planner last showed (writes don't say which department they're for). */
let planBase: Board | null = null;
function baseBoard(data: Fixtures): Board | null {
  if (planBase) return planBase;
  const options = data.get('/api/schedule/fill/options') as { defaultDepartmentId?: string | null; departments?: Array<{ id: string }> } | undefined;
  const dep = options?.defaultDepartmentId ?? options?.departments?.[0]?.id;
  return dep ? ((data.get(`/api/schedule/planner?departmentId=${dep}`) as Board | undefined) ?? null) : null;
}

/**
 * The schedule builder (and Fill the schedule) on the recorded board, with this tab's changes
 * kept in session storage. Returns undefined for anything it doesn't handle.
 */
function plannerApi(data: Fixtures, path: string, method: string, body: Record<string, unknown>): unknown {
  const url = new URL(path, 'http://demo');
  const p = url.pathname;
  if (method === 'GET' && p === '/api/schedule/planner') {
    const q = url.searchParams;
    // One board recorded per department, a few weeks long; the facility filter is applied here.
    const base = data.get(`/api/schedule/planner?departmentId=${q.get('departmentId')}`) as Board | undefined;
    if (!base?.shifts) return undefined;
    planBase = base;
    return plan.boardFor(base, plan.loadPlan(), q.get('from') ?? base.range.from, q.get('to') ?? base.range.to, q.get('facilityIds')?.split(',').filter(Boolean));
  }
  if (method === 'GET') return undefined;
  if (p === '/api/schedule/fill/run') {
    const recorded = data.get(`/api/schedule/fill/run?week=${Number(body.weekIndex ?? 0)}`) as FillWeek | undefined;
    const base = baseBoard(data);
    if (recorded && base) return plan.fillWeek(base, plan.loadPlan(), recorded);
    const start = String(body.weekStart ?? '');
    return { week: { start, index: Number(body.weekIndex ?? 0), tentative: false, beyondWindowFrom: start }, settings: { useSeniority: false, toggles: body.toggles, planAheadWeeks: 2 }, summary: { slots: 0, filled: 0, overtimeHours: 0, overtimeCost: 0, hours: { stdev: 0 }, ms: 0 }, proposals: [], unfilled: [], coverageGaps: [], slots: [], people: {}, carry: [] };
  }
  if (p === '/api/forecast/preview-shifts') return data.get(`/api/forecast/preview-shifts?facilityId=${String(body.facilityId)}&positionId=${String(body.positionId)}`) ?? { shifts: [] };
  if (p === '/api/schedule/rotations/generate') return { created: 0, assigned: 0, open: 0, items: [] };
  if (p === '/api/shifts/publish/check') return plan.publishCheck();

  const base = baseBoard(data);
  if (!base) return undefined;
  const state = plan.loadPlan();
  const keep = <R extends { plan: plan.PlanState }>(r: R) => {
    plan.savePlan(r.plan);
    const { plan: _p, ...rest } = r;
    return rest;
  };
  try {
    let m: RegExpExecArray | null;
    if ((m = /^\/api\/shifts\/([^/]+)\/assign$/.exec(p))) {
      plan.savePlan(plan.assign(base, state, m[1]!, (body.userId as string | null) ?? null));
      return { ok: true, flags: [] };
    }
    if ((m = /^\/api\/schedule\/planner\/shifts\/([^/]+)\/move$/.exec(p))) return keep(plan.move(base, state, m[1]!, body as plan.MoveBody));
    if ((m = /^\/api\/schedule\/planner\/shifts\/([^/]+)\/assign-many$/.exec(p))) return keep(plan.assignMany(base, state, m[1]!, (body.userIds as string[]) ?? []));
    if (p === '/api/schedule/planner/shifts') return keep(plan.create(base, state, body as unknown as plan.CreateBody));
    if (p === '/api/schedule/planner/cancel') {
      const ids = (body.shiftIds as string[]) ?? [];
      plan.savePlan(plan.cancel(base, state, ids));
      return { cancelled: ids.length, kept: [] };
    }
    if ((m = /^\/api\/shifts\/([^/]+)\/cancel$/.exec(p)) && plan.shiftsOf(base, state).some((s) => s.id === m![1])) {
      plan.savePlan(plan.cancel(base, state, [m[1]!]));
      return { ok: true };
    }
    if (p === '/api/schedule/planner/copy') return keep(plan.copyRange(base, state, body as { from: string; to: string; days: number }));
    if (p === '/api/shifts/publish') return keep(plan.publish(base, state, body as { facilityId: string; from: string; to: string; shiftIds?: string[] }));
    if (p === '/api/schedule/fill/accept') return keep(plan.fillAccept(base, state, (body.items as Parameters<typeof plan.fillAccept>[2]) ?? []));
    if (p === '/api/schedule/fill/undo') return keep(plan.fillUndo(base, state, (body.undoIds as string[]) ?? []));
  } catch (e) {
    // A shift the planner never showed (another screen's): the plain "looks saved" answer.
    if (e instanceof ApiError && e.code === 'NOT_FOUND') return undefined;
    throw e;
  }
  return undefined;
}

/**
 * A screen asked with options nobody recorded (Trust's Overview with another framework scope, say):
 * answer with the recording of the same address that shares the most of its options.
 */
export function nearest(data: Fixtures, path: string): unknown {
  const u = new URL(path, 'http://demo');
  const want = [...u.searchParams.entries()].map(([k, v]) => `${k}=${v}`);
  let best: { key: string; score: number } | null = null;
  for (const key of data.keys()) {
    const k = new URL(key, 'http://demo');
    if (k.pathname !== u.pathname) continue;
    const score = [...k.searchParams.entries()].filter(([a, b]) => want.includes(`${a}=${b}`)).length;
    if (!best || score > best.score) best = { key, score };
  }
  return best ? data.get(best.key) : undefined;
}

/** What a Dev console download saves in the demo: a short note in both languages, no data. */
export function demoPlatformFile(name: string): Blob {
  return new Blob([`${name}\n\nFlexcityHeadquarters demo: this file would come from the Dev console. The demo has sample data only, so there is nothing to download.\n\nDémonstration de FlexcityHeadquarters : ce fichier viendrait de la console Dev. La démonstration n’a que des données fictives, donc il n’y a rien à télécharger.\n`], { type: 'text/plain' });
}

/** Dev console in the static demo: recorded responses; changes look saved but aren't kept. */
/** Menus-and-access switches flipped in this demo session (never saved). */
const demoAccess = new Map<string, unknown>();

export async function demoPlatformApi<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  await delay();
  const method = init.method ?? 'GET';
  const signedIn = () => {
    try {
      return sessionStorage.getItem(PLATFORM_KEY) === '1';
    } catch {
      return false;
    }
  };
  const setSignedIn = (on: boolean) => {
    try {
      if (on) sessionStorage.setItem(PLATFORM_KEY, '1');
      else sessionStorage.removeItem(PLATFORM_KEY);
    } catch {
      /* fine */
    }
  };
  if (path === '/auth/login' && method === 'POST') {
    const { email, password } = (init.body ?? {}) as { email?: string; password?: string };
    if (String(email).toLowerCase() !== 'dev@flexcity.dev' || password !== DEMO_PASSWORD) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    setSignedIn(true);
    return { admin: { id: 'demo-dev', email: 'dev@flexcity.dev', name: 'FH Dev' } } as T;
  }
  if (path === '/auth/logout') {
    setSignedIn(false);
    return undefined as T;
  }
  if (!signedIn()) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to the Dev console');
  const data = await fixtures('platform');
  const notes = demoConsoleNotes(path, method);
  if (notes !== undefined) return notes as T;

  const preview = /^\/tenants\/([^/]+)\/import(\/preview)?$/.exec(path);
  if (preview && method === 'POST') {
    const city = data.get(`/tenants/${preview[1]}`) as { positions: Array<{ id: string; name: string; nameFr: string | null }> };
    const { previewImport } = await import('../../../api/src/services/platform/staffImport');
    const result = previewImport(String((init.body as { csv?: string }).csv ?? ''), { existingEmails: new Set(), positions: city.positions, today: new Date().toISOString().slice(0, 10) });
    if (preview[2]) return result as T;
    return { created: result.summary.create, exists: 0, errors: result.summary.error, invited: 0 } as T;
  }
  // Menus and access: flip switches in the browser so the demo console feels real (nothing is saved).
  const access = /^\/tenants\/([^/]+)\/access\/(menu|permission|reset|mfa)$/.exec(path);
  if (access) {
    const key = `/tenants/${access[1]}/access`;
    const current = (demoAccess.get(key) ?? data.get(key)) as { roles: Array<{ role: string; mfa?: boolean; customized: boolean; permissions: string[]; defaults: string[]; menu: Array<{ href: string; shown: boolean }> }> } | undefined;
    if (!current) throw new ApiError(404, 'NOT_IN_DEMO', 'This feature is not available in the demo.');
    const b = (init.body ?? {}) as { role: string; href?: string; shown?: boolean; permission?: string; on?: boolean; required?: boolean };
    const next = structuredClone(current);
    const r = next.roles.find((x) => x.role === b.role);
    if (r && access[2] === 'mfa') r.mfa = !!b.required;
    else if (r) {
      if (access[2] === 'menu') r.menu = r.menu.map((m) => (m.href === b.href ? { ...m, shown: !!b.shown } : m));
      if (access[2] === 'permission') r.permissions = b.on ? [...new Set([...r.permissions, b.permission!])] : r.permissions.filter((p) => p !== b.permission);
      r.customized = true;
    }
    if (access[2] === 'reset') {
      // Back to the recorded city for that role.
      const recorded = data.get(key) as typeof current;
      const i = next.roles.findIndex((x) => x.role === b.role);
      const orig = recorded.roles.find((x) => x.role === b.role);
      if (i >= 0 && orig) next.roles[i] = structuredClone(orig);
    }
    demoAccess.set(key, next);
    return next as T;
  }
  if (/^\/tenants\/[^/]+\/approvals\/demo-support$/.test(path) && method === 'POST') {
    const approve = !!(init.body as { approve?: boolean } | undefined)?.approve;
    secondApprovals.set('demo-support', { status: approve ? 'APPROVED' : 'DECLINED', at: new Date().toISOString(), note: null });
    return { id: 'demo-support', status: approve ? 'APPROVED' : 'DECLINED' } as T;
  }
  // A new organization opens the recorded demo city (nothing is created).
  if (path === '/tenants' && method === 'POST') return { id: ((data.get('/tenants') as Array<{ id: string }>)[0] ?? { id: 'demo' }).id } as T;
  if (method === 'GET') {
    const body = demoAccess.get(path) ?? data.get(path) ?? nearest(data, path);
    if (body === undefined) throw new ApiError(404, 'NOT_IN_DEMO', 'This feature is not available in the demo.');
    // Open the demo's own sign-in page instead of a recorded local address.
    // The smallest demo city allows support access and has nobody else to approve a change: FH can.
    const lifecycle = /^\/tenants\/([^/]+)\/lifecycle$/.exec(path)?.[1];
    if (lifecycle && lifecycle === (data.get('/tenants') as Array<{ id: string }>).at(-1)?.id) {
      const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
      const approvals = secondApprovals.has('demo-support') ? [] : [{ id: 'demo-support', kind: 'payroll_two_person_off', about: null, requestedBy: 'Alex Martin', createdAt: at(-2), expiresAt: at(166) }];
      return { ...(body as object), support: { level: 'SETUP', expiresAt: at(3), reason: null }, approvals } as T;
    }
    const city = body as { organization?: { signInUrl?: string } };
    if (city.organization?.signInUrl) city.organization.signInUrl = `${window.location.origin}${window.location.pathname.split('/platform')[0]}/login/`;
    return body as T;
  }
  return { id: 'demo', ok: true } as T;
}
