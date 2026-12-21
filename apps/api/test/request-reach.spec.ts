import { NotificationStatus, ProviderStatus, ServiceRequestStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { RequestPublishOutbox } from '../src/modules/notifications/request-publish-outbox.service';
import {
  classifyRequestReach,
  requestAvailableDedupeKey,
  type RequestReachFacts,
} from '../src/modules/service-requests/request-reach';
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
 * G-10 / PR-A — the owner's `reach` on `GET /service-requests/my/:id`, and the
 * customer projection's allowlist.
 *
 * `reach.state` tells a live request's owner whether anybody can answer it,
 * whether a "new request" e-mail to one of them was really handed to the
 * transport, and whether somebody did answer — derived on read, never stored,
 * and never a count, an id or a name of a business.
 */

let ctx: TestContext;
let outbox: RequestPublishOutbox;

beforeAll(async () => {
  ctx = await createTestApp();
  outbox = ctx.app.get(RequestPublishOutbox);
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await resetDatabase(ctx.prisma);
  ctx.notifications.clear();
});

const FACTS: RequestReachFacts = {
  live: true,
  currentRoundOfferCount: 0,
  eligibleProviderCount: 0,
  sentNotificationCount: 0,
};

describe('classifyRequestReach', () => {
  it('orders the states: not live, then an offer, then nobody able to answer, then a sent mail', () => {
    expect(classifyRequestReach({ ...FACTS, live: false, currentRoundOfferCount: 3 })).toBe('NOT_LIVE');
    expect(classifyRequestReach({ ...FACTS, currentRoundOfferCount: 1 })).toBe('HAS_OFFERS');
    expect(classifyRequestReach({ ...FACTS })).toBe('NO_ELIGIBLE_PROVIDER');
    // A mail sent to a business that can no longer answer cannot produce an offer.
    expect(classifyRequestReach({ ...FACTS, sentNotificationCount: 2 })).toBe('NO_ELIGIBLE_PROVIDER');
    expect(classifyRequestReach({ ...FACTS, eligibleProviderCount: 2, sentNotificationCount: 1 })).toBe(
      'NOTIFIED_NO_OFFER',
    );
    expect(classifyRequestReach({ ...FACTS, eligibleProviderCount: 2 })).toBe('NO_NOTIFICATION_DELIVERED');
  });

  it('keys the round exactly as the publish outbox does', () => {
    expect(requestAvailableDedupeKey('req1', 'prov1', 1)).toBe('request-available:req1:prov1');
    expect(requestAvailableDedupeKey('req1', 'prov1', 2)).toBe('request-available:req1:prov1:r2');
  });
});

async function customer() {
  const user = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
  return { id: user.id, cookie: await loginAs(ctx.prisma, user.id) };
}

async function provider(categoryId: string, district = 'Kadıköy') {
  const user = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
  const profile = await createDiscoverableProvider(ctx.prisma, { userId: user.id, categoryId, district });
  await grantCredits(ctx.prisma, profile.id, 10);
  return { id: profile.id, email: user.email!, cookie: await loginAs(ctx.prisma, user.id) };
}

async function liveRequest(categoryId: string, customerId: string) {
  const approvedAt = new Date();
  const created = await createApprovedRequest(ctx.prisma, { categoryId, customerId, approvedAt });
  return { ...created, approvedAt };
}

async function readOwn(id: string, cookie: string) {
  return (await request(ctx.server).get(`/service-requests/my/${id}`).set('Cookie', cookie).expect(200)).body;
}

function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...allKeys(inner)]);
  }
  return [];
}

async function publish(requestId: string, approvedAt: Date) {
  return ctx.prisma.$transaction((tx) => outbox.enqueue(tx, requestId, approvedAt));
}

describe('GET /service-requests/my/:id — reach', () => {
  it('says nobody can answer when no business serves the category in the area — and the mail still goes out', async () => {
    const category = await createCategory(ctx.prisma, 'Kimse yok', { offerCreditCost: 1 });
    // Same category, another district: not an audience for this request.
    await provider(category.id, 'Beşiktaş');
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);

    expect(await publish(live.id, live.approvedAt)).toEqual({ reached: 0, enqueued: 1 });
    await outbox.deliverPending();

    const view = await readOwn(live.id, owner.cookie);
    expect(view.reach).toEqual({ state: 'NO_ELIGIBLE_PROVIDER' });

    // Product decision: the customer is still told, honestly.
    const [published] = ctx.notifications.ofTemplate('request-published');
    expect(published?.data).toMatchObject({ hasEligibleProviders: 'false' });
    expect(published?.data).not.toHaveProperty('reachedProviderCount');
    expect(ctx.notifications.ofTemplate('request-available')).toHaveLength(0);
  });

  it('does not count a notification that is still PENDING or FAILED as sent, and counts a SENT one', async () => {
    const category = await createCategory(ctx.prisma, 'Bekleyen', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);

    // Right after publication the businesses' mails are owed, not sent.
    await publish(live.id, live.approvedAt);
    const invitation = await ctx.prisma.notificationLog.findFirstOrThrow({
      where: { template: 'request-available', requestId: live.id },
    });
    expect(invitation.status).toBe(NotificationStatus.PENDING);
    expect(invitation.dedupeKey).toBe(requestAvailableDedupeKey(live.id, business.id, 1));
    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NO_NOTIFICATION_DELIVERED' });

    await ctx.prisma.notificationLog.update({
      where: { id: invitation.id },
      data: { status: NotificationStatus.FAILED, failedAt: new Date(), errorCode: 'TRANSPORT' },
    });
    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NO_NOTIFICATION_DELIVERED' });

    await ctx.prisma.notificationLog.update({
      where: { id: invitation.id },
      data: { status: NotificationStatus.PENDING, failedAt: null, errorCode: null },
    });
    await outbox.deliverPending();
    expect(
      (await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: invitation.id } })).status,
    ).toBe(NotificationStatus.SENT);
    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NOTIFIED_NO_OFFER' });
    const [published] = ctx.notifications.ofTemplate('request-published');
    expect(published?.data).toMatchObject({ hasEligibleProviders: 'true' });
  });

  it('says a business can see it but no mail was sent when the business joined after publication', async () => {
    const category = await createCategory(ctx.prisma, 'Geç katılan', { offerCreditCost: 1 });
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);
    await publish(live.id, live.approvedAt);
    await outbox.deliverPending();

    await provider(category.id);

    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NO_NOTIFICATION_DELIVERED' });
  });

  it('stops saying "notified" once the only notified business can no longer answer', async () => {
    const category = await createCategory(ctx.prisma, 'Askıya alınan', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);
    await publish(live.id, live.approvedAt);
    await outbox.deliverPending();
    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NOTIFIED_NO_OFFER' });

    await ctx.prisma.providerProfile.update({
      where: { id: business.id },
      data: { status: ProviderStatus.SUSPENDED },
    });

    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NO_ELIGIBLE_PROVIDER' });
  });

  it('says somebody answered once an offer exists in the current round', async () => {
    const category = await createCategory(ctx.prisma, 'Teklifli', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);

    await request(ctx.server)
      .post(`/providers/${business.id}/requests/${live.id}/offers`)
      .set('Cookie', business.cookie)
      .send(offerPayload())
      .expect(201);

    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'HAS_OFFERS' });
  });

  it('does not count an offer the customer cannot see — its business suspended after offering', async () => {
    const category = await createCategory(ctx.prisma, 'Gizli teklif', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);
    await request(ctx.server)
      .post(`/providers/${business.id}/requests/${live.id}/offers`)
      .set('Cookie', business.cookie)
      .send(offerPayload())
      .expect(201);

    await ctx.prisma.providerProfile.update({
      where: { id: business.id },
      data: { status: ProviderStatus.SUSPENDED },
    });

    const view = await readOwn(live.id, owner.cookie);
    // The list hides the offer (PROVIDER-STATUS-001); the reach must agree,
    // or "an offer came" over an empty list would reveal it.
    expect(view.offersCount).toBe(0);
    expect(view.reach).toEqual({ state: 'NO_ELIGIBLE_PROVIDER' });
  });

  it('does not count a withdrawn offer, nor the business that withdrew it as able to answer', async () => {
    const category = await createCategory(ctx.prisma, 'Geri çekilen', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);
    const offer = await request(ctx.server)
      .post(`/providers/${business.id}/requests/${live.id}/offers`)
      .set('Cookie', business.cookie)
      .send(offerPayload())
      .expect(201);
    await request(ctx.server)
      .post(`/providers/${business.id}/offers/${offer.body.id}/withdraw`)
      .set('Cookie', business.cookie)
      .expect((res) => expect(res.status).toBeLessThan(300));

    // Discovery hides the request from a business that already offered in
    // this round, so nobody can answer now.
    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NO_ELIGIBLE_PROVIDER' });

    // A second business that can still answer turns it back into "can see it".
    await provider(category.id);
    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NO_NOTIFICATION_DELIVERED' });
  });

  it('leaves reach out — and still answers the page — when it cannot be read', async () => {
    const category = await createCategory(ctx.prisma, 'Okunamayan', { offerCreditCost: 1 });
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);
    const prisma = ctx.app.get(PrismaService);
    const spy = vi.spyOn(prisma.notificationLog, 'findMany').mockRejectedValueOnce(new Error('reach probe down'));

    try {
      const view = await readOwn(live.id, owner.cookie);
      expect(view).not.toHaveProperty('reach');
      expect(view.id).toBe(live.id);
      expect(view.currentRound).toMatchObject({ roundNumber: 1 });
    } finally {
      spy.mockRestore();
    }
    expect((await readOwn(live.id, owner.cookie)).reach).toEqual({ state: 'NO_ELIGIBLE_PROVIDER' });
  });

  it('is NOT_LIVE for a request in review, a cancelled one, and a vitrin lead held for one business', async () => {
    const category = await createCategory(ctx.prisma, 'Yayında değil', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const owner = await customer();

    const review = await liveRequest(category.id, owner.id);
    await ctx.prisma.serviceRequest.update({
      where: { id: review.id },
      data: { status: ServiceRequestStatus.IN_REVIEW },
    });
    expect((await readOwn(review.id, owner.cookie)).reach).toEqual({ state: 'NOT_LIVE' });

    const cancelled = await liveRequest(category.id, owner.id);
    await request(ctx.server)
      .post(`/service-requests/${cancelled.id}/cancel`)
      .set('Cookie', owner.cookie)
      .send({})
      .expect((res) => expect(res.status).toBeLessThan(300));
    expect((await readOwn(cancelled.id, owner.cookie)).reach).toEqual({ state: 'NOT_LIVE' });

    // The vitrin direct-lead gate: that flow keeps its own SLA and words.
    const held = await liveRequest(category.id, owner.id);
    await ctx.prisma.serviceRequest.update({
      where: { id: held.id },
      data: { directShowcaseProviderId: business.id },
    });
    expect((await readOwn(held.id, owner.cookie)).reach).toEqual({ state: 'NOT_LIVE' });
  });

  it('carries the state alone: no business id, name, address or count, and nothing for another customer', async () => {
    const category = await createCategory(ctx.prisma, 'Sızıntı', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const profile = await ctx.prisma.providerProfile.findUniqueOrThrow({ where: { id: business.id } });
    const owner = await customer();
    const stranger = await customer();
    const live = await liveRequest(category.id, owner.id);
    await publish(live.id, live.approvedAt);
    await outbox.deliverPending();

    const response = await request(ctx.server)
      .get(`/service-requests/my/${live.id}`)
      .set('Cookie', owner.cookie)
      .expect(200);

    expect(response.body.reach).toEqual({ state: 'NOTIFIED_NO_OFFER' });
    const { reach: _reach, ...rest } = response.body;
    const body = JSON.stringify(rest);
    for (const secret of [business.id, business.email, profile.businessName, profile.contactName, profile.phone]) {
      expect(body).not.toContain(secret);
    }
    // No key anywhere in the answer is about the audience.
    expect(allKeys(response.body).filter((key) => /eligib|notif|reachedProvider|providerCount|audience|recipient/i.test(key))).toEqual(
      [],
    );

    // Another customer's request is the same 404 as one that does not exist.
    await request(ctx.server).get(`/service-requests/my/${live.id}`).set('Cookie', stranger.cookie).expect(404);
  });
});

/**
 * The customer projection is an allowlist, not a denylist (G-10 / PR-A): the
 * exact key set is pinned, so a column added to ServiceRequest later reaches
 * the customer only when somebody names it.
 */
describe('customer request projection — allowlist, not denylist', () => {
  const ROW_KEYS = [
    'addressNote',
    'approvedAt',
    'awaitingPhoneVerification',
    'budgetMax',
    'budgetMin',
    'cancelledAt',
    'category',
    'city',
    'completedAt',
    'customerEmail',
    'customerName',
    'customerPhone',
    'deliveryMode',
    'description',
    'district',
    'expiredAt',
    'id',
    'matchedAt',
    'moderatedAt',
    'neighborhood',
    'offersCount',
    'pendingOffersCount',
    'phoneVerifiedAt',
    'preferredDate',
    'preferredDateEnd',
    'qualityLabel',
    'qualityTips',
    'rejection',
    'requestNumber',
    'review',
    'showcaseLead',
    'status',
    'submittedAt',
    'urgency',
  ].sort();
  const DETAIL_KEYS = [...ROW_KEYS, 'answers', 'currentRound', 'reach', 'rounds', 'serviceIssue'].sort();
  const FORBIDDEN = [
    '_count',
    'categoryId',
    'citySearch',
    'contactDisclosureAcceptedAt',
    'contactDisclosureVersion',
    'createdAt',
    'currentRoundId',
    'customerId',
    'customerNameSearch',
    'directShowcaseProviderId',
    'districtSearch',
    'entryCategoryId',
    'matchedOfferId',
    'moderationNote',
    'qualityScore',
    'qualityScoreBreakdown',
    'qualityScoreVersion',
    'rejectionCode',
    'rejectionReason',
    'reminderSentAt',
    'showcaseLeadId',
    'updatedAt',
  ];

  it('pins the list row and the detail to their exact keys', async () => {
    const category = await createCategory(ctx.prisma, 'Allowlist', { offerCreditCost: 1 });
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);
    await ctx.prisma.serviceRequest.update({
      where: { id: live.id },
      data: {
        moderationNote: 'İÇ-NOT-GİZLİ',
        rejectionReason: 'GİZLİ-RET',
        reminderSentAt: new Date(),
        contactDisclosureVersion: 'v-gizli',
        contactDisclosureAcceptedAt: new Date(),
      },
    });

    const list = await request(ctx.server).get('/service-requests/my').set('Cookie', owner.cookie).expect(200);
    const detail = await readOwn(live.id, owner.cookie);

    expect(Object.keys(list.body[0]).sort()).toEqual(ROW_KEYS);
    expect(Object.keys(detail).sort()).toEqual(DETAIL_KEYS);
    expect(Object.keys(list.body[0].category).sort()).toEqual(['id', 'illustrationKey', 'name', 'slug']);

    for (const body of [JSON.stringify(list.body), JSON.stringify(detail)]) {
      for (const key of FORBIDDEN) expect(body).not.toContain(`"${key}"`);
      for (const value of ['İÇ-NOT-GİZLİ', 'GİZLİ-RET', 'v-gizli', owner.id]) expect(body).not.toContain(value);
    }
  });

  it('keeps every value the customer screens read', async () => {
    const category = await createCategory(ctx.prisma, 'Değerler', { offerCreditCost: 1 });
    const owner = await customer();
    const live = await liveRequest(category.id, owner.id);
    const row = await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id: live.id } });

    const detail = await readOwn(live.id, owner.cookie);

    expect(detail).toMatchObject({
      id: row.id,
      requestNumber: row.requestNumber,
      status: 'APPROVED',
      customerName: row.customerName,
      customerPhone: row.customerPhone,
      customerEmail: row.customerEmail,
      city: row.city,
      district: row.district,
      deliveryMode: 'ON_SITE',
      approvedAt: live.approvedAt.toISOString(),
      submittedAt: row.submittedAt.toISOString(),
      offersCount: 0,
      awaitingPhoneVerification: false,
      review: null,
      showcaseLead: null,
      category: { id: category.id, name: category.name, slug: category.slug },
    });
    expect(['HIGH', 'MEDIUM', 'LOW']).toContain(detail.qualityLabel);
  });
});
