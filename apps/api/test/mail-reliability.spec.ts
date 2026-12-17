import { NotificationStatus, type Prisma, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_RETRY_DELAYS_MS,
  AUTO_RETRY_MAX_AGE_MS,
  NotificationDeliveryService,
} from '../src/modules/notification-logs/notification-delivery.service';
import { CriticalMailOutbox, enqueueMatchNotices } from '../src/modules/notifications/critical-mail-outbox.service';
import { NotificationDispatcher, notificationIdempotencyKey } from '../src/modules/notifications/notification-dispatcher.service';
import type { NotificationErrorCode } from '../src/modules/notifications/notification-errors';
import { TransactionalMailService } from '../src/modules/notifications/transactional-mail.service';
import {
  createApprovedRequest,
  createCategory,
  createDiscoverableProvider,
  createTestApp,
  createUser,
  grantCredits,
  loginAs,
  offerPayload,
  resetDatabase,
  type TestContext,
} from './harness';

/**
 * MAIL-RELIABILITY-001 — a message that is owed goes out, once.
 *
 * The transport is the recording test port; it calls the dispatcher's pre-send
 * gate exactly as the Resend adapter does. Nothing reaches a real provider.
 */
let ctx: TestContext;
let job: NotificationDeliveryService;
let contactSharing: string | undefined;

const MINUTE = 60_000;

beforeAll(async () => {
  // An acceptance here needs no disclosure step; that has specs of its own.
  contactSharing = process.env.CONTACT_SHARING_ENABLED;
  process.env.CONTACT_SHARING_ENABLED = 'false';
  ctx = await createTestApp();
  job = ctx.app.get(NotificationDeliveryService);
});

afterAll(async () => {
  if (contactSharing === undefined) delete process.env.CONTACT_SHARING_ENABLED;
  else process.env.CONTACT_SHARING_ENABLED = contactSharing;
  await ctx.app.close();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase(ctx.prisma);
  ctx.notifications.clear();
});

function failure(errorCode: NotificationErrorCode): Error {
  return Object.assign(new Error(`provider failure (${errorCode})`), { errorCode });
}

/** A process that stops right after the commit: what it was about to send stays owed. */
function stopAfterCommit() {
  return vi.spyOn(ctx.app.get(CriticalMailOutbox), 'deliverNow').mockResolvedValue(undefined);
}

async function marketplace() {
  const category = await createCategory(ctx.prisma, 'Klima', { offerCreditCost: 1 });
  const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
  const serviceRequest = await createApprovedRequest(ctx.prisma, { categoryId: category.id, customerId: customer.id });
  const bidder = async () => {
    const owner = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
    const provider = await createDiscoverableProvider(ctx.prisma, { userId: owner.id, categoryId: category.id });
    await grantCredits(ctx.prisma, provider.id, 5);
    const offer = await request(ctx.server)
      .post(`/providers/${provider.id}/requests/${serviceRequest.id}/offers`)
      .set('Cookie', await loginAs(ctx.prisma, owner.id))
      .send(offerPayload())
      .expect(201);
    return { provider, offerId: offer.body.id as string };
  };
  const accept = async (offerId: string) =>
    request(ctx.server)
      .post(`/service-requests/${serviceRequest.id}/offers/${offerId}/action`)
      .set('Cookie', await loginAs(ctx.prisma, customer.id))
      .send({ action: 'ACCEPT' });
  return { serviceRequest, bidder, accept };
}

function log(template: string) {
  return ctx.prisma.notificationLog.findFirstOrThrow({ where: { template } });
}

/** One received-offer mail whose first attempt ended with `code`. */
async function failedOfferMail(code: NotificationErrorCode) {
  const market = await marketplace();
  ctx.notifications.failNextWith = failure(code);
  const { provider, offerId } = await market.bidder();
  const row = await log('offer-received');
  expect(row).toMatchObject({ status: NotificationStatus.FAILED, errorCode: code, attemptCount: 1 });
  return { ...market, provider, offerId, row };
}

const later = (ms: number) => ({ now: new Date(Date.now() + ms) });

describe('a message is owed exactly when the work behind it commits', () => {
  it('sends both sides of a match, and the offer not chosen, after a process stopped at the commit', async () => {
    const market = await marketplace();
    const winner = await market.bidder();
    await market.bidder();
    ctx.notifications.clear();

    const stopped = stopAfterCommit();
    expect((await market.accept(winner.offerId)).status).toBe(201);
    stopped.mockRestore();

    const templates = ['match-customer', 'offer-accepted', 'offer-not-selected'] as const;
    expect(ctx.notifications.sent).toHaveLength(0);
    for (const template of templates) {
      expect(await log(template)).toMatchObject({ status: NotificationStatus.PENDING, attemptCount: 0 });
    }

    expect(await job.run()).toMatchObject({ sent: 3, failed: 0 });
    for (const template of templates) {
      expect(ctx.notifications.ofTemplate(template)).toHaveLength(1);
      expect(await log(template)).toMatchObject({ status: NotificationStatus.SENT, attemptCount: 1 });
    }

    expect(await job.run()).toMatchObject({ sent: 0, retried: 0 });
    expect(ctx.notifications.sent).toHaveLength(3);
  });

  it('owes nothing when the transaction rolls back', async () => {
    const market = await marketplace();
    const { offerId } = await market.bidder();
    await market.accept(offerId);
    await ctx.prisma.notificationLog.deleteMany({});

    await expect(
      ctx.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        expect(await enqueueMatchNotices(tx, offerId)).toHaveLength(2);
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await ctx.prisma.notificationLog.count()).toBe(0);
  });

  it('does not mail a transition twice when two runs meet', async () => {
    const market = await marketplace();
    const stopped = stopAfterCommit();
    await market.bidder();
    stopped.mockRestore();

    await Promise.all([job.run(), job.run(), job.run()]);
    expect(ctx.notifications.submitted).toHaveLength(1);
  });
});

describe('a failure that passes on its own is repeated', () => {
  it('waits, then repeats the same row under the same idempotency key', async () => {
    const { row } = await failedOfferMail('RATE_LIMITED');

    expect(await job.run(later(4 * MINUTE))).toMatchObject({ retried: 0 });
    expect(await job.run(later(6 * MINUTE))).toMatchObject({ retried: 1, recovered: 1 });

    expect(await log('offer-received')).toMatchObject({
      id: row.id,
      status: NotificationStatus.SENT,
      attemptCount: 2,
      errorCode: null,
    });
    expect(ctx.notifications.submitted.map((message) => message.idempotencyKey)).toEqual([
      notificationIdempotencyKey(row.id),
      notificationIdempotencyKey(row.id),
    ]);
    expect(await job.run(later(60 * MINUTE))).toMatchObject({ retried: 0 });
  });

  it('keeps to its schedule and stops after the last attempt', async () => {
    const { row } = await failedOfferMail('RATE_LIMITED');
    const failedAt = new Date();
    const settle = (attemptCount: number) =>
      ctx.prisma.notificationLog.update({
        where: { id: row.id },
        data: { status: NotificationStatus.FAILED, errorCode: 'RATE_LIMITED', attemptCount, failedAt, sentAt: null },
      });

    for (const [index, delay] of AUTO_RETRY_DELAYS_MS.entries()) {
      await settle(index + 1);
      expect((await job.run({ now: new Date(failedAt.getTime() + delay - 1) })).retried).toBe(0);
      expect((await job.run({ now: new Date(failedAt.getTime() + delay) })).retried).toBe(1);
    }

    await settle(AUTO_RETRY_DELAYS_MS.length + 1);
    expect((await job.run(later(23 * 60 * MINUTE))).retried).toBe(0);
    // The whole schedule ends before a repeat of an uncertain attempt would be unsafe.
    expect(AUTO_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)).toBeLessThan(23 * 60 * MINUTE);
  });

  it.each([
    'INVALID_RECIPIENT',
    'REJECTED',
    'EMAIL_BRANDING_INCOMPLETE',
    'SOURCE_UNAVAILABLE',
    'RECIPIENT_RELEASED',
    'IDEMPOTENCY_CONFLICT',
    'PAYLOAD_CHANGED',
    'UNKNOWN',
  ] as const)('leaves %s to an operator', async (errorCode) => {
    const { row } = await failedOfferMail('RATE_LIMITED');
    await ctx.prisma.notificationLog.update({ where: { id: row.id }, data: { errorCode } });
    expect(await job.run(later(60 * MINUTE))).toMatchObject({ retried: 0 });
  });

  it('leaves a day-old failure to an operator', async () => {
    const { row } = await failedOfferMail('RATE_LIMITED');
    await ctx.prisma.notificationLog.update({
      where: { id: row.id },
      data: { createdAt: new Date(Date.now() - AUTO_RETRY_MAX_AGE_MS) },
    });
    expect(await job.run(later(6 * MINUTE))).toMatchObject({ retried: 0 });
  });

  it('repeats an uncertain attempt when the message is the same one', async () => {
    const { row } = await failedOfferMail('PROVIDER_ERROR');
    expect(await job.run(later(6 * MINUTE))).toMatchObject({ retried: 1, recovered: 1 });
    expect(new Set(ctx.notifications.submitted.map((message) => message.idempotencyKey))).toEqual(
      new Set([notificationIdempotencyKey(row.id)]),
    );
  });

  it('never repeats an uncertain attempt with different words', async () => {
    const { offerId } = await failedOfferMail('PROVIDER_ERROR');
    await ctx.prisma.offer.update({ where: { id: offerId }, data: { priceAmount: 999_900 } });

    expect(await job.run(later(6 * MINUTE))).toMatchObject({ retried: 1, recovered: 0 });
    expect(ctx.notifications.submitted).toHaveLength(1);
    expect(await log('offer-received')).toMatchObject({ status: NotificationStatus.FAILED, errorCode: 'PAYLOAD_CHANGED' });
    expect(await job.run(later(60 * MINUTE))).toMatchObject({ retried: 0 });
  });

  it('stops spending attempts while the provider refuses everybody', async () => {
    const market = await marketplace();
    const stopped = stopAfterCommit();
    await market.bidder();
    await market.bidder();
    stopped.mockRestore();

    ctx.notifications.failNextWith = failure('RATE_LIMITED');
    expect(await job.run()).toMatchObject({ sent: 0, failed: 1, halted: true });
    expect(await ctx.prisma.notificationLog.count({ where: { status: 'PENDING', attemptCount: 0 } })).toBe(1);

    expect(await job.run()).toMatchObject({ sent: 1, halted: false });
  });

  it('records its run by counts only', async () => {
    await failedOfferMail('RATE_LIMITED');
    await job.run(later(6 * MINUTE));
    expect(await ctx.prisma.schedulerRun.findFirstOrThrow({ where: { jobKey: 'notification-delivery' } })).toMatchObject({
      status: 'SUCCESS',
      summary: 'sent=0 failed=0 retried=1 recovered=1 halted=false',
    });
  });
});

describe('a message that cannot be rebuilt is repeated on the spot', () => {
  async function resetMail() {
    const user = await createUser(ctx.prisma, { role: UserRole.CUSTOMER, email: 'sifre@example.test' });
    await ctx.app.get(TransactionalMailService).sendPasswordReset({
      userId: user.id,
      email: 'sifre@example.test',
      fullName: 'Deneme',
      resetUrl: 'https://example.test/sifre-yenile?token=tek-kullanimlik',
      requestedAt: new Date(),
      expiryMinutes: 60,
    });
    return log('password-reset');
  }

  it.each(['RATE_LIMITED', 'PROVIDER_ERROR'] as const)('recovers from one %s with the same link and key', async (code) => {
    ctx.notifications.failNextWith = failure(code);
    const row = await resetMail();

    expect(row).toMatchObject({ status: NotificationStatus.SENT, attemptCount: 2 });
    const [first, second] = ctx.notifications.submitted;
    expect(second).toEqual(first);
    expect(second!.idempotencyKey).toBe(notificationIdempotencyKey(row.id));
  });

  it('repeats a de-duplicated message without a composer too, and leaves the others to the job', async () => {
    const { provider } = await (await marketplace()).bidder();
    const dispatcher = ctx.app.get(NotificationDispatcher);
    const message = { template: 'showcase-lead-received' as const, to: 'a@example.test', subject: 'Deneme' };
    for (const [dedupeKey, options, status] of [
      ['lead:1', { repeatNow: true }, NotificationStatus.SENT],
      ['lead:2', {}, NotificationStatus.FAILED],
    ] as const) {
      ctx.notifications.failNextWith = failure('RATE_LIMITED');
      expect(
        await dispatcher.sendEmailOnce(message, { providerId: provider.id, dedupeKey }, options),
      ).toMatchObject({ status });
    }
  });

  it('gives up after three tries, and the job never touches it', async () => {
    const send = ctx.notifications.send.bind(ctx.notifications);
    vi.spyOn(ctx.notifications, 'send').mockImplementation((message, gate) => {
      ctx.notifications.failNextWith = failure('PROVIDER_ERROR');
      return send(message, gate);
    });
    const row = await resetMail();
    expect(row).toMatchObject({ status: NotificationStatus.FAILED, errorCode: 'PROVIDER_ERROR', attemptCount: 3 });
    expect(await job.run(later(60 * MINUTE))).toMatchObject({ retried: 0 });
  });

  it.each(['INVALID_RECIPIENT', 'TIMEOUT', 'TRANSPORT_UNAVAILABLE'] as const)('does not repeat %s', async (code) => {
    ctx.notifications.failNextWith = failure(code);
    expect(await resetMail()).toMatchObject({ status: NotificationStatus.FAILED, attemptCount: 1 });
  });
});
