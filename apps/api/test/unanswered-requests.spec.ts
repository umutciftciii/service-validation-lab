import { AdminPermission, NotificationStatus, PrismaClient, ProviderStatus, ServiceRequestStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROJECTION_OMIT, PrismaService } from '../src/prisma/prisma.service';
import { RequestPublishOutbox } from '../src/modules/notifications/request-publish-outbox.service';
import { loadRequestReach } from '../src/modules/service-requests/request-reach';
import { UNANSWERED_SCAN_CAP, UnansweredRequestsService } from '../src/modules/unanswered-requests/unanswered-requests.service';
import {
  createAdminWithPermissions,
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
 * G-10 PR-B — the admin unanswered queue (`GET /admin/service-requests/unanswered`),
 * the request's reach panel (`GET /admin/service-requests/:id/reach`) and the
 * dashboard's two counts.
 *
 * - Candidates: APPROVED, open market, current round OPEN, no offer the
 *   customer can see. Classified by the customer's own batch reach.
 * - A withdrawn business is not one that can answer; SENT is not a delivery.
 * - Keys a session may not read are absent, never zero or null.
 * - The cost is a fixed number of queries per read, whatever the page or the
 *   candidate count: proven below by counting the Prisma calls.
 */

let ctx: TestContext;
let outbox: RequestPublishOutbox;
let superCookie: string;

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
  const admin = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
  superCookie = await loginAs(ctx.prisma, admin.id);
});

const HOUR = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR);

async function provider(categoryId: string, district = 'Kadıköy') {
  const user = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
  const profile = await createDiscoverableProvider(ctx.prisma, { userId: user.id, categoryId, district });
  await grantCredits(ctx.prisma, profile.id, 10);
  return { id: profile.id, cookie: await loginAs(ctx.prisma, user.id) };
}

async function live(categoryId: string, ageHours = 1, district = 'Kadıköy') {
  return createApprovedRequest(ctx.prisma, { categoryId, approvedAt: hoursAgo(ageHours), district });
}

async function publish(requestId: string) {
  const row = await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id: requestId }, select: { approvedAt: true } });
  await ctx.prisma.$transaction((tx) => outbox.enqueue(tx, requestId, row.approvedAt!));
}

async function postOffer(business: { id: string; cookie: string }, requestId: string) {
  return (
    await request(ctx.server)
      .post(`/providers/${business.id}/requests/${requestId}/offers`)
      .set('Cookie', business.cookie)
      .send(offerPayload())
      .expect(201)
  ).body as { id: string };
}

function queue(cookie: string, query = '') {
  return request(ctx.server).get(`/admin/service-requests/unanswered${query}`).set('Cookie', cookie);
}

function panel(cookie: string, id: string) {
  return request(ctx.server).get(`/admin/service-requests/${id}/reach`).set('Cookie', cookie);
}

async function staff(permissions: AdminPermission[]) {
  const { admin } = await createAdminWithPermissions(ctx.prisma, permissions);
  return loginAs(ctx.prisma, admin.id);
}

type Row = { id: string; state: string; priority: string; eligibleProviderCount: number; notifications?: unknown };

describe('the unanswered queue', () => {
  it('lists only live requests with no visible offer, each classified as the customer reads it', async () => {
    const category = await createCategory(ctx.prisma, 'Kuyruk', { offerCreditCost: 1 });
    const empty = await createCategory(ctx.prisma, 'Kimsesiz', { offerCreditCost: 1 });
    const a = await provider(category.id);
    const b = await provider(category.id);

    const noEligible = await live(empty.id);
    const pending = await live(category.id);
    await publish(pending.id);
    const notified = await live(category.id);
    await publish(notified.id);
    await outbox.deliverPending();
    // `pending`'s rows were delivered by the same sweep; put them back to PENDING.
    await ctx.prisma.notificationLog.updateMany({
      where: { requestId: pending.id, template: 'request-available' },
      data: { status: NotificationStatus.PENDING, sentAt: null },
    });

    const answered = await live(category.id);
    await postOffer(a, answered.id);
    // Only business `b` withdraws; `a` still can answer → not "no eligible".
    const withdrawnOnly = await live(category.id);
    const withdrawn = await postOffer(b, withdrawnOnly.id);
    await request(ctx.server)
      .post(`/providers/${b.id}/offers/${withdrawn.id}/withdraw`)
      .set('Cookie', b.cookie)
      .expect((res) => expect(res.status).toBeLessThan(300));
    const inReview = await live(category.id);
    await ctx.prisma.serviceRequest.update({ where: { id: inReview.id }, data: { status: ServiceRequestStatus.IN_REVIEW } });
    const held = await live(category.id);
    await ctx.prisma.serviceRequest.update({ where: { id: held.id }, data: { directShowcaseProviderId: a.id } });

    const body = (await queue(superCookie).expect(200)).body;
    const byId = new Map<string, Row>(body.items.map((row: Row) => [row.id, row]));

    expect([...byId.keys()].sort()).toEqual([noEligible.id, pending.id, notified.id, withdrawnOnly.id].sort());
    expect(byId.get(noEligible.id)).toMatchObject({ state: 'NO_ELIGIBLE_PROVIDER', eligibleProviderCount: 0 });
    expect(byId.get(pending.id)).toMatchObject({ state: 'NO_NOTIFICATION_DELIVERED', eligibleProviderCount: 2 });
    expect(byId.get(notified.id)).toMatchObject({ state: 'NOTIFIED_NO_OFFER', eligibleProviderCount: 2 });
    // The business that withdrew is not counted as able to answer.
    expect(byId.get(withdrawnOnly.id)).toMatchObject({ eligibleProviderCount: 1 });

    // Same classification as the customer's own read.
    for (const row of body.items as Row[]) {
      const source = await ctx.prisma.serviceRequest.findUniqueOrThrow({
        where: { id: row.id },
        select: {
          id: true,
          status: true,
          categoryId: true,
          city: true,
          district: true,
          neighborhood: true,
          deliveryMode: true,
          directShowcaseProviderId: true,
          phoneVerifiedAt: true,
          currentRound: { select: { id: true, roundNumber: true, status: true } },
        },
      });
      expect(await loadRequestReach(ctx.prisma, source)).toBe(row.state);
    }

    expect(body.summary.byState).toEqual({ NO_ELIGIBLE_PROVIDER: 1, NO_NOTIFICATION_DELIVERED: 2, NOTIFIED_NO_OFFER: 1 });
    expect(body.scan).toEqual({ candidates: 4, classified: 4, truncated: false, cap: UNANSWERED_SCAN_CAP });
    expect(body.thresholds).toEqual({ attentionHours: 24, urgentHours: 72 });
  });

  it('counts a business that withdrew as unable to answer — the only one gone makes it NO_ELIGIBLE_PROVIDER', async () => {
    const category = await createCategory(ctx.prisma, 'Geri çeken', { offerCreditCost: 1 });
    const only = await provider(category.id);
    const target = await live(category.id);
    const offer = await postOffer(only, target.id);
    await request(ctx.server)
      .post(`/providers/${only.id}/offers/${offer.id}/withdraw`)
      .set('Cookie', only.cookie)
      .expect((res) => expect(res.status).toBeLessThan(300));

    const [row] = (await queue(superCookie).expect(200)).body.items as Row[];
    expect(row).toMatchObject({ id: target.id, state: 'NO_ELIGIBLE_PROVIDER', eligibleProviderCount: 0 });
  });

  it('lists a request whose only offer is hidden from the customer (its business suspended)', async () => {
    const category = await createCategory(ctx.prisma, 'Gizli', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const target = await live(category.id);
    await postOffer(business, target.id);
    await ctx.prisma.providerProfile.update({ where: { id: business.id }, data: { status: ProviderStatus.SUSPENDED } });

    const [row] = (await queue(superCookie).expect(200)).body.items as Row[];
    expect(row).toMatchObject({ id: target.id, state: 'NO_ELIGIBLE_PROVIDER' });
  });

  it('prioritises by hours since publication, oldest first, and filters by state, priority and AT_LEAST_24H', async () => {
    const category = await createCategory(ctx.prisma, 'Öncelik', { offerCreditCost: 1 });
    const fresh = await live(category.id, 2);
    const day = await live(category.id, 30);
    const old = await live(category.id, 80);

    const all = (await queue(superCookie).expect(200)).body;
    expect(all.items.map((row: Row) => row.id)).toEqual([old.id, day.id, fresh.id]);
    expect(all.items.map((row: Row) => row.priority)).toEqual(['OVER_72H', 'OVER_24H', 'UNDER_24H']);
    expect(all.summary.byPriority).toEqual({ UNDER_24H: 1, OVER_24H: 1, OVER_72H: 1 });

    const atLeast = (await queue(superCookie, '?priority=AT_LEAST_24H').expect(200)).body;
    expect(atLeast.items.map((row: Row) => row.id)).toEqual([old.id, day.id]);
    expect(atLeast.total).toBe(2);
    const over72 = (await queue(superCookie, '?priority=OVER_72H').expect(200)).body;
    expect(over72.items.map((row: Row) => row.id)).toEqual([old.id]);
    const byState = (await queue(superCookie, '?state=NOTIFIED_NO_OFFER').expect(200)).body;
    expect(byState.total).toBe(0);
    // The summary is the whole scan's, whatever the filter.
    expect(byState.summary.byState.NO_ELIGIBLE_PROVIDER).toBe(3);
  });

  it('pages on the server', async () => {
    const category = await createCategory(ctx.prisma, 'Sayfa', { offerCreditCost: 1 });
    for (let i = 0; i < 5; i += 1) await live(category.id, 10 + i);

    const first = (await queue(superCookie, '?pageSize=2').expect(200)).body;
    const third = (await queue(superCookie, '?pageSize=2&page=3').expect(200)).body;
    expect(first).toMatchObject({ total: 5, page: 1, pageSize: 2, hasNextPage: true });
    expect(first.items).toHaveLength(2);
    expect(third).toMatchObject({ total: 5, page: 3, hasNextPage: false });
    expect(third.items).toHaveLength(1);
  });

  it('refuses unknown filters and page sizes past the cap', async () => {
    await queue(superCookie, '?state=HAS_OFFERS').expect(400);
    await queue(superCookie, '?priority=1%3D1').expect(400);
    await queue(superCookie, '?pageSize=101').expect(400);
    await queue(superCookie, '?page=0').expect(400);
  });

  it('marks the scan truncated past its cap and keeps the oldest', async () => {
    const category = await createCategory(ctx.prisma, 'Tavan', { offerCreditCost: 1 });
    const extra = 3;
    const base = Date.now() - 100 * HOUR;
    await ctx.prisma.serviceRequest.createMany({
      data: Array.from({ length: UNANSWERED_SCAN_CAP + extra }, (_, i) => ({
        categoryId: category.id,
        customerName: `Toplu ${i}`,
        customerPhone: `+90555${String(1_000_000 + i).padStart(7, '0')}`,
        city: 'İstanbul',
        district: 'Kadıköy',
        status: ServiceRequestStatus.APPROVED,
        // i = 0 is the oldest.
        approvedAt: new Date(base + i * 1000),
        submittedAt: new Date(base + i * 1000),
        qualityScore: 50,
      })),
    });

    const started = performance.now();
    const body = (await queue(superCookie, '?pageSize=1').expect(200)).body;
    console.info(`[G-10 PR-B load] cap scan ${UNANSWERED_SCAN_CAP + extra} candidates: ${(performance.now() - started).toFixed(0)} ms`);
    expect(body.scan).toEqual({
      candidates: UNANSWERED_SCAN_CAP + extra,
      classified: UNANSWERED_SCAN_CAP,
      truncated: true,
      cap: UNANSWERED_SCAN_CAP,
    });
    expect(body.total).toBe(UNANSWERED_SCAN_CAP);
    const oldest = await ctx.prisma.serviceRequest.findFirstOrThrow({ where: { customerName: 'Toplu 0' } });
    expect(body.items[0].id).toBe(oldest.id);
  }, 60_000);
});

describe('cost — a fixed number of queries, whatever the size', () => {
  const DELEGATES = ['serviceRequest', 'providerProfile', 'serviceRequestProviderExclusion', 'offer', 'notificationLog'] as const;
  const METHODS = ['findMany', 'findFirst', 'findUnique', 'findUniqueOrThrow', 'findFirstOrThrow', 'count', 'groupBy', 'aggregate'] as const;

  async function countQueries(run: () => Promise<unknown>) {
    const prisma = ctx.app.get(PrismaService) as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>;
    const spies = DELEGATES.flatMap((delegate) =>
      METHODS.filter((method) => typeof prisma[delegate]?.[method] === 'function').map((method) =>
        vi.spyOn(prisma[delegate]!, method),
      ),
    );
    try {
      await run();
      return {
        total: spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
        providerScans: (prisma.providerProfile!.findMany as unknown as { mock: { calls: unknown[] } }).mock.calls.length,
      };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  async function seed(requests: number, providers: number, categories: number) {
    const cats = await Promise.all(
      Array.from({ length: categories }, (_, i) => createCategory(ctx.prisma, `Yük ${i}`, { offerCreditCost: 1 })),
    );
    for (let i = 0; i < providers; i += 1) {
      await createDiscoverableProvider(ctx.prisma, { categoryId: cats[i % categories]!.id });
    }
    for (let i = 0; i < requests; i += 1) {
      await live(cats[i % categories]!.id, (i % 100) + 1);
    }
  }

  it('reads a page of 5 and a page of 100 with the same queries, one provider scan', async () => {
    await seed(120, 40, 6);

    const small = await countQueries(() => queue(superCookie, '?pageSize=5').expect(200));
    const large = await countQueries(() => queue(superCookie, '?pageSize=100').expect(200));

    // Delegate calls: count + candidates + offers + gate + exclusions +
    // providers + mails. The SQL statement count (nested loads included) is
    // pinned by the next test.
    expect(small.total).toBe(7);
    expect(large.total).toBe(small.total);
    expect(small.providerScans).toBe(1);
    expect(large.providerScans).toBe(1);
  }, 120_000);

  it('does not grow with the candidate count (load: 300 requests, 120 businesses, 12 categories)', async () => {
    await seed(10, 4, 2);
    const few = await countQueries(() => queue(superCookie).expect(200));
    await seed(290, 116, 10);

    const started = performance.now();
    const many = await countQueries(() => queue(superCookie).expect(200));
    const elapsed = performance.now() - started;
    const body = (await queue(superCookie, '?pageSize=1').expect(200)).body;

    expect(body.scan.candidates).toBe(300);
    expect(many.total).toBe(few.total);
    expect(many.providerScans).toBe(1);
    // Reported, not asserted against a wall clock (CI load varies).
    console.info(`[G-10 PR-B load] 300 candidates, 120 providers: ${many.total} queries, ${elapsed.toFixed(0)} ms`);
  }, 180_000);

  it('issues the same number of SQL statements for 10 and for 300 candidates (every statement, nested loads included)', async () => {
    // A client of its own with query events on: it counts what reaches
    // PostgreSQL — Prisma's separate statements for nested selects too — not
    // just delegate calls.
    const counted = new PrismaClient({ omit: DEFAULT_PROJECTION_OMIT, log: [{ emit: 'event', level: 'query' }] });
    let statements = 0;
    counted.$on('query', () => {
      statements += 1;
    });
    const service = new UnansweredRequestsService(counted as unknown as PrismaService);
    const measure = async () => {
      statements = 0;
      const started = performance.now();
      const scan = await service.scan();
      return { statements, ms: performance.now() - started, candidates: scan.candidates };
    };

    try {
      // Connect and warm the client first, so its own start-up statements are
      // never counted against either size.
      await counted.$connect();
      await service.scan();
      await seed(10, 4, 2);
      const few = await measure();
      await seed(290, 116, 10);
      const many = await measure();

      expect(few.candidates).toBe(10);
      expect(many.candidates).toBe(300);
      expect(many.statements).toBe(few.statements);
      expect(many.statements).toBeLessThanOrEqual(16);
      console.info(
        `[G-10 PR-B load] SQL statements per scan: ${few.statements} (10 candidates, ${few.ms.toFixed(0)} ms) / ${many.statements} (300 candidates, ${many.ms.toFixed(0)} ms)`,
      );
    } finally {
      await counted.$disconnect();
    }
  }, 180_000);

  it('the dashboard and the panel are fixed-cost too', async () => {
    await seed(60, 20, 4);
    const dashboard = await countQueries(() =>
      request(ctx.server).get('/dashboard/admin-summary').set('Cookie', superCookie).expect(200),
    );
    const target = await ctx.prisma.serviceRequest.findFirstOrThrow({ select: { id: true } });
    const reach = await countQueries(() => panel(superCookie, target.id).expect(200));

    expect(reach.providerScans).toBe(2); // the audience + the capped names
    expect(reach.total).toBeLessThanOrEqual(7);
    // Dashboard: its own counts plus one queue scan (one provider scan).
    expect(dashboard.providerScans).toBe(1);
  }, 120_000);
});

describe('RBAC and projection', () => {
  async function scene() {
    const category = await createCategory(ctx.prisma, 'Yetki', { offerCreditCost: 1 });
    const business = await provider(category.id);
    const target = await live(category.id, 30);
    await publish(target.id);
    await outbox.deliverPending();
    const profile = await ctx.prisma.providerProfile.findUniqueOrThrow({ where: { id: business.id } });
    return { target, business, profile };
  }

  it('REQUESTS_READ alone: the queue without mail counts, the panel without mails or businesses — keys absent', async () => {
    const { target, business, profile } = await scene();
    const cookie = await staff([AdminPermission.REQUESTS_READ]);

    const list = (await queue(cookie).expect(200)).body;
    expect(list.items[0]).not.toHaveProperty('notifications');
    expect(list.items[0]).toMatchObject({ state: 'NOTIFIED_NO_OFFER', eligibleProviderCount: 1 });

    const view = (await panel(cookie, target.id).expect(200)).body;
    expect(view).not.toHaveProperty('notifications');
    expect(view).not.toHaveProperty('providers');
    expect(view).toMatchObject({ state: 'NOTIFIED_NO_OFFER', live: true, eligibleProviderCount: 1, priority: 'OVER_24H' });

    for (const body of [JSON.stringify(list), JSON.stringify(view)]) {
      for (const secret of [business.id, profile.businessName, profile.contactName, profile.email!, profile.phone]) {
        expect(body).not.toContain(secret);
      }
      expect(body).not.toMatch(/maskedRecipient|dedupeKey|recipient/);
    }
  });

  it('NOTIFICATION_LOGS_READ adds the mail counts; PROVIDERS_READ adds the businesses; both add each one\'s mail status', async () => {
    const { target, business, profile } = await scene();

    const mails = await staff([AdminPermission.REQUESTS_READ, AdminPermission.NOTIFICATION_LOGS_READ]);
    expect((await queue(mails).expect(200)).body.items[0].notifications).toEqual({ pending: 0, sent: 1, failed: 0 });
    const mailView = (await panel(mails, target.id).expect(200)).body;
    expect(mailView.notifications).toEqual({ pending: 0, sent: 1, failed: 0, sentToEligible: 1 });
    expect(mailView).not.toHaveProperty('providers');

    const names = await staff([AdminPermission.REQUESTS_READ, AdminPermission.PROVIDERS_READ]);
    const nameView = (await panel(names, target.id).expect(200)).body;
    expect(nameView).not.toHaveProperty('notifications');
    expect(nameView.providers).toEqual({
      items: [{ id: business.id, businessName: profile.businessName }],
      total: 1,
      truncated: false,
    });
    expect(JSON.stringify(nameView)).not.toContain(profile.contactName);

    const both = await staff([
      AdminPermission.REQUESTS_READ,
      AdminPermission.PROVIDERS_READ,
      AdminPermission.NOTIFICATION_LOGS_READ,
    ]);
    expect((await panel(both, target.id).expect(200)).body.providers.items).toEqual([
      { id: business.id, businessName: profile.businessName, notificationStatus: 'SENT' },
    ]);
  });

  it('says nothing about businesses or mails for a request off the market', async () => {
    const { target } = await scene();
    await ctx.prisma.serviceRequest.update({ where: { id: target.id }, data: { status: ServiceRequestStatus.IN_REVIEW } });

    const view = (await panel(superCookie, target.id).expect(200)).body;
    expect(view).toMatchObject({ state: 'NOT_LIVE', live: false });
    for (const key of ['eligibleProviderCount', 'notifications', 'providers', 'priority', 'ageHours']) {
      expect(view).not.toHaveProperty(key);
    }
  });

  it('refuses a session without REQUESTS_READ, a customer, a provider and an anonymous caller; 404 for an unknown id', async () => {
    const { target } = await scene();
    const other = await staff([AdminPermission.DASHBOARD_READ, AdminPermission.NOTIFICATION_LOGS_READ]);
    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    const customerCookie = await loginAs(ctx.prisma, customer.id);
    const providerUser = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
    const providerCookie = await loginAs(ctx.prisma, providerUser.id);

    for (const cookie of [other, customerCookie, providerCookie]) {
      await queue(cookie).expect(403);
      await panel(cookie, target.id).expect(403);
    }
    await request(ctx.server).get('/admin/service-requests/unanswered').expect(401);
    await request(ctx.server).get(`/admin/service-requests/${target.id}/reach`).expect(401);
    await panel(superCookie, 'clzzzzzzzzzzzzzzzzzzzzzzz').expect(404);
  });
});

describe('the dashboard counts', () => {
  it('equal the queue views they link to, and are absent without REQUESTS_READ', async () => {
    const category = await createCategory(ctx.prisma, 'Pano', { offerCreditCost: 1 });
    const empty = await createCategory(ctx.prisma, 'Pano boş', { offerCreditCost: 1 });
    await provider(category.id);
    await live(empty.id, 2);
    await live(empty.id, 40);
    await live(category.id, 80);
    await live(category.id, 1);

    const summary = (await request(ctx.server).get('/dashboard/admin-summary').set('Cookie', superCookie).expect(200)).body;
    const noEligible = (await queue(superCookie, '?state=NO_ELIGIBLE_PROVIDER').expect(200)).body;
    const over24h = (await queue(superCookie, '?priority=AT_LEAST_24H').expect(200)).body;

    expect(summary.noEligibleProviderRequests).toBe(2);
    expect(summary.noEligibleProviderRequests).toBe(noEligible.total);
    expect(summary.unansweredOver24hRequests).toBe(2);
    expect(summary.unansweredOver24hRequests).toBe(over24h.total);
    expect(summary.unansweredScanTruncated).toBe(false);

    const dashboardOnly = await staff([AdminPermission.DASHBOARD_READ]);
    const narrow = (await request(ctx.server).get('/dashboard/admin-summary').set('Cookie', dashboardOnly).expect(200)).body;
    for (const key of ['noEligibleProviderRequests', 'unansweredOver24hRequests', 'unansweredScanTruncated']) {
      expect(narrow).not.toHaveProperty(key);
    }
  });
});
