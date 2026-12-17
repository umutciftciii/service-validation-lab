import { ServiceCategoryKind, ServiceRequestStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RequestReminderService } from '../src/modules/request-lifecycle/request-reminder.service';
import { ShowcaseLeadSlaService } from '../src/modules/showcase/showcase-lead-sla.service';
import {
  createApprovedRequest,
  createApprovedShowcaseCard,
  createCategory,
  createDiscoverableProvider,
  createLiveShowcasePlacement,
    createShowcasePackage,
  createTestApp,
  createUser,
  loginAs,
  proveShowcaseLeadPhone,
  resetDatabase,
  showcaseLeadPayload,
  type TestContext,
} from './harness';

/**
 * One lock order for everything that ends a request: the request row first,
 * then its round or its vitrin lead.
 *
 * A cancel, a completion and an expiry already write in that order. A writer
 * that takes the round or the lead first and then waits for the request closes
 * a cycle with them, which PostgreSQL ends with a deadlock (40P01): one side is
 * killed, a customer's click becomes a 500 or a scheduled run fails.
 *
 * Every case builds the dangerous interleaving on purpose: a test transaction
 * makes the cancel's first write, the writer under test is parked behind it on
 * the request row, and the cancel's second row must still be free.
 */
let ctx: TestContext;
let reminder: RequestReminderService;
let sla: ShowcaseLeadSlaService;

const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  ctx = await createTestApp();
  reminder = ctx.app.get(RequestReminderService);
  sla = ctx.app.get(ShowcaseLeadSlaService);
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await resetDatabase(ctx.prisma);
  ctx.notifications.clear();
});

/** Waits until a backend is queued on a lock for a statement on the request. */
async function waitUntilParkedOnRequest() {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const rows = await ctx.prisma.$queryRaw<{ query: string }[]>`
      SELECT query
      FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `;
    if (rows.some((row) => /(UPDATE|FROM) ("public"\.)?"ServiceRequest"/.test(row.query))) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for the writer to park on the request row');
}

/**
 * Cancels the request the way the application does, with `writer` started
 * between the cancel's first and second write.
 */
async function cancelAround<T>(
  requestId: string,
  second: { table: 'ServiceRequestMatchRound' | 'ShowcaseLead'; id: string },
  writer: () => Promise<T>,
): Promise<T> {
  let started: Promise<T> | undefined;
  await ctx.prisma.$transaction(
    async (tx) => {
      await tx.serviceRequest.update({
        where: { id: requestId },
        data: { status: ServiceRequestStatus.CANCELLED, cancelledAt: new Date() },
      });
      started = writer();
      // Observed below; this only keeps a failure from being unhandled.
      started.catch(() => undefined);
      await waitUntilParkedOnRequest();
      // NOWAIT: fail here rather than build the deadlock.
      if (second.table === 'ShowcaseLead') {
        await tx.$queryRaw`SELECT id FROM "ShowcaseLead" WHERE id = ${second.id} FOR NO KEY UPDATE NOWAIT`;
      } else {
        await tx.$queryRaw`SELECT id FROM "ServiceRequestMatchRound" WHERE id = ${second.id} FOR NO KEY UPDATE NOWAIT`;
      }
    },
    { timeout: 30_000 },
  );
  return started!;
}

async function breachedLead(breachedAt: Date) {
  const category = await createCategory(ctx.prisma, 'Klima', {
    kind: ServiceCategoryKind.LEAF,
    offerCreditCost: 2,
  });
  const ownerUser = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
  const owner = await createDiscoverableProvider(ctx.prisma, {
    userId: ownerUser.id,
    categoryId: category.id,
    areas: [{ city: 'İstanbul', district: null }],
  });
  const { card, version } = await createApprovedShowcaseCard(ctx.prisma, {
    providerId: owner.id,
    categoryId: category.id,
  });
  const pkg = await createShowcasePackage(ctx.prisma);
  await createLiveShowcasePlacement(ctx, {
    providerId: owner.id,
    cardId: card.id,
    versionId: version.id,
    packageId: pkg.id,
  });
  const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
  const customerCookie = await loginAs(ctx.prisma, customer.id);
  const payload = showcaseLeadPayload(category.slug);
  await proveShowcaseLeadPhone(ctx.prisma, payload.customerPhone as string);
  await request(ctx.server)
    .post(`/showcase/cards/${card.id}/leads`)
    .set('Cookie', customerCookie)
    .send({ ...payload, useAlternateContact: true })
    .expect(201);

  const { id } = await ctx.prisma.showcaseLead.findFirstOrThrow({});
  await ctx.prisma.showcaseLead.update({
    where: { id },
    data: { slaDueAt: new Date(Date.now() - 60_000) },
  });
  expect((await sla.execute()).breached).toBe(1);
  const lead = await ctx.prisma.showcaseLead.update({ where: { id }, data: { breachedAt } });
  return { lead, requestId: lead.requestId, customerCookie };
}

describe('lock order: request before its round or lead', () => {
  it('the reminder queues on the request before it claims the round, then leaves the cancelled request alone', async () => {
    const category = await createCategory(ctx.prisma, 'Boya');
    const created = await createApprovedRequest(ctx.prisma, {
      categoryId: category.id,
      approvedAt: new Date(Date.now() - 8 * DAY),
    });
    const { currentRoundId } = await ctx.prisma.serviceRequest.findUniqueOrThrow({
      where: { id: created.id },
      select: { currentRoundId: true },
    });

    const result = await cancelAround(
      created.id,
      { table: 'ServiceRequestMatchRound', id: currentRoundId! },
      () => reminder.execute(),
    );

    expect(result).toMatchObject({ processed: 1, reminded: 0, skipped: 1 });
    const round = await ctx.prisma.serviceRequestMatchRound.findUniqueOrThrow({
      where: { id: currentRoundId! },
    });
    expect(round.reminderSentAt).toBeNull();
    expect(ctx.notifications.ofTemplate('request-expiring')).toHaveLength(0);
  });

  it.each(['RELEASE', 'KEEP_CLOSED'])(
    'the fallback decision %s queues on the request before it touches the lead',
    async (decision) => {
      const { lead, requestId, customerCookie } = await breachedLead(new Date());

      const answered = await cancelAround(requestId, { table: 'ShowcaseLead', id: lead.id }, () =>
        request(ctx.server)
          .post(`/service-requests/${requestId}/showcase-fallback`)
          .set('Cookie', customerCookie)
          .send({ decision })
          .then((response) => response),
      );

      expect(answered.status).toBeLessThan(500);
      const after = await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect(after.status).toBe(ServiceRequestStatus.CANCELLED);
    },
  );

  it('the abandoned-lead sweep queues on the request before it closes the lead', async () => {
    const { lead, requestId } = await breachedLead(new Date(Date.now() - 60 * DAY));

    const result = await cancelAround(requestId, { table: 'ShowcaseLead', id: lead.id }, () =>
      sla.closeAbandonedLeads(),
    );

    expect(result).toEqual({ closed: 1 });
    const after = await ctx.prisma.showcaseLead.findUniqueOrThrow({ where: { id: lead.id } });
    expect(after.status).toBe('CLOSED_UNANSWERED');
  });

  it("somebody else's fallback decision does not wait on the request row", async () => {
    const { requestId } = await breachedLead(new Date());
    const stranger = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    const strangerCookie = await loginAs(ctx.prisma, stranger.id);

    await ctx.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ServiceRequest" WHERE id = ${requestId} FOR UPDATE`;
        await request(ctx.server)
          .post(`/service-requests/${requestId}/showcase-fallback`)
          .set('Cookie', strangerCookie)
          .send({ decision: 'RELEASE' })
          .expect(404);
      },
      { timeout: 30_000 },
    );
  });
});
