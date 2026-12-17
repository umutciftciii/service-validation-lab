import { ProviderStatus, ServiceRequestStatus, UserRole } from '@prisma/client';
import catalog from '@taktic/shared/rejection-reasons.json';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createApprovedRequest,
  createCategory,
  createProviderProfile,
  createTestApp,
  createUser,
  loginAs,
  resetDatabase,
  type TestContext,
} from './harness';

/**
 * What somebody refused is told, and what they can do about it.
 *
 * - D3: the standard reason reaches the applicant and the customer; the
 *   operator's own words reach neither.
 * - M-02: a refused request is mailed to its customer once.
 * - H-04: a refused application is corrected and sent back by its owner, into
 *   the review queue, with the refusal kept in the history.
 */

const REASON = 'GIZLI-RET operatörün kendi cümlesi';
const NOTE = 'GIZLI-NOT telefonla arandı';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await ctx.app.close();
});
beforeEach(async () => {
  await resetDatabase(ctx.prisma);
  ctx.notifications.clear();
});

async function rootCookie() {
  const root = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
  return loginAs(ctx.prisma, root.id);
}

const patchProvider = (cookie: string, id: string, body: object) =>
  request(ctx.server).patch(`/providers/${id}/status`).set('Cookie', cookie).send(body);
const patchRequest = (cookie: string, id: string, body: object) =>
  request(ctx.server).patch(`/service-requests/${id}/status`).set('Cookie', cookie).send(body);
const resubmit = (cookie: string) =>
  request(ctx.server).post('/providers/me/application/resubmit').set('Cookie', cookie);

async function applicant(status: ProviderStatus = ProviderStatus.PENDING_REVIEW) {
  const owner = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
  const provider = await createProviderProfile(ctx.prisma, { userId: owner.id, status });
  return { owner, provider, cookie: await loginAs(ctx.prisma, owner.id) };
}

describe('the standard reason is required and comes from the list', () => {
  it('refuses a rejection without a code, or with one of the other list', async () => {
    const root = await rootCookie();
    const { provider } = await applicant();
    const category = await createCategory(ctx.prisma, 'Klima');
    const live = await createApprovedRequest(ctx.prisma, { categoryId: category.id });

    await patchProvider(root, provider.id, { status: 'REJECTED', rejectionReason: REASON }).expect(400);
    await patchProvider(root, provider.id, { status: 'REJECTED', rejectionCode: 'SPAM' }).expect(400);
    await patchRequest(root, live.id, { status: 'REJECTED', rejectionReason: REASON }).expect(400);
    await patchRequest(root, live.id, { status: 'REJECTED', rejectionCode: 'REGISTRATION_UNVERIFIED' }).expect(400);

    expect((await ctx.prisma.providerProfile.findUniqueOrThrow({ where: { id: provider.id } })).status).toBe('PENDING_REVIEW');
    expect((await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id: live.id } })).status).toBe('APPROVED');
    expect(ctx.notifications.sent).toHaveLength(0);
  });

  it('stores the label as the reason when the operator writes none', async () => {
    const root = await rootCookie();
    const { provider } = await applicant();
    await patchProvider(root, provider.id, { status: 'REJECTED', rejectionCode: 'CONTACT_UNREACHABLE' }).expect(200);
    expect(await ctx.prisma.providerProfile.findUniqueOrThrow({ where: { id: provider.id } })).toMatchObject({
      rejectionCode: 'CONTACT_UNREACHABLE',
      rejectionReason: catalog.provider.CONTACT_UNREACHABLE.label,
    });
  });
});

describe('a refused request (M-02)', () => {
  async function refused(code = 'WRONG_CATEGORY') {
    const root = await rootCookie();
    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    const category = await createCategory(ctx.prisma, 'Klima');
    const row = await createApprovedRequest(ctx.prisma, { categoryId: category.id, customerId: customer.id });
    await ctx.prisma.serviceRequest.update({ where: { id: row.id }, data: { customerEmail: customer.email } });
    const body = { status: 'REJECTED', rejectionCode: code, rejectionReason: REASON, moderationNote: NOTE };
    await patchRequest(root, row.id, body).expect(200);
    return { root, customer, row, body, cookie: await loginAs(ctx.prisma, customer.id) };
  }

  it('mails the customer once, with the standard reason and the next step', async () => {
    const { root, customer, row, body } = await refused();
    // A second decision on a refused request is refused itself.
    await patchRequest(root, row.id, body).expect(409);

    const sent = ctx.notifications.ofTemplate('request-rejected');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(customer.email);
    expect(sent[0]!.data).toMatchObject({
      reasonLabel: catalog.request.WRONG_CATEGORY.label,
      nextStep: catalog.request.WRONG_CATEGORY.nextStep,
    });
    expect(JSON.stringify(sent[0])).not.toMatch(/GIZLI/);
    const logs = await ctx.prisma.notificationLog.findMany({ where: { requestId: row.id, template: 'request-rejected' } });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.status).toBe('SENT');
  });

  it('shows the customer the reason on the list and the detail, and nothing the operator wrote', async () => {
    const { cookie, row } = await refused();
    const list = await request(ctx.server).get('/service-requests/my').set('Cookie', cookie).expect(200);
    const detail = await request(ctx.server).get(`/service-requests/my/${row.id}`).set('Cookie', cookie).expect(200);
    for (const body of [list.body[0], detail.body]) {
      expect(body.status).toBe(ServiceRequestStatus.REJECTED);
      expect(body.rejection).toEqual(catalog.request.WRONG_CATEGORY);
      expect(JSON.stringify(body)).not.toMatch(/GIZLI|WRONG_CATEGORY/);
    }
  });

  it('a request refused before the list existed shows no reason', async () => {
    const { cookie, row } = await refused();
    await ctx.prisma.serviceRequest.update({ where: { id: row.id }, data: { rejectionCode: null } });
    const detail = await request(ctx.server).get(`/service-requests/my/${row.id}`).set('Cookie', cookie).expect(200);
    expect(detail.body.rejection).toBeNull();
  });
});

describe('a refused application is sent back by its owner (H-04)', () => {
  async function rejectedApplicant() {
    const root = await rootCookie();
    const who = await applicant();
    await patchProvider(root, who.provider.id, {
      status: 'REJECTED',
      rejectionCode: 'REGISTRATION_UNVERIFIED',
      rejectionReason: REASON,
      moderationNote: NOTE,
    }).expect(200);
    return { root, ...who };
  }

  it('shows the owner the reason, and the mail links the application itself', async () => {
    const { provider, cookie } = await rejectedApplicant();
    const me = await request(ctx.server).get('/providers/me').set('Cookie', cookie).expect(200);
    expect(me.body.rejection).toEqual(catalog.provider.REGISTRATION_UNVERIFIED);
    expect(JSON.stringify(me.body)).not.toMatch(/GIZLI|REGISTRATION_UNVERIFIED/);

    const [mail] = ctx.notifications.ofTemplate('provider-application-rejected');
    expect(mail!.data).toMatchObject({
      reasonLabel: catalog.provider.REGISTRATION_UNVERIFIED.label,
      reapplyUrl: null,
    });
    expect(mail!.data!.correctUrl).toContain(`/providers/${provider.id}/edit`);
  });

  it('correct, send back: PENDING_REVIEW, in the admin queue, with the refusal in the history', async () => {
    const { root, provider, owner, cookie } = await rejectedApplicant();
    const category = await createCategory(ctx.prisma, 'Klima');

    await request(ctx.server)
      .patch(`/providers/${provider.id}`)
      .set('Cookie', cookie)
      .send({
        businessName: 'Düzeltilmiş İşletme',
        contactName: provider.contactName,
        phone: '05551234567',
        email: provider.email,
        city: 'Ankara',
        district: 'Çankaya',
        categoryIds: [category.id],
        serviceAreas: [{ city: 'Ankara', district: 'Çankaya' }],
      })
      .expect(200);
    // A save alone does not move the application.
    expect((await ctx.prisma.providerProfile.findUniqueOrThrow({ where: { id: provider.id } })).status).toBe('REJECTED');

    const sent = await resubmit(cookie).expect(200);
    expect(sent.body).toMatchObject({ status: 'PENDING_REVIEW', businessName: 'Düzeltilmiş İşletme', rejection: null });

    const queue = await request(ctx.server).get('/providers?status=PENDING_REVIEW').set('Cookie', root).expect(200);
    expect(JSON.stringify(queue.body)).toContain(provider.id);

    const history = await request(ctx.server)
      .get(`/providers/${provider.id}/status-history`)
      .set('Cookie', root)
      .expect(200);
    expect(history.body.items).toHaveLength(2);
    expect(history.body.items[0]).toMatchObject({
      actor: { id: owner.id },
      changes: [{ field: 'status', from: 'REJECTED', to: 'PENDING_REVIEW' }],
    });
    expect(history.body.items[1]).toMatchObject({
      changes: [{ field: 'status', from: 'PENDING_REVIEW', to: 'REJECTED' }],
      reason: REASON,
      note: NOTE,
    });
  });

  it('two clicks move it once', async () => {
    const { provider, cookie } = await rejectedApplicant();
    const statuses = (await Promise.all([resubmit(cookie), resubmit(cookie)])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(await ctx.prisma.providerStatusChange.count({ where: { providerId: provider.id, toStatus: 'PENDING_REVIEW' } })).toBe(1);
  });

  it.each([ProviderStatus.DRAFT, ProviderStatus.PENDING_REVIEW, ProviderStatus.APPROVED, ProviderStatus.SUSPENDED])(
    'is refused from %s',
    async (status) => {
      const { provider, cookie } = await applicant(status);
      const res = await resubmit(cookie).expect(409);
      expect(res.body.code).toBe('APPLICATION_NOT_REJECTED');
      expect((await ctx.prisma.providerProfile.findUniqueOrThrow({ where: { id: provider.id } })).status).toBe(status);
    },
  );

  it('is the owner’s door only: no session 401, a customer 403', async () => {
    await request(ctx.server).post('/providers/me/application/resubmit').expect(401);
    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    await resubmit(await loginAs(ctx.prisma, customer.id)).expect(403);
  });
});
