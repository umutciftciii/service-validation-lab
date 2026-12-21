import { createHmac, randomUUID } from 'node:crypto';
import { NotificationChannel, NotificationStatus, ProviderStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotificationDeliveryService } from '../src/modules/notification-logs/notification-delivery.service';
import { OpenRequestNoticeScheduler } from '../src/modules/notification-logs/open-request-notice-scheduler.service';
import { readDeliveryReport, readResendWebhookSecret } from '../src/modules/notification-logs/resend-webhook';
import { DAILY_REQUEST_NOTICE_LIMIT } from '../src/modules/notifications/open-request-notice.service';
import { RequestPublishOutbox } from '../src/modules/notifications/request-publish-outbox.service';
import { TransactionalMailService } from '../src/modules/notifications/transactional-mail.service';
import {
  ACCEPT_OFFER,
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

/** N-01, N-03 and F4: a notice about unread messages, open requests for late arrivals, delivery reports. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let ctx: TestContext;
const savedEnv = { ...process.env };

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await resetDatabase(ctx.prisma);
  ctx.notifications.clear();
  process.env.CONTACT_SHARING_ENABLED = 'true';
  process.env.CONTACT_DISCLOSURE_URL = 'https://taktic.example/aydinlatma';
  process.env.CONTACT_DISCLOSURE_VERSION = 'v1';
});

afterEach(() => {
  for (const key of ['CONTACT_SHARING_ENABLED', 'CONTACT_DISCLOSURE_URL', 'CONTACT_DISCLOSURE_VERSION', 'RESEND_WEBHOOK_SECRET']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('N-01 — one e-mail about unread messages', () => {
  const run = (now?: Date) => ctx.app.get(NotificationDeliveryService).run({ now });
  const mails = () => ctx.notifications.ofTemplate('message-unread');

  async function conversation() {
    const category = await createCategory(ctx.prisma, 'Klima', { offerCreditCost: 1 });
    const customerUser = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    const customer = await loginAs(ctx.prisma, customerUser.id);
    const serviceRequest = await createApprovedRequest(ctx.prisma, { categoryId: category.id, customerId: customerUser.id });
    const owner = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
    const profile = await createDiscoverableProvider(ctx.prisma, { userId: owner.id, categoryId: category.id });
    const provider = await loginAs(ctx.prisma, owner.id);
    await grantCredits(ctx.prisma, profile.id, 5);
    const offer = await request(ctx.server)
      .post(`/providers/${profile.id}/requests/${serviceRequest.id}/offers`)
      .set('Cookie', provider)
      .send(offerPayload())
      .expect(201);
    await request(ctx.server)
      .post(`/service-requests/${serviceRequest.id}/offers/${offer.body.id}/action`)
      .set('Cookie', customer)
      .send(ACCEPT_OFFER)
      .expect(201);
    const opened = await request(ctx.server)
      .post(`/messages/threads/resolve`)
      .set('Cookie', customer)
      .send({ requestId: serviceRequest.id });
    const thread = await ctx.prisma.messageThread.findFirstOrThrow({ where: { requestId: serviceRequest.id } });
    expect(opened.status).toBeLessThan(300);

    const say = async (cookie: string, body: string) =>
      request(ctx.server).post(`/messages/threads/${thread.id}/messages`).set('Cookie', cookie).send({ body }).expect(201);
    const read = async (cookie: string) =>
      request(ctx.server).post(`/messages/threads/${thread.id}/read`).set('Cookie', cookie).send({}).expect((res) => {
        expect(res.status).toBeLessThan(300);
      });
    /** Moves the whole conversation into the past, read marks included. */
    const age = async (ms: number) => {
      const seconds = ms / 1000;
      await ctx.prisma.$executeRaw`UPDATE "Message" SET "createdAt" = "createdAt" - make_interval(secs => ${seconds})`;
      await ctx.prisma.$executeRaw`UPDATE "MessageThread" SET
        "lastMessageAt" = "lastMessageAt" - make_interval(secs => ${seconds}),
        "customerLastReadAt" = "customerLastReadAt" - make_interval(secs => ${seconds}),
        "providerLastReadAt" = "providerLastReadAt" - make_interval(secs => ${seconds})`;
    };
    return { serviceRequest, customerUser, customer, owner, profile, provider, thread, say, read, age };
  }

  it('waits half an hour, writes once for a whole streak, and never quotes the message', async () => {
    const talk = await conversation();
    await talk.say(talk.provider, 'Gizli cümle bir');
    await run();
    expect(mails()).toHaveLength(0);

    await talk.age(31 * MINUTE);
    await talk.say(talk.provider, 'Gizli cümle iki');
    await run();
    await run();

    expect(mails()).toHaveLength(1);
    const [mail] = mails();
    expect(mail!.to).toBe(talk.customerUser.email);
    expect(mail!.data).toMatchObject({ side: 'CUSTOMER', senderName: talk.profile.businessName });
    expect(mail!.data!.threadUrl).toContain(`/mesajlar/${talk.thread.id}`);
    expect(JSON.stringify(mail)).not.toContain('Gizli');
    const log = await ctx.prisma.notificationLog.findFirstOrThrow({ where: { template: 'message-unread' } });
    expect(log).toMatchObject({ status: NotificationStatus.SENT, userId: talk.customerUser.id, providerId: null });

    // Still unread a day later, with more written: the same streak, no second mail.
    await talk.age(DAY);
    await talk.say(talk.provider, 'Gizli cümle üç');
    await run();
    expect(mails()).toHaveLength(1);
  });

  it('writes to the business when the customer is the one waiting', async () => {
    const talk = await conversation();
    await talk.say(talk.customer, 'Merhaba');
    await talk.age(31 * MINUTE);
    await run();

    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.to).toBe(talk.owner.email);
    expect(mails()[0]!.data).toMatchObject({ side: 'PROVIDER' });
  });

  it('is silent once the message is read, and starts again only after the gap', async () => {
    const talk = await conversation();
    await talk.say(talk.provider, 'İlk');
    await talk.age(31 * MINUTE);
    await talk.read(talk.customer);
    await run();
    expect(mails()).toHaveLength(0);

    await talk.say(talk.provider, 'İkinci');
    await talk.age(31 * MINUTE);
    await run();
    expect(mails()).toHaveLength(1);

    // Read, then a new streak within four hours of that mail: it waits.
    await talk.read(talk.customer);
    await talk.say(talk.provider, 'Üçüncü');
    await talk.age(31 * MINUTE);
    await run();
    expect(mails()).toHaveLength(1);
    await ctx.prisma.notificationLog.updateMany({
      where: { template: 'message-unread' },
      data: { createdAt: new Date(Date.now() - 5 * HOUR) },
    });
    await run();
    expect(mails()).toHaveLength(2);
  });

  it('says nothing about a streak older than three days or a match that ended', async () => {
    const talk = await conversation();
    await talk.say(talk.provider, 'Eski');
    await talk.age(4 * DAY);
    await run();
    expect(mails()).toHaveLength(0);

    await talk.read(talk.customer);
    await talk.say(talk.provider, 'Yeni');
    await talk.age(31 * MINUTE);
    const message = await ctx.prisma.message.findFirstOrThrow({ where: { body: 'Yeni' } });
    const mail = ctx.app.get(TransactionalMailService);
    const key = `message-unread:${talk.thread.id}:${message.id}`;
    expect(await mail.composeRetryMessage('message-unread', key)).not.toBeNull();

    await ctx.prisma.user.update({ where: { id: talk.customerUser.id }, data: { isActive: false } });
    expect(await mail.composeRetryMessage('message-unread', key)).toBeNull();
    await run();
    expect(mails()).toHaveLength(0);
    await ctx.prisma.user.update({ where: { id: talk.customerUser.id }, data: { isActive: true } });

    await request(ctx.server)
      .post(`/service-requests/${talk.serviceRequest.id}/complete`)
      .set('Cookie', talk.customer)
      .send({});
    const status = (await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id: talk.serviceRequest.id } })).status;
    expect(status).toBe('COMPLETED');
    expect(await mail.composeRetryMessage('message-unread', key)).toBeNull();
    await run();
    expect(mails()).toHaveLength(0);
  });
});

describe('N-03 — open requests for a business that became eligible later', () => {
  /** 12:00 in Istanbul, today. */
  const noon = () => new Date(`${new Date().toISOString().slice(0, 10)}T09:00:00.000Z`);
  const keys = async (providerId: string) =>
    (await ctx.prisma.notificationLog.findMany({ where: { template: 'request-available', providerId } })).map((row) => row.dedupeKey);
  const run = async (now = noon()) => {
    const result = await ctx.app.get(OpenRequestNoticeScheduler).run(now);
    await ctx.app.get(RequestPublishOutbox).whenIdle();
    return result;
  };

  /** A round's publication is two columns, and the database keeps them together. */
  const published = (publishedAt: Date) => ({ publishedAt, expiresAt: new Date(publishedAt.getTime() + 14 * DAY) });

  async function openRequests(count: number) {
    const category = await createCategory(ctx.prisma, 'Klima', { offerCreditCost: 1 });
    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    const requests = [];
    for (let index = 0; index < count; index += 1) {
      requests.push(await createApprovedRequest(ctx.prisma, { categoryId: category.id, customerId: customer.id }));
    }
    const publishedAt = new Date(noon().getTime() - HOUR);
    await ctx.prisma.serviceRequest.updateMany({ data: { approvedAt: publishedAt } });
    await ctx.prisma.serviceRequestMatchRound.updateMany({ data: published(publishedAt) });
    return { category, requests };
  }

  async function business(categoryId: string) {
    const owner = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
    return createDiscoverableProvider(ctx.prisma, { userId: owner.id, categoryId });
  }

  it('tells a late arrival once, and never one that publication already told', async () => {
    const { category, requests } = await openRequests(1);
    const early = await business(category.id);
    const outbox = ctx.app.get(RequestPublishOutbox);
    await ctx.prisma.$transaction((tx) => outbox.enqueue(tx, requests[0]!.id, new Date()));
    const late = await business(category.id);

    expect(await run()).toEqual({ enqueued: 1, deferred: 0 });
    expect(await run()).toEqual({ enqueued: 0, deferred: 0 });

    expect(await keys(early.id)).toEqual([`request-available:${requests[0]!.id}:${early.id}`]);
    expect(await keys(late.id)).toEqual([`request-available:${requests[0]!.id}:${late.id}`]);
    const toLate = ctx.notifications.ofTemplate('request-available').filter((mail) => mail.data?.requestUrl?.includes(late.id));
    expect(toLate).toHaveLength(1);
  });

  it('keeps to the daily limit and sends the rest on a later day', async () => {
    const { category } = await openRequests(DAILY_REQUEST_NOTICE_LIMIT + 2);
    const late = await business(category.id);

    expect(await run()).toEqual({ enqueued: DAILY_REQUEST_NOTICE_LIMIT, deferred: 2 });
    expect(await run()).toEqual({ enqueued: 0, deferred: 2 });

    await ctx.prisma.notificationLog.updateMany({ data: { createdAt: new Date(noon().getTime() - 2 * DAY) } });
    expect(await run()).toEqual({ enqueued: 2, deferred: 0 });
    expect(new Set(await keys(late.id)).size).toBe(DAILY_REQUEST_NOTICE_LIMIT + 2);
  });

  it('leaves out the night, an expiring request, an offer already made and an unapproved business', async () => {
    const { category, requests } = await openRequests(2);
    const late = await business(category.id);

    expect(await run(new Date(`${noon().toISOString().slice(0, 10)}T00:30:00.000Z`))).toEqual({ enqueued: 0, deferred: 0 });

    await ctx.prisma.serviceRequest.update({
      where: { id: requests[0]!.id },
      data: { currentRound: { update: published(new Date(noon().getTime() - 13.5 * DAY)) } },
    });
    await grantCredits(ctx.prisma, late.id, 5);
    const owner = await ctx.prisma.providerProfile.findUniqueOrThrow({ where: { id: late.id } });
    await request(ctx.server)
      .post(`/providers/${late.id}/requests/${requests[1]!.id}/offers`)
      .set('Cookie', await loginAs(ctx.prisma, owner.userId!))
      .send(offerPayload())
      .expect(201);
    const suspended = await business(category.id);
    await ctx.prisma.providerProfile.update({ where: { id: suspended.id }, data: { status: ProviderStatus.SUSPENDED } });

    expect(await run()).toEqual({ enqueued: 0, deferred: 0 });
  });

  it('counts a reopened request from its new round, not from its first approval', async () => {
    const { category, requests } = await openRequests(1);
    // Approved three weeks ago; its round went live an hour ago.
    await ctx.prisma.serviceRequest.update({
      where: { id: requests[0]!.id },
      data: { approvedAt: new Date(noon().getTime() - 21 * DAY) },
    });
    const late = await business(category.id);

    expect(await run()).toEqual({ enqueued: 1, deferred: 0 });
    expect(await keys(late.id)).toEqual([`request-available:${requests[0]!.id}:${late.id}`]);
  });
});

describe('F4 — delivery reports', () => {
  const SECRET = Buffer.from('a-test-signing-secret-of-32-bytes');

  beforeEach(() => {
    process.env.RESEND_WEBHOOK_SECRET = `whsec_${SECRET.toString('base64')}`;
  });

  async function sentLog(providerMessageId = randomUUID()) {
    return ctx.prisma.notificationLog.create({
      data: {
        channel: NotificationChannel.EMAIL,
        template: 'offer-received',
        maskedRecipient: 'a***@example.test',
        status: NotificationStatus.SENT,
        providerMessageId,
        sentAt: new Date(),
      },
    });
  }

  function deliver(
    type: string,
    emailId: string,
    options: { id?: string; at?: Date; timestamp?: number; signature?: string; data?: object } = {},
  ) {
    const body = JSON.stringify({
      type,
      created_at: (options.at ?? new Date()).toISOString(),
      data: { email_id: emailId, to: ['ayse@example.test'], subject: 'Gizli konu', ...options.data },
    });
    const id = options.id ?? `msg_${randomUUID()}`;
    const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
    const signature =
      options.signature ?? `v1,${createHmac('sha256', SECRET).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
    return request(ctx.server)
      .post('/notifications/resend/webhook')
      .set('Content-Type', 'application/json')
      .set('svix-id', id)
      .set('svix-timestamp', timestamp)
      .set('svix-signature', signature)
      .send(body);
  }

  const status = async (id: string) => (await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id } })).deliveryStatus;

  it('records a report once, and a later "delivered" never hides a bounce', async () => {
    const log = await sentLog();
    const messageId = log.providerMessageId!;

    await deliver('email.delivery_delayed', messageId).expect(200, { status: 'recorded' });
    expect(await status(log.id)).toBe('DELAYED');
    const bounce = { id: 'msg_bounce', data: { bounce: { type: 'Permanent', message: 'ayse@example.test yok' } } };
    await deliver('email.bounced', messageId, bounce).expect(200, { status: 'recorded' });
    await deliver('email.bounced', messageId, bounce).expect(200, { status: 'duplicate' });
    await deliver('email.delivered', messageId).expect(200, { status: 'recorded' });
    expect(await status(log.id)).toBe('BOUNCED');
    await deliver('email.complained', messageId).expect(200, { status: 'recorded' });
    expect(await status(log.id)).toBe('COMPLAINED');

    const events = await ctx.prisma.notificationDeliveryEvent.findMany();
    expect(events).toHaveLength(4);
    expect(events.find((event) => event.id === 'msg_bounce')?.bounceType).toBe('Permanent');
    expect(JSON.stringify(events)).not.toMatch(/ayse|Gizli/);

    const admin = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
    const cookie = await loginAs(ctx.prisma, admin.id);
    await sentLog();
    const list = await request(ctx.server).get('/notification-logs?delivery=UNDELIVERED').set('Cookie', cookie).expect(200);
    expect(list.body.items.map((item: { id: string }) => item.id)).toEqual([log.id]);
    const detail = await request(ctx.server).get(`/notification-logs/${log.id}`).set('Cookie', cookie).expect(200);
    expect(detail.body.deliveryEvents).toHaveLength(4);
    await request(ctx.server).get('/notification-logs?delivery=NOPE').set('Cookie', cookie).expect(400);
  });

  it('refuses what is not signed for this moment and writes nothing', async () => {
    const log = await sentLog();
    const messageId = log.providerMessageId!;
    await deliver('email.bounced', messageId, { signature: 'v1,AAAA' }).expect(401);
    await deliver('email.bounced', messageId, { signature: '' }).expect(401);
    await deliver('email.bounced', messageId, { timestamp: Math.floor(Date.now() / 1000) - 600 }).expect(401);
    expect(await status(log.id)).toBeNull();

    delete process.env.RESEND_WEBHOOK_SECRET;
    await deliver('email.bounced', messageId).expect(404);
    expect(await ctx.prisma.notificationDeliveryEvent.count()).toBe(0);
  });

  it('ignores opens and unknown messages, and asks for a young unknown one again', async () => {
    const log = await sentLog();
    await deliver('email.opened', log.providerMessageId!).expect(200, { status: 'ignored' });
    await deliver('email.delivered', randomUUID()).expect(503);
    await deliver('email.delivered', randomUUID(), { at: new Date(Date.now() - 10 * MINUTE) }).expect(200, { status: 'ignored' });
    expect(await ctx.prisma.notificationDeliveryEvent.count()).toBe(0);
    expect(readDeliveryReport(Buffer.from('not json'))).toBeNull();
  });

  it("drops another product's events on the same Resend account: no lookup, no row, no second try", async () => {
    const log = await sentLog();
    const from = (sender: string) => ({ data: { from: sender } });
    await deliver('email.bounced', randomUUID(), from('Bilgi <info@example.com>')).expect(200, { status: 'ignored' });
    // Even one that names a message of ours.
    await deliver('email.bounced', log.providerMessageId!, from('info@taktick.com.tr.example.com')).expect(200, {
      status: 'ignored',
    });
    expect(await ctx.prisma.notificationDeliveryEvent.count()).toBe(0);
    expect(await status(log.id)).toBeNull();

    await deliver('email.bounced', log.providerMessageId!, from('TakTick <bildirim@notify.taktick.com.tr>')).expect(200);
    expect(await status(log.id)).not.toBeNull();
  });

  it('does not start with a malformed secret, and does not print it', () => {
    process.env.RESEND_WEBHOOK_SECRET = 're_pasted_key';
    expect(() => readResendWebhookSecret()).toThrow(/RESEND_WEBHOOK_SECRET/);
    expect(() => readResendWebhookSecret()).not.toThrow(/re_pasted_key/);
  });
});
