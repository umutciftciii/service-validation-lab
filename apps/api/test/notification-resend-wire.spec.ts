import { NotificationStatus, ProviderStatus, UserRole } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotificationRetryService } from '../src/modules/notification-logs/notification-retry.service';
import { NotificationStuckRecoveryService } from '../src/modules/notification-logs/notification-stuck-recovery.service';
import { EmailBrandingService } from '../src/modules/notifications/email-branding.service';
import {
  NotificationDispatcher,
  notificationIdempotencyKey,
  SAFE_IDEMPOTENCY_WINDOW_MS,
} from '../src/modules/notifications/notification-dispatcher.service';
import { deliveryCertainty } from '../src/modules/notifications/notification-errors';
import { deliverPendingIntents } from '../src/modules/notifications/notification-intents';
import { notificationPayloadDigest } from '../src/modules/notifications/notification.port';
import { REQUEST_PUBLISH_TEMPLATES, RequestPublishOutbox } from '../src/modules/notifications/request-publish-outbox.service';
import {
  ResendFetch,
  ResendNotificationAdapter,
  ResendResponse,
} from '../src/modules/notifications/resend-notification.adapter';
import { SmsPort } from '../src/modules/notifications/sms.port';
import { TransactionalMailService } from '../src/modules/notifications/transactional-mail.service';
import { Logger } from '@nestjs/common';
import {
  createApprovedRequest,
  createCategory,
  createDiscoverableProvider,
  createProviderProfile,
  createTestApp,
  createUser,
  resetDatabase,
  uniqueSuffix,
  type TestContext,
} from './harness';

/**
 * G11-A merge-gate verification, independent of the recording test port.
 *
 * Every "instance" below is the production send path end to end — the real
 * ResendNotificationAdapter rendering the real HTML, the real dispatcher and
 * its pre-send gate, the real retry service — writing to the real test
 * database. Only `fetch` is replaced, by a stand-in that records each request
 * the adapter would have put on the wire and answers as the scenario says.
 * Nothing reaches Resend.
 *
 * Two instances sharing one database model two API processes; an instance
 * whose request never returns models a process that died mid-send.
 */

let ctx: TestContext;
const MINUTE = 60_000;

type WireCall = { idempotencyKey: string | undefined; body: string; digest: string };

const brandingStub = {
  resolve: async () => ({
    complete: true as const,
    branding: {
      supportEmail: 'destek@ornek-sirket.example',
      companyName: 'Örnek Şirket A.Ş.',
      companyAddress: null,
      logoUrl: 'https://app.example.test/brand/logo-email.png',
    },
  }),
} as unknown as EmailBrandingService;

type Answer = (() => ResendResponse | Promise<ResendResponse>) | typeof DIE_BEFORE_WIRE;

/**
 * The process dies after the gate stamped the row and before a single byte
 * leaves: the adapter reaches its HTTP client, which never runs and records
 * nothing.
 */
const DIE_BEFORE_WIRE = Symbol('die-before-wire');

const incompleteBranding = {
  resolve: async () => ({ complete: false as const, issues: ['LEGAL_NAME_MISSING'] }),
} as unknown as EmailBrandingService;

/** One API process on the production send path, with a scripted provider. */
function instance(options: { branding?: EmailBrandingService } = {}) {
  const calls: WireCall[] = [];
  const answers: Answer[] = [];
  const fetchImpl: ResendFetch = async (_input, init) => {
    if (answers[0] === DIE_BEFORE_WIRE) {
      answers.shift();
      return never();
    }
    calls.push({
      idempotencyKey: init.headers['idempotency-key'],
      body: init.body,
      digest: notificationPayloadDigest(init.body),
    });
    const answer = answers.shift() ?? (() => ok());
    if (answer === DIE_BEFORE_WIRE) return never();
    return answer();
  };
  const dispatcher = new NotificationDispatcher(
    ctx.prisma,
    new ResendNotificationAdapter(options.branding ?? brandingStub, fetchImpl),
    ctx.app.get(SmsPort),
  );
  const mail = new TransactionalMailService(ctx.prisma, dispatcher);
  const retries = new NotificationRetryService(ctx.prisma, dispatcher, mail);
  return {
    calls,
    /** Queue the provider's next answers, in order. Default: 200. */
    answer: (...next: Answer[]) => answers.push(...next),
    dispatcher,
    mail,
    retries,
  };
}

function ok(): ResendResponse {
  return { ok: true, status: 200, json: async () => ({ id: `re_msg_${uniqueSuffix()}` }) };
}

function status(code: number, body: unknown = { name: 'application_error', message: 'x' }): ResendResponse {
  const text = JSON.stringify(body);
  return { ok: false, status: code, json: async () => JSON.parse(text), text: async () => text };
}

/** A request that never comes back: the process died while it was in flight. */
function never(): Promise<ResendResponse> {
  return new Promise<ResendResponse>(() => undefined);
}

function abort(): never {
  throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
}

let env: Record<string, string | undefined>;

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await resetDatabase(ctx.prisma);
  env = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    WEB_APP_URL: process.env.WEB_APP_URL,
    WEB_ORIGIN: process.env.WEB_ORIGIN,
    NEXT_PUBLIC_WEB_URL: process.env.NEXT_PUBLIC_WEB_URL,
    EMAIL_ASSET_BASE_URL: process.env.EMAIL_ASSET_BASE_URL,
  };
  process.env.RESEND_API_KEY = 're_TESTKEY_not_a_real_credential';
  process.env.EMAIL_FROM = 'Taktick <noreply@notify.taktick.com.tr>';
  process.env.WEB_APP_URL = 'https://app.example.test';
  delete process.env.WEB_ORIGIN;
  delete process.env.NEXT_PUBLIC_WEB_URL;
  delete process.env.EMAIL_ASSET_BASE_URL;
});

afterEach(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function operator() {
  return createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
}

const REASON = 'Destek talebi üzerine yeniden gönderim (doğrulama)';

/** An inline, reproducible message sent through `from`. Returns its row. */
async function receipt(from: ReturnType<typeof instance>) {
  const provider = await createProviderProfile(ctx.prisma, {
    status: ProviderStatus.PENDING_REVIEW,
    email: `applicant-${uniqueSuffix()}@example.test`,
  });
  const sending = from.mail.sendProviderApplicationReceived(provider.id);
  return { provider, sending };
}

async function rowOf(providerId: string) {
  return ctx.prisma.notificationLog.findFirstOrThrow({ where: { providerId } });
}

async function settle(sending: Promise<unknown>) {
  await sending;
}

/** Waits until a row for `providerId` exists in the given state. */
async function waitFor(providerId: string, predicate: (row: Awaited<ReturnType<typeof rowOf>>) => boolean) {
  for (let i = 0; i < 200; i += 1) {
    const row = await ctx.prisma.notificationLog.findFirst({ where: { providerId } });
    if (row && predicate(row)) return row;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('row never reached the expected state');
}

// ---------------------------------------------------------------------------
// 3 — digest written, process dies before the HTTP request
// ---------------------------------------------------------------------------

describe('crash after the digest is written, before the HTTP request', () => {
  it('leaves evidence, is settled as uncertain, and a new process repeats the identical request once', async () => {
    const dead = instance();
    dead.answer(DIE_BEFORE_WIRE);
    const { provider, sending } = await receipt(dead);
    void sending;

    const stamped = await waitFor(provider.id, (row) => row.firstSubmittedAt !== null);
    expect(stamped.status).toBe(NotificationStatus.PENDING);
    expect(stamped.payloadDigest).toMatch(/^v1:[0-9a-f]{64}$/);
    // Nothing reached the wire.
    expect(dead.calls).toHaveLength(0);

    const recovery = ctx.app.get(NotificationStuckRecoveryService);
    const result = await recovery.recover(new Date(Date.now() + 16 * MINUTE));
    expect(result.abandoned).toBe(1);

    const settled = await rowOf(provider.id);
    expect(settled.errorCode).toBe('ATTEMPT_ABANDONED');
    expect(deliveryCertainty(settled)).toBe('UNCERTAIN');
    expect(settled.deliveryUncertainSince).not.toBeNull();

    // A second process retries: refused without acknowledgement, sent with it.
    const live = instance();
    const actor = await operator();
    await expect(live.retries.retryNotification(settled.id, actor, REASON)).rejects.toThrow(/onaylamanız/);
    expect(live.calls).toHaveLength(0);

    const after = await live.retries.retryNotification(settled.id, actor, REASON, { acknowledgeUncertain: true });

    expect(after.status).toBe('SENT');
    expect(live.calls).toHaveLength(1);
    expect(live.calls[0]!.idempotencyKey).toBe(notificationIdempotencyKey(settled.id));
    // The repeat is byte-identical to what the dead process was cleared to send.
    expect(live.calls[0]!.digest).toBe(stamped.payloadDigest);
  });
});

// ---------------------------------------------------------------------------
// 4 — provider answers: never a false SENT, never an unsafe retry
// ---------------------------------------------------------------------------

describe('provider answers on the wire', () => {
  const cases: Array<{
    name: string;
    answer: Answer;
    code: string;
    certainty: 'NOT_SENT' | 'UNCERTAIN' | 'PROBABLY_DELIVERED';
  }> = [
    {
      name: '409 invalid_idempotent_request',
      answer: () => status(409, { name: 'invalid_idempotent_request', message: 'x' }),
      code: 'IDEMPOTENCY_CONFLICT',
      certainty: 'PROBABLY_DELIVERED',
    },
    {
      name: '409 concurrent_idempotent_requests',
      answer: () => status(409, { name: 'concurrent_idempotent_requests', message: 'x' }),
      code: 'IDEMPOTENCY_IN_PROGRESS',
      certainty: 'UNCERTAIN',
    },
    { name: '409 with an unknown name', answer: () => status(409, { name: 'resource_locked' }), code: 'IDEMPOTENCY_CONFLICT', certainty: 'PROBABLY_DELIVERED' },
    { name: 'client timeout', answer: abort, code: 'TIMEOUT', certainty: 'UNCERTAIN' },
    { name: '504', answer: () => status(504), code: 'TIMEOUT', certainty: 'UNCERTAIN' },
    { name: '429', answer: () => status(429, { name: 'rate_limit_exceeded' }), code: 'RATE_LIMITED', certainty: 'NOT_SENT' },
    { name: '500', answer: () => status(500), code: 'PROVIDER_ERROR', certainty: 'UNCERTAIN' },
    { name: '503', answer: () => status(503, { name: 'service_unavailable' }), code: 'PROVIDER_ERROR', certainty: 'UNCERTAIN' },
  ];

  for (const testCase of cases) {
    it(`${testCase.name}: ${testCase.code}, never SENT, and only a safe repeat`, async () => {
      const api = instance();
      api.answer(testCase.answer);
      const { provider, sending } = await receipt(api);
      await settle(sending);

      const failed = await rowOf(provider.id);
      expect(failed.status).toBe(NotificationStatus.FAILED);
      expect(failed.sentAt).toBeNull();
      expect(failed.providerMessageId).toBeNull();
      expect(failed.errorCode).toBe(testCase.code);
      expect(deliveryCertainty(failed)).toBe(testCase.certainty);

      const actor = await operator();
      const first = api.calls[0]!;

      if (testCase.certainty === 'PROBABLY_DELIVERED') {
        await expect(
          api.retries.retryNotification(failed.id, actor, REASON, { acknowledgeUncertain: true }),
        ).rejects.toThrow();
        expect(api.calls).toHaveLength(1);
        return;
      }

      if (testCase.certainty === 'UNCERTAIN') {
        await expect(api.retries.retryNotification(failed.id, actor, REASON)).rejects.toThrow(/onaylamanız/);
        expect(api.calls).toHaveLength(1);

        // Past the window: refused even when acknowledged.
        await ctx.prisma.notificationLog.update({
          where: { id: failed.id },
          data: { firstSubmittedAt: new Date(Date.now() - SAFE_IDEMPOTENCY_WINDOW_MS - MINUTE) },
        });
        await expect(
          api.retries.retryNotification(failed.id, actor, REASON, { acknowledgeUncertain: true }),
        ).rejects.toThrow(/23 saat/);
        expect(api.calls).toHaveLength(1);
        await ctx.prisma.notificationLog.update({
          where: { id: failed.id },
          data: { firstSubmittedAt: failed.firstSubmittedAt },
        });
      }

      // Inside the window (or certainly unsent): the repeat is the same
      // request under the same key — the provider either answers from its
      // cache or sends it for the first time.
      const after = await api.retries.retryNotification(failed.id, actor, REASON, { acknowledgeUncertain: true });
      expect(after.status).toBe('SENT');
      expect(api.calls).toHaveLength(2);
      expect(api.calls[1]!.idempotencyKey).toBe(first.idempotencyKey);
      expect(api.calls[1]!.body).toBe(first.body);
    });
  }

  it('an uncertain row stays uncertain when its repeat is refused with 429', async () => {
    const api = instance();
    api.answer(abort);
    const { provider, sending } = await receipt(api);
    await settle(sending);
    const actor = await operator();

    api.answer(() => status(429, { name: 'rate_limit_exceeded' }));
    const repeated = await api.retries.retryNotification((await rowOf(provider.id)).id, actor, REASON, {
      acknowledgeUncertain: true,
    });

    expect(repeated.errorCode).toBe('RATE_LIMITED');
    expect(repeated.deliveryCertainty).toBe('UNCERTAIN');
    expect(repeated.retryWindowEndsAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5 — races between workers, the recovery job and manual retries
// ---------------------------------------------------------------------------

async function publishedIntent() {
  const category = await createCategory(ctx.prisma, `Klima ${uniqueSuffix()}`, { offerCreditCost: 2 });
  const serviceRequest = await createApprovedRequest(ctx.prisma, { categoryId: category.id });
  await createDiscoverableProvider(ctx.prisma, { categoryId: category.id });
  const outbox = ctx.app.get(RequestPublishOutbox);
  await ctx.prisma.$transaction((tx) => outbox.enqueue(tx, serviceRequest.id, new Date()));
  await ctx.prisma.notificationLog.updateMany({
    where: { template: 'request-published' },
    data: { status: NotificationStatus.SENT, sentAt: new Date() },
  });
  return ctx.prisma.notificationLog.findFirstOrThrow({ where: { template: 'request-available' } });
}

function sweep(api: ReturnType<typeof instance>) {
  return deliverPendingIntents({
    prisma: ctx.prisma,
    dispatcher: api.dispatcher,
    mail: api.mail,
    logger: new Logger('Sweep'),
    templates: REQUEST_PUBLISH_TEMPLATES,
    limit: 200,
    label: 'race',
  });
}

describe('rows the migration backfilled', () => {
  it('a pre-G11-A PENDING outbox row is never re-sent: no digest proves the repeat', async () => {
    const intent = await publishedIntent();
    // The backfill's shape: submitted at its last claim, uncertain, no digest.
    const claimedAt = new Date(Date.now() - 16 * MINUTE);
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { attemptCount: 1, lastAttemptAt: claimedAt, firstSubmittedAt: claimedAt, deliveryUncertainSince: claimedAt },
    });
    const api = instance();

    await sweep(api);

    expect(api.calls).toHaveLength(0);
    const after = await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: intent.id } });
    expect(after.status).toBe('FAILED');
    expect(after.errorCode).toBe('ATTEMPT_ABANDONED');
    expect(deliveryCertainty(after)).toBe('UNCERTAIN');
  });
});

describe('races', () => {
  it('two workers sweeping one intent put exactly one request on the wire', async () => {
    const intent = await publishedIntent();
    const a = instance();
    const b = instance();

    await Promise.all([sweep(a), sweep(b), sweep(a), sweep(b)]);

    expect(a.calls.length + b.calls.length).toBe(1);
    expect((await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: intent.id } })).status).toBe('SENT');
  });

  it('a worker frozen in flight, the recovery job and a manual retry: every request carries the same key and bytes', async () => {
    const frozen = instance();
    let wake!: () => void;
    frozen.answer(
      () =>
        new Promise<ResendResponse>((resolve) => {
          wake = () => resolve(ok());
        }),
    );
    const { provider, sending } = await receipt(frozen);
    const stuck = await waitFor(provider.id, (row) => row.firstSubmittedAt !== null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(frozen.calls).toHaveLength(1);

    // While the attempt is in flight the row is PENDING: an operator on
    // another instance is refused, and nothing is sent.
    const live = instance();
    const actor = await operator();
    await expect(
      live.retries.retryNotification(stuck.id, actor, REASON, { acknowledgeUncertain: true }),
    ).rejects.toMatchObject({ status: 409 });
    expect(live.calls).toHaveLength(0);

    // Two recovery jobs at once settle it exactly once.
    const recovery = ctx.app.get(NotificationStuckRecoveryService);
    const later = new Date(Date.now() + 16 * MINUTE);
    const [j1, j2] = await Promise.all([recovery.recover(later), recovery.recover(later)]);
    expect(j1.abandoned + j2.abandoned).toBe(1);

    // Settled uncertain by the job; now the operator retries.
    const settled = await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: stuck.id } });
    expect(settled.errorCode).toBe('ATTEMPT_ABANDONED');
    const retried = await live.retries.retryNotification(stuck.id, actor, REASON, { acknowledgeUncertain: true });
    expect(retried.status).toBe('SENT');

    // The frozen worker wakes up: the provider had accepted its request.
    wake();
    await sending;

    const all = [...frozen.calls, ...live.calls];
    expect(all).toHaveLength(2);
    expect(new Set(all.map((call) => call.idempotencyKey))).toEqual(new Set([notificationIdempotencyKey(stuck.id)]));
    expect(new Set(all.map((call) => call.body)).size).toBe(1);
    expect((await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: stuck.id } })).status).toBe('SENT');
    expect(await ctx.prisma.notificationLog.count({ where: { providerId: provider.id } })).toBe(1);
  });

  it('two operators on two instances retrying at once produce one request', async () => {
    const api = instance();
    api.answer(() => status(429, { name: 'rate_limit_exceeded' }));
    const { provider, sending } = await receipt(api);
    await settle(sending);
    const failed = await rowOf(provider.id);
    const a = instance();
    const b = instance();
    const [alice, bob] = [await operator(), await operator()];

    const outcomes = await Promise.allSettled([
      a.retries.retryNotification(failed.id, alice, REASON),
      b.retries.retryNotification(failed.id, bob, REASON),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(a.calls.length + b.calls.length).toBe(1);
    const audits = await ctx.prisma.notificationRetryAudit.findMany({ where: { notificationLogId: failed.id } });
    expect(audits.map((audit) => audit.phase).sort()).toEqual(['COMPLETED', 'REQUESTED']);
  });

  it('two recovery jobs and a sweep on the same expired outbox row settle it once and send nothing', async () => {
    const intent = await publishedIntent();
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { attemptCount: 5, lastAttemptAt: new Date(Date.now() - 16 * MINUTE) },
    });
    const api = instance();
    const recovery = ctx.app.get(NotificationStuckRecoveryService);

    // The sweep alone, first: the attempt budget is spent, so it claims nothing.
    expect((await sweep(api)).claimed).toBe(0);
    expect(api.calls).toHaveLength(0);

    const [one, two] = await Promise.all([recovery.recover(), recovery.recover(), sweep(api)]);

    expect(one.notSubmitted + two.notSubmitted).toBe(1);
    expect(api.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Final review fixes
// ---------------------------------------------------------------------------

describe('a re-claimed submission refused before the gate', () => {
  it('stays uncertain, needs acknowledgement, and is never re-sent after the window', async () => {
    const intent = await publishedIntent();
    // A first owner passes the gate and dies before the request leaves.
    const dead = instance();
    dead.answer(DIE_BEFORE_WIRE);
    void sweep(dead);
    await (async () => {
      for (let i = 0; i < 200; i += 1) {
        const row = await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: intent.id } });
        if (row.firstSubmittedAt) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('gate never passed');
    })();

    // The lease runs out; a second owner re-claims it and is refused locally.
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { lastAttemptAt: new Date(Date.now() - 16 * MINUTE) },
    });
    const broken = instance({ branding: incompleteBranding });
    await sweep(broken);
    expect(broken.calls).toHaveLength(0);

    const refused = await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: intent.id } });
    expect(refused.errorCode).toBe('EMAIL_BRANDING_INCOMPLETE');
    expect(refused.deliveryUncertainSince).not.toBeNull();
    expect(deliveryCertainty(refused)).toBe('UNCERTAIN');

    // Days later an operator tries: refused without acknowledgement, and
    // refused with it once the window has passed.
    const live = instance();
    const actor = await operator();
    await expect(live.retries.retryNotification(intent.id, actor, REASON)).rejects.toThrow(/onaylamanız/);
    await ctx.prisma.notificationLog.update({
      where: { id: intent.id },
      data: { firstSubmittedAt: new Date(Date.now() - SAFE_IDEMPOTENCY_WINDOW_MS - MINUTE) },
    });
    await expect(
      live.retries.retryNotification(intent.id, actor, REASON, { acknowledgeUncertain: true }),
    ).rejects.toThrow(/23 saat/);
    expect(live.calls).toHaveLength(0);
  });
});

describe('legacy rows with no claim time', () => {
  it('an inline PENDING row written before lastAttemptAt existed is still settled', async () => {
    const legacy = await ctx.prisma.notificationLog.create({
      data: {
        channel: 'EMAIL',
        template: 'provider-application-received',
        maskedRecipient: 'a***@example.test',
        status: NotificationStatus.PENDING,
        attemptCount: 1,
        lastAttemptAt: null,
        createdAt: new Date(Date.now() - 30 * MINUTE),
        // The migration backfill's shape.
        firstSubmittedAt: new Date(Date.now() - 30 * MINUTE),
        deliveryUncertainSince: new Date(Date.now() - 30 * MINUTE),
      },
    });

    const result = await ctx.app.get(NotificationStuckRecoveryService).recover();

    expect(result.abandoned).toBe(1);
    const settled = await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(settled.errorCode).toBe('ATTEMPT_ABANDONED');
    expect(deliveryCertainty(settled)).toBe('UNCERTAIN');
  });
});
