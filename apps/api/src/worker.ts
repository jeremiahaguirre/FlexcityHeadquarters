/**
 * Background worker: run alongside the API (one or more instances).
 *   node dist/worker.js
 * Each job takes a Postgres advisory lock, so two workers never run the same job at once. Session
 * advisory locks are re-entrant, so a job still running when its next round starts in this same
 * process is skipped here too (`running`), not run twice.
 *
 * Domain events (lib/outbox.ts), then the webhooks they queue (services/integrations/webhooks.ts),
 * are delivered as soon as they commit: recordEvents() announces the organization on fh_events and
 * this process LISTENs (a 30 s sweep catches retries and anything missed while reconnecting). No
 * lock: claiming with SKIP LOCKED keeps any number of workers and API processes from delivering one twice.
 *
 * Urgent texts, calls and pushes (services/notifications/urgent.ts) go out within a second or two:
 * this process LISTENs on fh_urgent (sent when a transaction that queued one commits, in any API
 * process), delivers after its own jobs' commits, sweeps every 30 s for due retries, and
 * alerts on safety texts still unsent after SAFETY_SMS_ALERT_S. The minute jobs stay as the backstop.
 */
import pg from 'pg';
import { computeBenchmarks } from './services/platform/benchmarks.js';
import { config } from './config.js';
import { db, platformDb } from './lib/db.js';
import { captureJobError, eachTenant, perTenant } from './lib/perTenant.js';
import { anonymizeDue, certificationReminders, accommodationReviews, detectNoShows, flagForReview, forgottenClockOuts, onboardingReminders, rotationAlerts, recomputeReliability } from './services/jobs/daily.js';
import { loneWorkChecks } from './services/safety/loneWork.js';
import { callOutTimeouts } from './services/winter/callOuts.js';
import { patrolReminders } from './services/winter/patrols.js';
import { coverageAlerts } from './services/coverage/gaps.js';
import { injuryReminders } from './routes/injury.js';
import { deliverOutbox } from './services/notifications/mailer.js';
import { mailerFromEnv } from './services/notifications/sesMailer.js';
import { deliverSms, smsSender } from './services/notifications/sms.js';
import { sendScheduledReports } from './services/reports/scheduled.js';
import { captureError, installProcessHandlers } from './lib/errorReporter.js';
import { WORKER_APP_NAME, workerBeatName } from './lib/health.js';
import { startSchedule } from './lib/workerSchedule.js';
import { purgeRateLimitHits } from './auth/rateLimit.js';
import { clearPreRuleSsoLinks } from './services/auth/ssoLinks.js';
import { applyRetention } from './services/privacy/retention.js';
import { surveyReminders } from './services/surveys/surveys.js';
import { autoDraftTemplates } from './services/scheduling/shiftTemplates.js';
import { bidRoundTick } from './services/scheduling/bidding.js';
import { deliverPush } from './services/notifications/push.js';
import { dispatchAll, dispatchTenant } from './lib/outbox.js';
import { EVENTS_CHANNEL } from './lib/changes.js';
import { deliverAllWebhooks, deliverTenantWebhooks } from './services/integrations/webhooks.js';
import { refreshWeather } from './services/ops/weather.js';
import { sharedListener } from './lib/listen.js';
import { runMonitors, pruneTrustHistory } from './services/trust/monitors.js';
import { hourlySnapshot } from './services/trust/posture.js';
import { deliverTrustAlerts, runReminders } from './services/trust/reminders.js';
import { sendRenewalReminders } from './services/billing/renewal.js';
import { purgeOldEnquiries } from './services/marketing/casl.js';
import { ensureTrustSeeded } from './services/trust/seed.js';
import { announceDueNotes } from './services/platform/releaseNotes.js';
import { releaseTick } from './services/platform/releases.js';
import { maintenanceEdges, maintenanceNotices } from './services/platform/maintenance.js';
import { checkOverdueSafety, enableInlineUrgent, kickUrgent, tenantsWithDueSms, URGENT_CHANNEL } from './services/notifications/urgent.js';

const cfg = config();
installProcessHandlers();
// The connection's application_name doubles as the worker's heartbeat (lib/health.ts, /readyz).
const lockClient = new pg.Client({ connectionString: cfg.APP_DATABASE_URL, application_name: `${WORKER_APP_NAME} starting` });
await lockClient.connect();

/** After each round of jobs: "fh-worker beat=<unix seconds>", which /readyz and /metrics read. */
async function heartbeat() {
  await lockClient.query("SELECT set_config('application_name', $1, false)", [workerBeatName()]).catch((err) => captureError(err, { source: 'job', tags: { job: 'heartbeat' } }));
}
const mailer = mailerFromEnv();
const sms = smsSender();

const running = new Set<string>();

// The job lock connection holds this process's advisory locks: when it drops (a database restart or
// failover), stop, and ECS starts a fresh worker that takes them again (the rehearsal's database restart).
lockClient.on('error', (err) => {
  captureError(err, { source: 'job', tags: { job: 'lock-connection' } });
  setTimeout(() => process.exit(1), 500).unref();
});

// ECS sends SIGTERM when it replaces this task: start no new job, let the running ones finish (up to
// 20 s, inside ECS's 30 s stop timeout), then exit. Without this, Node as the container's first
// process ignored SIGTERM and was killed mid-job at the timeout (found by the production rehearsal).
let stopping = false;
process.once('SIGTERM', () => {
  stopping = true;
  console.log(`FlexcityHeadquarters worker stopping (SIGTERM); waiting for: ${[...running].join(', ') || 'nothing'}`);
  const deadline = Date.now() + 20_000;
  const wait = setInterval(() => {
    if (running.size && Date.now() < deadline) return;
    clearInterval(wait);
    void lockClient.end().catch(() => undefined).finally(() => process.exit(0));
  }, 200);
});
/** When the maintenance job last looked (its live signals cover what passed since). */
let lastMaintenanceRun = new Date();

// Urgent delivery: after this process's own commits (the lone-work and call-out jobs), and on
// every fh_urgent NOTIFY from any API process. Claimed with SKIP LOCKED, so racing the API is safe.
enableInlineUrgent({ sms, mailer });
/** Organizations with texts due (retries, a NOTIFY lost while LISTEN was reconnecting), then the overdue-safety alert. */
let sweeping = false;
const urgentSweep = async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    for (const id of await tenantsWithDueSms()) kickUrgent(id);
    await checkOverdueSafety();
  } catch (err) {
    captureError(err, { source: 'job', tags: { job: 'urgent-sweep' } });
  } finally {
    sweeping = false;
  }
};
const urgentListener = sharedListener(cfg.LISTEN_DATABASE_URL ?? cfg.APP_DATABASE_URL);
urgentListener.on(URGENT_CHANNEL, (tenantId) => kickUrgent(tenantId));
// Domain events: recordEvents() announces the organization on fh_events at commit; deliver its
// events, then the webhooks they queued, straight away (coalesced per organization).
urgentListener.on(EVENTS_CHANNEL, (tenantId) => kickEvents(tenantId));
urgentListener.onReconnect(() => (void urgentSweep(), void events()));
// Without LISTEN the 30 s sweep still delivers (and the API sends urgent texts itself right after its commits). Once connected, the listener
// reconnects on its own; a first connection that fails is tried again every 30 s.
const listen = (): Promise<void> =>
  urgentListener.start().catch(async (err) => {
    captureError(err, { source: 'job', tags: { job: 'urgent-listen' } });
    await urgentListener.stop();
    setTimeout(() => void listen(), 30_000).unref();
  });
await listen();

async function exclusive(name: string, fn: () => Promise<unknown>) {
  if (stopping || running.has(name)) return;
  running.add(name);
  try {
    await locked(name, fn);
  } finally {
    running.delete(name);
  }
}

async function locked(name: string, fn: () => Promise<unknown>) {
  const { rows } = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`fh-job:${name}`]);
  if (!rows[0]?.ok) return;
  const started = Date.now();
  // When each job last ran and finished (WorkerJobRun), for the Trust tests. Never fatal.
  const note = (data: { lastStartedAt?: Date; lastOkAt?: Date; lastErrorAt?: Date; lastDurationMs?: number }) =>
    db().workerJobRun.upsert({ where: { name }, create: { name, ...data }, update: data }).catch(() => undefined);
  await note({ lastStartedAt: new Date(started) });
  try {
    const result = await fn();
    await note({ lastOkAt: new Date(), lastDurationMs: Date.now() - started });
    // Counts only: a job's result could otherwise carry people's details into the log.
    const counts = typeof result === 'number' ? result : result && typeof result === 'object' ? Object.fromEntries(Object.entries(result).filter(([, v]) => typeof v === 'number')) : '';
    console.log(`[job] ${name} ok in ${Date.now() - started}ms`, counts);
  } catch (err) {
    await note({ lastErrorAt: new Date(), lastDurationMs: Date.now() - started });
    captureJobError(name, err);
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', [`fh-job:${name}`]);
  }
}

const minutely = async () => {
  await exclusive('lone-work', () => perTenant((tx) => loneWorkChecks(tx)));
  await exclusive('call-outs', () => perTenant((tx) => callOutTimeouts(tx)));
  await exclusive('rotation-alerts', () => perTenant((tx) => rotationAlerts(tx)));
  // Shift bidding: tell staff when a round opens; close rounds whose time is up (awards proposed for review).
  await exclusive('bid-rounds', () => perTenant((tx) => bidRoundTick(tx)));
  await exclusive('email', () => deliverOutbox(db(), mailer));
  await exclusive('sms', () => deliverSms(db(), sms));
  await exclusive('push', () => perTenant((tx) => deliverPush(tx)));
  // What's new notes published for later: the live signal once their time comes (FH's table, no organization).
  await exclusive('release-notes', () => announceDueNotes(db()));
  // Staged releases: advance notices to HR admins, then ring stages whose time has come (each step claimed once).
  await exclusive('releases', () => releaseTick(db()));
  // Maintenance: HR admins told when scheduled and a day before; open screens refetch as a heads-up or window starts and ends.
  await exclusive('maintenance', async () => {
    const now = new Date();
    const n = await maintenanceNotices(db(), now);
    await maintenanceEdges(db(), now, lastMaintenanceRun);
    lastMaintenanceRun = now;
    return n;
  });
};
const hourly = async () => {
  await exclusive('patrols', () => perTenant((tx) => patrolReminders(tx)));
  await exclusive('coverage', () => perTenant((tx) => coverageAlerts(tx)));
  await exclusive('injury-reports', () => perTenant((tx) => injuryReminders(tx)));
  await exclusive('clock-out', () => perTenant((tx) => forgottenClockOuts(tx)));
  await exclusive('cert-reminders', () => perTenant((tx) => certificationReminders(tx)));
  await exclusive('onboarding-reminders', () => perTenant((tx) => onboardingReminders(tx)));
  await exclusive('accommodation-reviews', () => perTenant((tx) => accommodationReviews(tx)));
  await exclusive('no-shows', () => perTenant((tx) => detectNoShows(tx)));
  await exclusive('reliability', () => perTenant((tx) => recomputeReliability(tx)));
  await exclusive('people-review', () => perTenant((tx) => flagForReview(tx)));
  await exclusive('anonymize', () => perTenant((tx) => anonymizeDue(tx)));
  await exclusive('retention', () => perTenant((tx) => applyRetention(tx)));
  // Once per organization, right after the release: single sign-on links from before the linking rule, and
  // their holders' passkeys. A job of its own, after retention, which doesn't wait for it or fail with it.
  await exclusive('sso-link-reset', () => eachTenant((tenantId) => clearPreRuleSsoLinks(tenantId)));
  await exclusive('survey-reminders', () => perTenant((tx) => surveyReminders(tx)));
  await exclusive('scheduled-reports', () => perTenant((tx) => sendScheduledReports(tx)));
  // Weekly shift templates: drafts N weeks ahead, only where the organization turned it on.
  await exclusive('shift-templates', () => perTenant((tx) => autoDraftTemplates(tx)));
  await exclusive('renewal-reminders', () => sendRenewalReminders(platformDb()));
  await exclusive('enquiry-retention', () => purgeOldEnquiries());
  // Sign-in and API rate-limit hits older than a day, in batches (requests no longer purge inline).
  await exclusive('rate-limit-purge', () => purgeRateLimitHits());
  await exclusive('benchmarks', () => computeBenchmarks(platformDb()));
  await exclusive('trust-reminders', () => runReminders(platformDb()));
  await exclusive('trust-prune', () => pruneTrustHistory(platformDb()));
  // Each distinct forecast site every WEATHER_REFRESH_HOURS (3 by default); failures are recorded, never fatal.
  await exclusive('weather', () => refreshWeather());
};

/** Events their API process didn't deliver (it stopped, or delivery failed and is due again). */
let dispatching = false;
const eventsRunning = new Map<string, Promise<void>>();
const eventsAgain = new Set<string>();
/** One organization's events, then its webhooks; a kick while that runs runs it once more after. */
function kickEvents(tenantId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(tenantId)) return;
  if (eventsRunning.has(tenantId)) return void eventsAgain.add(tenantId);
  const p = (async () => {
    do {
      eventsAgain.delete(tenantId);
      try {
        await dispatchTenant(tenantId);
        await deliverTenantWebhooks(tenantId);
      } catch (err) {
        captureError(err, { source: 'job', tags: { job: 'events:notify' } });
      }
    } while (eventsAgain.has(tenantId));
  })().finally(() => eventsRunning.delete(tenantId));
  eventsRunning.set(tenantId, p);
}
const events = async () => {
  if (dispatching) return;
  dispatching = true;
  try {
    const r = await dispatchAll();
    if (r.delivered || r.retried || r.dead) console.log('[job] events', r);
    // Then the webhooks those events queued (and retries that are due). Claimed with SKIP LOCKED.
    const w = await deliverAllWebhooks();
    if (w.sent || w.failed) console.log('[job] webhooks', w);
  } catch (err) {
    captureError(err, { source: 'job', tags: { job: 'events' } });
  } finally {
    dispatching = false;
  }
};

/** Trust tests (each on its own frequency), an hourly posture snapshot, then any new alert emails. */
const trust = async () => {
  await exclusive('trust-tests', async () => {
    const ran = await runMonitors();
    await hourlySnapshot();
    return ran.length;
  });
  await exclusive('trust-alerts', () => deliverTrustAlerts(platformDb(), mailer));
};

await ensureTrustSeeded(platformDb()).catch((err) => captureError(err, { source: 'job', tags: { job: 'trust-seed' } }));
// Timers first, then the first minute round, then the first hourly round in the background: the
// lone-work checks never wait for a full hourly round after a deploy (lib/workerSchedule.ts).
const { firstHourly } = await startSchedule({ events, urgentSweep, minutely, heartbeat, hourly, trust });
firstHourly.catch((err) => captureError(err, { source: 'job', tags: { job: 'hourly' } }));
console.log('FlexcityHeadquarters worker running');
