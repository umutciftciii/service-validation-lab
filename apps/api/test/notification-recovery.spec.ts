import { NotificationChannel, NotificationStatus, ProviderStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationLogService } from '../src/modules/notification-logs/notification-log.service';
import { readOverdueIntents } from '../src/modules/notification-logs/notification-backlog';
import { lastDueTick } from '../src/modules/system-health/system-health.rules';
import { NotificationStuckRecoveryService } from '../src/modules/notification-logs/notification-stuck-recovery.service';
import {
  NotificationDispatcher,
  notificationIdempotencyKey,
  SAFE_IDEMPOTENCY_WINDOW_MS,
} from '../src/modules/notifications/notification-dispatcher.service';
import {
  deliveryCertainty,
  NOTIFICATION_ERROR_CODES,
  type NotificationErrorCode,
} from '../src/modules/notifications/notification-errors';
import { deliverPendingIntents, intentRow, MAX_INTENT_ATTEMPTS } from '../src/modules/notifications/notification-intents';
import { OUTBOX_FAMILIES, OUTBOX_TEMPLATES } from '../src/modules/notifications/outbox-families';
import { Logger } from '@nestjs/common';
import {
  REQUEST_PUBLISH_TEMPLATES,
  RequestPublishOutbox,
} from '../src/modules/notifications/request-publish-outbox.service';
import { TransactionalMailService } from '../src/modules/notifications/transactional-mail.service';
import { emailSeverity, isAlertableEmailCode } from '../src/modules/ops-alerts/ops-alert.rules';
import { OpsAlertEvaluator } from '../src/modules/ops-alerts/ops-alert-evaluator.service';
import {
  createApprovedRequest,
  createCategory,
  createDiscoverableProvider,
  createProviderProfile,
  createTestApp,
  createUser,
  loginAs,
  resetDatabase,
  RETRY_BODY,
  uniqueSuffix,
  type TestContext,
} from './harness';

/**
 * G11-A — stuck PENDING recovery and delivery certainty.
 *
 * Every transport here is the recording test port (it calls the dispatcher's
 * pre-send gate exactly as the Resend adapter does); nothing reaches a real
 * provider. Crashes, pauses and provider answers are injected at the two
 * points a provider-facing send has: before the gate and after it.
 */

let ctx: TestContext;
let mail: TransactionalMailService;
let recovery: NotificationStuckRecoveryService;
let dispatcher: NotificationDispatcher;

const MINUTE = 60_000;

beforeAll(async () => {
  ctx = await createTestApp();
  mail = ctx.app.get(TransactionalMailService);
  recovery = ctx.app.get(NotificationStuckRecoveryService);
  dispatcher = ctx.app.get(NotificationDispatcher);
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase(ctx.prisma);
  ctx.notifications.clear();
});

/** A provider-side failure the adapter would raise: a closed class, nothing else. */
function providerFailure(errorCode: NotificationErrorCode): Error {
  return Object.assign(new Error(`provider failure (${errorCode})`), { errorCode });
}

/** A promise the test resolves by hand: a process paused at a send point. */
function pause() {
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  return {
    hook: async () => {
      reached();
      await paused;
    },
    arrived,
    release,
  };
}

async function operatorCookie() {
  const operator = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
  return { operator, cookie: await loginAs(ctx.prisma, operator.id) };
}

/** An inline, reproducible, de-duplicated e-mail: the application receipt. */
async function applicationReceipt(failure?: NotificationErrorCode) {
  const provider = await createProviderProfile(ctx.prisma, {
    status: ProviderStatus.PENDING_REVIEW,
    email: `applicant-${uniqueSuffix()}@example.test`,
  });
  if (failure) ctx.notifications.failNextWith = providerFailure(failure);
  await mail.sendProviderApplicationReceived(provider.id);
  const log = await ctx.prisma.notificationLog.findFirstOrThrow({
    where: { template: 'provider-application-received', providerId: provider.id },
  });
  return { provider, log };
}

/** Every retry here acknowledges uncertainty unless a case is about that. */
const ACK_BODY = { ...RETRY_BODY, acknowledgeUncertain: true } as const;

function retry(logId: string, cookie: string, body: object = ACK_BODY) {
  return request(ctx.server).post(`/notification-logs/${logId}/retry`).set('Cookie', cookie).send(body);
}

async function row(id: string) {
  return ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id } });
}

// ---------------------------------------------------------------------------
// T-ID — one transition ↔ one row ↔ one Idempotency-Key
// ---------------------------------------------------------------------------

describe('dedupeKey ↔ row ↔ Idempotency-Key', () => {
  it('uses one key for the first attempt and every retry of the same transition', async () => {
    const { provider, log } = await applicationReceipt('PROVIDER_ERROR');
    const { cookie } = await operatorCookie();

    // The same transition asked for again is refused by the unique index.
    await mail.sendProviderApplicationReceived(provider.id);
    expect(await ctx.prisma.notificationLog.count({ where: { template: 'provider-application-received' } })).toBe(1);

    const retried = await retry(log.id, cookie).expect(200);
    expect(retried.body.status).toBe('SENT');

    const keys = ctx.notifications.submitted.map((message) => message.idempotencyKey);
    expect(keys).toEqual([notificationIdempotencyKey(log.id), notificationIdempotencyKey(log.id)]);
    expect(await ctx.prisma.notificationLog.count({ where: { template: 'provider-application-received' } })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Provider answers: 409 sub-types, 429, 5xx, timeout
// ---------------------------------------------------------------------------

describe('provider answers and what they say about delivery', () => {
  it('409 invalid_idempotent_request: FAILED, probably delivered, never SENT and never retried', async () => {
    const { log } = await applicationReceipt('IDEMPOTENCY_CONFLICT');
    const { cookie } = await operatorCookie();
    const stored = await row(log.id);

    expect(stored.status).toBe(NotificationStatus.FAILED);
    expect(stored.sentAt).toBeNull();
    expect(deliveryCertainty(stored)).toBe('PROBABLY_DELIVERED');

    const response = await retry(log.id, cookie).expect(400);
    expect(JSON.stringify(response.body)).toMatch(/daha önce almış/);
    expect(ctx.notifications.submissions).toBe(1);
    expect(isAlertableEmailCode('IDEMPOTENCY_CONFLICT')).toBe(false);
  });

  it('409 concurrent_idempotent_requests: FAILED, uncertain, not SENT, retryable inside the window', async () => {
    const { log } = await applicationReceipt('IDEMPOTENCY_IN_PROGRESS');
    const stored = await row(log.id);

    expect(stored.status).toBe(NotificationStatus.FAILED);
    expect(stored.sentAt).toBeNull();
    expect(deliveryCertainty(stored)).toBe('UNCERTAIN');

    const { cookie } = await operatorCookie();
    const response = await retry(log.id, cookie).expect(200);
    expect(response.body.status).toBe('SENT');
  });

  it('429: certainly not sent, retryable, and a CRITICAL alert class', async () => {
    const { log } = await applicationReceipt('RATE_LIMITED');
    expect(deliveryCertainty(await row(log.id))).toBe('NOT_SENT');
    expect(emailSeverity('RATE_LIMITED', 1)).toBe('CRITICAL');

    const { cookie } = await operatorCookie();
    expect((await retry(log.id, cookie).expect(200)).body.status).toBe('SENT');
  });

  it.each(['PROVIDER_ERROR', 'TIMEOUT'] as const)('%s is uncertain (K3), not a safe class', async (code) => {
    const { log } = await applicationReceipt(code);
    const stored = await row(log.id);

    expect(stored.firstSubmittedAt).not.toBeNull();
    expect(stored.payloadDigest).toMatch(/^v1:/);
    expect(deliveryCertainty(stored)).toBe('UNCERTAIN');

    const { cookie } = await operatorCookie();
    const detail = await request(ctx.server).get(`/notification-logs/${log.id}`).set('Cookie', cookie).expect(200);
    expect(detail.body.deliveryCertainty).toBe('UNCERTAIN');
    expect(new Date(detail.body.retryWindowEndsAt).getTime()).toBe(
      stored.firstSubmittedAt!.getTime() + SAFE_IDEMPOTENCY_WINDOW_MS,
    );
  });
});

// ---------------------------------------------------------------------------
// The payload gate: identical bytes, inside the window
// ---------------------------------------------------------------------------

describe('repeating an uncertain attempt', () => {
  it('re-sends the identical request under the same key (T-PAY2)', async () => {
    const { log } = await applicationReceipt('PROVIDER_ERROR');
    const before = await row(log.id);
    const { cookie } = await operatorCookie();

    const response = await retry(log.id, cookie).expect(200);

    expect(response.body.status).toBe('SENT');
    const [first, second] = ctx.notifications.submitted;
    expect(second).toEqual(first);
    const after = await row(log.id);
    expect(after.payloadDigest).toBe(before.payloadDigest);
    // The window keeps running from the first submission.
    expect(after.firstSubmittedAt).toEqual(before.firstSubmittedAt);
  });

  it('refuses to send when the rebuilt message differs, and never offers it again (T-PAY)', async () => {
    const { provider, log } = await applicationReceipt('PROVIDER_ERROR');
    await ctx.prisma.providerProfile.update({
      where: { id: provider.id },
      data: { businessName: `Değişmiş Firma ${uniqueSuffix()}` },
    });
    const { cookie } = await operatorCookie();

    const response = await retry(log.id, cookie).expect(200);

    expect(response.body.status).toBe('FAILED');
    expect(response.body.errorCode).toBe('PAYLOAD_CHANGED');
    expect(ctx.notifications.submissions).toBe(1);
    expect(response.body.retryable).toBe(false);
    expect(response.body.retryBlock).toBe('PAYLOAD_CHANGED');
    await retry(log.id, cookie).expect(400);
    expect(ctx.notifications.submissions).toBe(1);
  });

  it('refuses once the safe window has passed, at the rule and again at the gate (T-WIN)', async () => {
    const { log } = await applicationReceipt('TIMEOUT');
    await ctx.prisma.notificationLog.update({
      where: { id: log.id },
      data: { firstSubmittedAt: new Date(Date.now() - SAFE_IDEMPOTENCY_WINDOW_MS - MINUTE) },
    });
    const { cookie } = await operatorCookie();

    const refused = await retry(log.id, cookie).expect(400);
    expect(JSON.stringify(refused.body)).toMatch(/23 saat/);
    expect(ctx.notifications.submissions).toBe(1);

    // Time passing between the rule and the gate: the gate refuses on its own.
    const claimedAt = new Date();
    await ctx.prisma.notificationLog.update({
      where: { id: log.id },
      data: { status: NotificationStatus.PENDING, lastAttemptAt: claimedAt, errorCode: null, failedAt: null },
    });
    const message = await mail.composeRetryMessage('provider-application-received', log.dedupeKey);
    const outcome = await dispatcher.resendExistingEmail(log.id, message!, log.maskedRecipient, {
      claimedAt,
      prior: 'UNCERTAIN',
    });

    expect(outcome.errorCode).toBe('IDEMPOTENCY_WINDOW_EXPIRED');
    expect(ctx.notifications.submissions).toBe(1);
    expect((await row(log.id)).status).toBe(NotificationStatus.FAILED);
  });

  it('refuses a legacy uncertain row that carries no evidence (T-LEGACY)', async () => {
    const { log } = await applicationReceipt('PROVIDER_ERROR');
    // The shape of a pre-G11-A failure: an ambiguous class, no gate evidence.
    await ctx.prisma.notificationLog.update({
      where: { id: log.id },
      data: { errorCode: 'TRANSPORT_UNAVAILABLE', firstSubmittedAt: null, payloadDigest: null },
    });
    const stored = await row(log.id);
    expect(deliveryCertainty(stored)).toBe('UNCERTAIN');

    const { cookie } = await operatorCookie();
    const detail = await request(ctx.server).get(`/notification-logs/${log.id}`).set('Cookie', cookie).expect(200);
    expect(detail.body.retryBlock).toBe('PAYLOAD_UNVERIFIABLE');
    await retry(log.id, cookie).expect(400);
    expect(ctx.notifications.submissions).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Crashes and the recovery job
// ---------------------------------------------------------------------------

describe('recovery job', () => {
  it('settles an attempt that stopped before the gate as certainly not sent (T-CRASH1)', async () => {
    const paused = pause();
    ctx.notifications.beforeGate = paused.hook;
    const provider = await createProviderProfile(ctx.prisma, {
      status: ProviderStatus.PENDING_REVIEW,
      email: `applicant-${uniqueSuffix()}@example.test`,
    });
    const sending = mail.sendProviderApplicationReceived(provider.id);
    await Promise.race([paused.arrived, sending]);

    const stuck = await ctx.prisma.notificationLog.findFirstOrThrow({ where: { providerId: provider.id } });
    expect(stuck.status).toBe(NotificationStatus.PENDING);
    expect(stuck.firstSubmittedAt).toBeNull();

    const result = await recovery.recover(new Date(Date.now() + 16 * MINUTE));
    expect(result.notSubmitted).toBe(1);
    expect((await row(stuck.id)).errorCode).toBe('ATTEMPT_NOT_SUBMITTED');

    // The paused process wakes up: it no longer owns the row, so it submits nothing.
    paused.release();
    await sending;
    expect(ctx.notifications.submissions).toBe(0);
    expect((await row(stuck.id)).errorCode).toBe('ATTEMPT_NOT_SUBMITTED');

    // Certainly not sent: an operator may re-send it.
    const { cookie } = await operatorCookie();
    expect((await retry(stuck.id, cookie).expect(200)).body.status).toBe('SENT');
    expect(ctx.notifications.submissions).toBe(1);
  });

  it('settles an attempt that stopped after the gate as uncertain, and a late answer still records SENT (T-CRASH2)', async () => {
    const paused = pause();
    ctx.notifications.afterGate = paused.hook;
    const provider = await createProviderProfile(ctx.prisma, {
      status: ProviderStatus.PENDING_REVIEW,
      email: `applicant-${uniqueSuffix()}@example.test`,
    });
    const sending = mail.sendProviderApplicationReceived(provider.id);
    await Promise.race([paused.arrived, sending]);

    const stuck = await ctx.prisma.notificationLog.findFirstOrThrow({ where: { providerId: provider.id } });
    expect(stuck.firstSubmittedAt).not.toBeNull();

    const result = await recovery.recover(new Date(Date.now() + 16 * MINUTE));
    expect(result.abandoned).toBe(1);
    const settled = await row(stuck.id);
    expect(settled.errorCode).toBe('ATTEMPT_ABANDONED');
    expect(deliveryCertainty(settled)).toBe('UNCERTAIN');

    // The provider accepted it after all: the truth is written.
    paused.release();
    await sending;
    expect((await row(stuck.id)).status).toBe(NotificationStatus.SENT);
  });

  it('leaves a live attempt alone (younger than 15 minutes)', async () => {
    const paused = pause();
    ctx.notifications.afterGate = paused.hook;
    const provider = await createProviderProfile(ctx.prisma, {
      status: ProviderStatus.PENDING_REVIEW,
      email: `applicant-${uniqueSuffix()}@example.test`,
    });
    const sending = mail.sendProviderApplicationReceived(provider.id);
    await Promise.race([paused.arrived, sending]);

    const result = await recovery.recover(new Date(Date.now() + 14 * MINUTE));
    expect(result).toEqual({ notSubmitted: 0, abandoned: 0, windowExpired: 0, skipped: 0 });

    paused.release();
    await sending;
  });

  it('a failed SENT write leaves the row for the job, and the repeat answers SENT (T-SENTW)', async () => {
    const original = ctx.prisma.notificationLog.update.bind(ctx.prisma.notificationLog);
    vi.spyOn(ctx.prisma.notificationLog, 'update').mockImplementationOnce(((args: Parameters<typeof original>[0]) => {
      if ((args.data as { status?: unknown }).status === NotificationStatus.SENT) {
        return Promise.reject(new Error('simulated database failure'));
      }
      return original(args);
    }) as unknown as typeof original);

    const provider = await createProviderProfile(ctx.prisma, {
      status: ProviderStatus.PENDING_REVIEW,
      email: `applicant-${uniqueSuffix()}@example.test`,
    });
    await mail.sendProviderApplicationReceived(provider.id);
    const stuck = await ctx.prisma.notificationLog.findFirstOrThrow({ where: { providerId: provider.id } });

    // Not "FAILED/UNKNOWN" any more: the provider accepted it.
    expect(stuck.status).toBe(NotificationStatus.PENDING);
    expect(stuck.firstSubmittedAt).not.toBeNull();

    await recovery.recover(new Date(Date.now() + 16 * MINUTE));
    expect((await row(stuck.id)).errorCode).toBe('ATTEMPT_ABANDONED');

    const { cookie } = await operatorCookie();
    expect((await retry(stuck.id, cookie).expect(200)).body.status).toBe('SENT');
    expect(ctx.notifications.submitted.map((message) => message.idempotencyKey)).toEqual([
      notificationIdempotencyKey(stuck.id),
      notificationIdempotencyKey(stuck.id),
    ]);
  });

  it('never sends anything itself', async () => {
    await ctx.prisma.notificationLog.createMany({
      data: Array.from({ length: 3 }, (_, index) => ({
        channel: NotificationChannel.EMAIL,
        template: 'provider-application-received',
        maskedRecipient: 'a***@example.test',
        status: NotificationStatus.PENDING,
        dedupeKey: `provider-application-received:job-${index}-${uniqueSuffix()}`,
        attemptCount: 1,
        lastAttemptAt: new Date(Date.now() - 30 * MINUTE),
        firstSubmittedAt: index === 0 ? null : new Date(Date.now() - 30 * MINUTE),
      })),
    });

    const result = await recovery.run(new Date());

    expect(result.notSubmitted + result.abandoned).toBe(3);
    expect(ctx.notifications.submissions).toBe(0);
    const runRow = await ctx.prisma.schedulerRun.findFirstOrThrow({ where: { jobKey: 'notification-stuck-recovery' } });
    expect(runRow.status).toBe('SUCCESS');
  });

  it('settles every row exactly once when two instances run at the same moment (T-RACE2)', async () => {
    const old = new Date(Date.now() - 30 * MINUTE);
    await ctx.prisma.notificationLog.createMany({
      data: Array.from({ length: 20 }, (_, index) => ({
        channel: NotificationChannel.EMAIL,
        template: 'provider-application-received',
        maskedRecipient: 'a***@example.test',
        status: NotificationStatus.PENDING,
        dedupeKey: `provider-application-received:race-${index}-${uniqueSuffix()}`,
        attemptCount: 1,
        lastAttemptAt: old,
        firstSubmittedAt: old,
      })),
    });

    const [a, b] = await Promise.all([recovery.recover(), recovery.recover()]);

    expect(a.abandoned + b.abandoned).toBe(20);
    expect(a.skipped + b.skipped).toBe(a.abandoned + b.abandoned + a.skipped + b.skipped - 20);
    expect(await ctx.prisma.notificationLog.count({ where: { status: NotificationStatus.PENDING } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Outbox: re-claims, attempt budget, window
// ---------------------------------------------------------------------------

/**
 * One provider invitation intent, enqueued the way the publishing transaction
 * does and not yet swept. The customer's own notice is delivered first so the
 * sweeps below only have the invitation left.
 */
async function publishedIntent() {
  const category = await createCategory(ctx.prisma, `Klima ${uniqueSuffix()}`, { offerCreditCost: 2 });
  const serviceRequest = await createApprovedRequest(ctx.prisma, { categoryId: category.id });
  await createDiscoverableProvider(ctx.prisma, { categoryId: category.id });
  const outbox = ctx.app.get(RequestPublishOutbox);
  await ctx.prisma.$transaction((tx) => outbox.enqueue(tx, serviceRequest.id, new Date()));
  // Only the invitation is under test: the customer's own notice is settled.
  await ctx.prisma.notificationLog.updateMany({
    where: { template: 'request-published' },
    data: { status: NotificationStatus.SENT, sentAt: new Date() },
  });
  const intent = await ctx.prisma.notificationLog.findFirstOrThrow({ where: { template: 'request-available' } });
  return { outbox, intent };
}

/**
 * A sweep as a second API instance would run it. The outbox service queues its
 * own calls one behind another inside a process, so two instances are modelled
 * by calling the shared sweep directly.
 */
function otherInstanceSweep() {
  return deliverPendingIntents({
    prisma: ctx.prisma,
    dispatcher,
    mail,
    logger: new Logger('OtherInstance'),
    templates: REQUEST_PUBLISH_TEMPLATES,
    limit: 200,
    label: 'other-instance',
  });
}

describe('outbox sweeps', () => {
  it('a re-claim after a crash past the gate repeats the identical request under the same key', async () => {
    const { outbox, intent } = await publishedIntent();
    const paused = pause();
    ctx.notifications.afterGate = paused.hook;
    const firstSweep = outbox.deliverPending();
    await Promise.race([paused.arrived, firstSweep]);
    expect(ctx.notifications.submissions).toBe(1);

    // The lease runs out: another runner may take the row.
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { lastAttemptAt: new Date(Date.now() - 16 * MINUTE) },
    });
    await otherInstanceSweep();

    paused.release();
    await firstSweep;

    const keys = ctx.notifications.submitted
      .filter((message) => message.template === 'request-available')
      .map((message) => message.idempotencyKey);
    expect(keys).toEqual([notificationIdempotencyKey(intent.id), notificationIdempotencyKey(intent.id)]);
    const [first, second] = ctx.notifications.submitted.filter((message) => message.template === 'request-available');
    expect(second).toEqual(first);
    expect((await row(intent.id)).status).toBe(NotificationStatus.SENT);
  });

  it('two sweeps at the same moment produce one submission (T-RACE3)', async () => {
    const { outbox, intent } = await publishedIntent();

    await Promise.all([otherInstanceSweep(), otherInstanceSweep()]);
    void outbox;

    expect(ctx.notifications.submitted.filter((message) => message.template === 'request-available')).toHaveLength(1);
    expect((await row(intent.id)).attemptCount).toBe(1);
  });

  it('stops claiming after MAX_INTENT_ATTEMPTS and the job settles the row (T-CAP)', async () => {
    const { outbox, intent } = await publishedIntent();
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { attemptCount: MAX_INTENT_ATTEMPTS, lastAttemptAt: new Date(Date.now() - 16 * MINUTE) },
    });

    const swept = await outbox.deliverPending();
    expect(swept.claimed).toBe(0);

    const result = await recovery.recover();
    expect(result.notSubmitted).toBe(1);
    expect((await row(intent.id)).errorCode).toBe('ATTEMPT_NOT_SUBMITTED');
    expect(ctx.notifications.submissions).toBe(0);
  });

  it('never re-claims a submitted intent past the safe window; the job settles it', async () => {
    const { outbox, intent } = await publishedIntent();
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: {
        attemptCount: 2,
        lastAttemptAt: new Date(Date.now() - 16 * MINUTE),
        firstSubmittedAt: new Date(Date.now() - 24 * 60 * MINUTE),
        payloadDigest: 'v1:0000',
      },
    });

    expect((await outbox.deliverPending()).claimed).toBe(0);
    expect((await recovery.recover()).windowExpired).toBe(1);
    expect((await row(intent.id)).errorCode).toBe('IDEMPOTENCY_WINDOW_EXPIRED');
    expect(ctx.notifications.submissions).toBe(0);
  });

  it('the job leaves an outbox row inside its budget and window to the sweep', async () => {
    const { intent } = await publishedIntent();
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { attemptCount: 1, lastAttemptAt: new Date(Date.now() - 16 * MINUTE) },
    });

    expect(await recovery.recover()).toEqual({ notSubmitted: 0, abandoned: 0, windowExpired: 0, skipped: 0 });
    expect((await row(intent.id)).status).toBe(NotificationStatus.PENDING);
  });

  it('lists every outbox template in exactly one family', () => {
    expect(new Set(OUTBOX_TEMPLATES).size).toBe(OUTBOX_TEMPLATES.length);
    expect(OUTBOX_TEMPLATES).toEqual(expect.arrayContaining(['request-published', 'request-available']));
    expect(OUTBOX_FAMILIES.map((family) => family.job)).toEqual([
      'notification-delivery',
      'request-expiry',
      'showcase-placement-expiry',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Late intents, judged by the family's real cron (T-STUCK)
// ---------------------------------------------------------------------------

describe('late intents', () => {
  // Fixed local times: the crons are read in the process's own time zone.
  const noon = new Date(2026, 10, 9, 12, 0, 0);
  // The suite pins every job to once a year so nothing fires mid-test; these
  // cases need the shipped schedules, which is what the alert reasons about.
  let pinned: string | undefined;
  beforeEach(() => {
    pinned = process.env.REQUEST_EXPIRY_SCHEDULER_CRON;
    process.env.REQUEST_EXPIRY_SCHEDULER_CRON = '15 * * * *';
  });
  afterEach(() => {
    process.env.REQUEST_EXPIRY_SCHEDULER_CRON = pinned;
  });

  async function intentAt(template: 'request-published' | 'showcase-placement-expired', createdAt: Date) {
    const created = await ctx.prisma.notificationLog.create({
      data: {
        ...intentRow({
          template,
          to: 'someone@example.test',
          dedupeKey: `${template}:late-${uniqueSuffix()}`,
          requestId: null,
          userId: null,
          providerId: null,
        }),
        createdAt,
      },
    });
    return created;
  }

  it('flags an hourly-family intent a real tick missed, and not a vitrin intent inside its 12-hour period', async () => {
    await intentAt('request-published', new Date(noon.getTime() - 70 * MINUTE));
    await intentAt('showcase-placement-expired', new Date(noon.getTime() - 6 * 60 * MINUTE));

    const late = await readOverdueIntents(ctx.prisma, noon);

    expect(late).toEqual([
      { job: 'request-expiry', overdue: 1, missedTicks: expect.any(Number), templates: ['request-published'] },
    ]);
  });

  it('flags a vitrin intent once its own job had a tick after it', async () => {
    // 15:20 is the vitrin job's afternoon tick; at 16:00 an intent from 14:00 was missed.
    const afternoon = new Date(2026, 10, 9, 16, 0, 0);
    await intentAt('showcase-placement-expired', new Date(2026, 10, 9, 14, 0, 0));

    const late = await readOverdueIntents(ctx.prisma, afternoon);

    expect(late.map((family) => family.job)).toEqual(['showcase-placement-expiry']);
  });

  it('opens one INTENTS_OVERDUE alert and resolves it when the intent goes out', async () => {
    const intent = await intentAt('request-published', new Date(Date.now() - 2 * 60 * MINUTE));
    const evaluator = ctx.app.get(OpsAlertEvaluator);

    expect(await evaluator.evaluateOnly(new Date())).toBe('EVALUATED');
    const open = await ctx.prisma.opsAlert.findMany({ where: { condition: 'INTENTS_OVERDUE' } });
    expect(open).toHaveLength(1);
    expect(open[0]!.subjectKey).toBe('request-expiry');
    expect(open[0]!.state).toBe('OPEN');
    expect(JSON.stringify(open[0]!.detail)).not.toMatch(/someone|@|dedupe/);

    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { status: NotificationStatus.SENT, sentAt: new Date() },
    });
    expect(await evaluator.evaluateOnly(new Date())).toBe('EVALUATED');
    const after = await ctx.prisma.opsAlert.findFirstOrThrow({ where: { condition: 'INTENTS_OVERDUE' } });
    expect(after.state).toBe('RESOLVED');
  });
});

// ---------------------------------------------------------------------------
// Operator retries: concurrency and the audit trail (K1)
// ---------------------------------------------------------------------------

describe('retry audit', () => {
  it('a double click produces one send, one 409 and one REQUESTED/COMPLETED pair (T-RACE4)', async () => {
    const { log } = await applicationReceipt('RATE_LIMITED');
    const { operator, cookie } = await operatorCookie();

    const statuses = (await Promise.all([retry(log.id, cookie), retry(log.id, cookie)])).map((r) => r.status).sort();

    expect(statuses).toEqual([200, 409]);
    expect(ctx.notifications.submissions).toBe(2);
    const audits = await ctx.prisma.notificationRetryAudit.findMany({ where: { notificationLogId: log.id } });
    expect(audits.map((audit) => audit.phase).sort()).toEqual(['COMPLETED', 'REQUESTED']);
    expect(new Set(audits.map((audit) => audit.retryRunId)).size).toBe(1);
    expect(audits.every((audit) => audit.actorId === operator.id)).toBe(true);
    const requested = audits.find((audit) => audit.phase === 'REQUESTED')!;
    expect(requested.reason).toBe(RETRY_BODY.reason);
    expect(requested.priorErrorCode).toBe('RATE_LIMITED');
    const completed = audits.find((audit) => audit.phase === 'COMPLETED')!;
    expect(completed.outcomeStatus).toBe('SENT');
  });

  it.each([
    ['no reason', {}],
    ['a short reason', { reason: 'kısa' }],
    ['an address', { reason: 'Müşteri ali.veli@example.com adresine tekrar istedi' }],
    ['a phone number', { reason: 'Müşteri 0532 123 45 67 numarasından aradı, tekrar gönder' }],
    ['a reason that is too long', { reason: 'x'.repeat(501) }],
  ])('refuses %s and sends nothing', async (_label, body) => {
    const { log } = await applicationReceipt('RATE_LIMITED');
    const { cookie } = await operatorCookie();

    await retry(log.id, cookie, body).expect(400);

    expect(ctx.notifications.submissions).toBe(1);
    expect(await ctx.prisma.notificationRetryAudit.count()).toBe(0);
  });

  it('is append-only', async () => {
    const { log } = await applicationReceipt('RATE_LIMITED');
    const { cookie } = await operatorCookie();
    await retry(log.id, cookie).expect(200);
    const audit = await ctx.prisma.notificationRetryAudit.findFirstOrThrow();

    await expect(
      ctx.prisma.notificationRetryAudit.update({ where: { id: audit.id }, data: { reason: 'Değiştirilmiş gerekçe metni' } }),
    ).rejects.toThrow();
    await expect(ctx.prisma.notificationRetryAudit.delete({ where: { id: audit.id } })).rejects.toThrow();
  });

  it('is readable with NOTIFICATION_LOGS_READ and carries no address, digest or dedupe key (T-PRIV)', async () => {
    const { provider, log } = await applicationReceipt('PROVIDER_ERROR');
    const { cookie } = await operatorCookie();
    await retry(log.id, cookie).expect(200);
    const stored = await row(log.id);

    const audit = await request(ctx.server).get(`/notification-logs/${log.id}/audit`).set('Cookie', cookie).expect(200);
    const detail = await request(ctx.server).get(`/notification-logs/${log.id}`).set('Cookie', cookie).expect(200);
    const list = await request(ctx.server)
      .get('/notification-logs?certainty=UNCERTAIN')
      .set('Cookie', cookie)
      .expect(200);

    expect(audit.body.items.map((item: { action: string }) => item.action).sort()).toEqual([
      'RETRY_COMPLETED',
      'RETRY_REQUESTED',
    ]);
    for (const body of [audit.body, detail.body, list.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(provider.email!);
      expect(text).not.toContain(stored.payloadDigest!);
      expect(text).not.toContain(stored.dedupeKey!);
    }
    expect(detail.body.hasPayloadDigest).toBe(true);

    await request(ctx.server).get(`/notification-logs/${log.id}/audit`).expect(401);
  });
});

// ---------------------------------------------------------------------------
// The certainty filter and the certainty function agree
// ---------------------------------------------------------------------------

describe('certainty filter', () => {
  it('returns exactly the rows deliveryCertainty puts in each class', async () => {
    const codes = [...NOTIFICATION_ERROR_CODES, null];
    for (const code of codes) {
      for (const evidence of [null, new Date()]) {
        await ctx.prisma.notificationLog.create({
          data: {
            channel: NotificationChannel.EMAIL,
            template: 'provider-application-received',
            maskedRecipient: 'a***@example.test',
            status: NotificationStatus.FAILED,
            errorCode: code,
            firstSubmittedAt: evidence,
          },
        });
      }
    }
    const service = ctx.app.get(NotificationLogService);
    const all = await ctx.prisma.notificationLog.findMany();

    for (const certainty of ['NOT_SENT', 'UNCERTAIN', 'PROBABLY_DELIVERED'] as const) {
      const listed = await service.listNotificationLogs({ certainty, pageSize: 200 });
      const expected = all.filter((candidate) => deliveryCertainty(candidate) === certainty).map((c) => c.id).sort();
      expect(listed.items.map((item) => item.id).sort()).toEqual(expected);
    }
  });
});


// ---------------------------------------------------------------------------
// Independent review fixes
// ---------------------------------------------------------------------------

describe('uncertainty is sticky', () => {
  it('a certain refusal on the repeat does not make a possibly-delivered row unsent', async () => {
    const { log } = await applicationReceipt('TIMEOUT');
    const { cookie } = await operatorCookie();

    // The repeat is refused by the provider's rate limit before it is looked up.
    ctx.notifications.failNextWith = providerFailure('RATE_LIMITED');
    const repeated = await retry(log.id, cookie).expect(200);
    expect(repeated.body.errorCode).toBe('RATE_LIMITED');
    expect(repeated.body.deliveryCertainty).toBe('UNCERTAIN');

    // Days later the window has passed: still refused, never re-sent freely.
    await ctx.prisma.notificationLog.update({
      where: { id: log.id },
      data: { firstSubmittedAt: new Date(Date.now() - SAFE_IDEMPOTENCY_WINDOW_MS - MINUTE) },
    });
    const submissions = ctx.notifications.submissions;
    await retry(log.id, cookie).expect(400);
    expect(ctx.notifications.submissions).toBe(submissions);
  });

  it('a source that went away on the repeat keeps the row uncertain', async () => {
    const { provider, log } = await applicationReceipt('PROVIDER_ERROR');
    // The address it was for is no longer the provider's: the message cannot
    // be rebuilt for the recorded recipient.
    await ctx.prisma.providerProfile.update({
      where: { id: provider.id },
      data: { email: `zz-other-${uniqueSuffix()}@elsewhere.test` },
    });
    const { cookie } = await operatorCookie();

    const response = await retry(log.id, cookie).expect(200);

    expect(response.body.errorCode).toBe('SOURCE_UNAVAILABLE');
    expect(response.body.deliveryCertainty).toBe('UNCERTAIN');
  });
});

describe('acknowledging uncertainty', () => {
  it('refuses an uncertain retry that was not acknowledged, and sends nothing', async () => {
    const { log } = await applicationReceipt('PROVIDER_ERROR');
    const { cookie } = await operatorCookie();

    const refused = await retry(log.id, cookie, RETRY_BODY).expect(400);

    expect(JSON.stringify(refused.body)).toMatch(/onaylamanız gerekir/);
    expect(ctx.notifications.submissions).toBe(1);
    expect(await ctx.prisma.notificationRetryAudit.count()).toBe(0);
  });

  it('does not ask a certainly-unsent row to be acknowledged', async () => {
    const { log } = await applicationReceipt('RATE_LIMITED');
    const { cookie } = await operatorCookie();

    expect((await retry(log.id, cookie, RETRY_BODY).expect(200)).body.status).toBe('SENT');
  });
});

describe('failures before the gate', () => {
  it('an unplaceable error raised before anything left is certainly not sent', async () => {
    const provider = await createProviderProfile(ctx.prisma, {
      status: ProviderStatus.PENDING_REVIEW,
      email: `applicant-${uniqueSuffix()}@example.test`,
    });
    ctx.notifications.beforeGate = async () => {
      throw new Error('rendering bug, no class');
    };

    await mail.sendProviderApplicationReceived(provider.id);

    const stored = await ctx.prisma.notificationLog.findFirstOrThrow({ where: { providerId: provider.id } });
    expect(stored.errorCode).toBe('ATTEMPT_NOT_SUBMITTED');
    expect(stored.firstSubmittedAt).toBeNull();
    expect(deliveryCertainty(stored)).toBe('NOT_SENT');
  });
});

describe('review nits', () => {
  it('counts the reason in characters, like the database (no 500 for emoji)', async () => {
    const { log } = await applicationReceipt('RATE_LIMITED');
    const { cookie } = await operatorCookie();

    await retry(log.id, cookie, { reason: '😀😀😀😀😀😀abc' }).expect(400);
    expect(ctx.notifications.submissions).toBe(1);
  });

  it('keeps a status filter beside the certainty filter', async () => {
    await applicationReceipt('RATE_LIMITED');
    const service = ctx.app.get(NotificationLogService);

    expect((await service.listNotificationLogs({ status: NotificationStatus.SENT, certainty: 'NOT_SENT' })).total).toBe(0);
    expect((await service.listNotificationLogs({ status: NotificationStatus.FAILED, certainty: 'NOT_SENT' })).total).toBe(1);
  });

  it('finds the latest due tick for any cadence', () => {
    const now = new Date(2026, 10, 9, 12, 0, 30);
    const every = (cron: string) => lastDueTick(cron, now);

    expect(every('* * * * *')).toEqual(new Date(2026, 10, 9, 11, 55, 0));
    expect(every('*/5 * * * *')).toEqual(new Date(2026, 10, 9, 11, 55, 0));
    expect(every('15 * * * *')).toEqual(new Date(2026, 10, 9, 11, 15, 0));
    expect(every('20 3,15 * * *')).toEqual(new Date(2026, 10, 9, 3, 20, 0));
    expect(every('0 0 1 1 *')).toBeNull();
  });
});
