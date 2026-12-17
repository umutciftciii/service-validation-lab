import {
  AdminPermission,
  ProviderStatus,
  ServiceCategoryKind,
  ServiceRequestStatus,
  UserRole,
} from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createAdminWithPermissions,
  createApprovedRequest,
  createCategory,
  createDiscoverableProvider,
  createOfferPackage,
  createProviderProfile,
  createSelectQuestion,
  createTestApp,
  createUser,
  loginAs,
  resetDatabase,
  type TestContext,
} from './harness';

/**
 * A-02 — the writes that used to leave no trace of who made them: a request's
 * approval, refusal and completion, a purchase closed by hand, a category's
 * questions and routes, a provider's services. And A-07: a provider's details
 * corrected by staff. Each writes one row in its own transaction, names the
 * actor, and is read with the record's own permission.
 */

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await ctx.app.close();
});
beforeEach(async () => {
  await resetDatabase(ctx.prisma);
});

type Entry = {
  action: string;
  changes: Array<{ field: string; from: unknown; to: unknown }>;
  actor: { id: string; name: string | null; email?: string };
  actorKind?: string;
  question?: { id: string; name: string };
  reason: string | null;
  note: string | null;
};

async function staff(...permissions: AdminPermission[]) {
  const { admin } = await createAdminWithPermissions(ctx.prisma, permissions);
  return { admin, cookie: await loginAs(ctx.prisma, admin.id) };
}

async function history(path: string, cookie: string): Promise<Entry[]> {
  const response = await request(ctx.server).get(path).set('Cookie', cookie).expect(200);
  expect(response.body.total).toBe(response.body.items.length);
  return response.body.items;
}

async function liveRequest(status: ServiceRequestStatus = ServiceRequestStatus.SUBMITTED) {
  const category = await createCategory(ctx.prisma, 'Klima', { offerCreditCost: 2 });
  const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER, name: 'Ayşe Müşteri' });
  const row = await createApprovedRequest(ctx.prisma, { categoryId: category.id, customerId: customer.id });
  if (status !== ServiceRequestStatus.APPROVED) {
    await ctx.prisma.serviceRequest.update({ where: { id: row.id }, data: { status } });
  }
  return { customer, requestId: row.id };
}

describe('a request', () => {
  it('names who reviewed, approved and refused it, with the reason, and skips a save that moves nothing', async () => {
    const operator = await staff(AdminPermission.REQUESTS_READ, AdminPermission.REQUESTS_STATUS);
    const { requestId } = await liveRequest();
    const save = (body: object) =>
      request(ctx.server).patch(`/service-requests/${requestId}/status`).set('Cookie', operator.cookie).send(body);

    await save({ status: 'IN_REVIEW' }).expect(200);
    await save({ status: 'APPROVED', moderationNote: 'Arandı' }).expect(200);
    await save({ status: 'APPROVED' }).expect(200);
    await save({ status: 'REJECTED' }).expect(400);
    await save({ status: 'REJECTED', rejectionCode: 'OTHER', rejectionReason: 'Deneme kaydı' }).expect(200);
    await save({ status: 'APPROVED' }).expect(409);

    const items = await history(`/service-requests/${requestId}/history`, operator.cookie);
    expect(items.map((item) => item.changes)).toEqual([
      [{ field: 'status', from: 'APPROVED', to: 'REJECTED' }],
      [{ field: 'status', from: 'IN_REVIEW', to: 'APPROVED' }],
      [{ field: 'status', from: 'SUBMITTED', to: 'IN_REVIEW' }],
    ]);
    expect(items[0]!.reason).toBe('Deneme kaydı');
    expect(items[1]!.note).toBe('Arandı');
    for (const item of items) {
      expect(item.actorKind).toBe('STAFF');
      // The address needs ADMIN_USERS_READ.
      expect(item.actor).toEqual({ id: operator.admin.id, name: operator.admin.name });
    }

    const outsider = await staff(AdminPermission.CUSTOMERS_READ);
    await request(ctx.server).get(`/service-requests/${requestId}/history`).set('Cookie', outsider.cookie).expect(403);
    await request(ctx.server).get('/service-requests/yok/history').set('Cookie', operator.cookie).expect(404);
  });

  it('names the customer who cancelled it, and never their address', async () => {
    const reader = await staff(AdminPermission.REQUESTS_READ, AdminPermission.ADMIN_USERS_READ);
    const { customer, requestId } = await liveRequest(ServiceRequestStatus.APPROVED);
    const cookie = await loginAs(ctx.prisma, customer.id);
    await request(ctx.server).post(`/service-requests/${requestId}/cancel`).set('Cookie', cookie).send({}).expect(201);

    const items = await history(`/service-requests/${requestId}/history`, reader.cookie);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      actorKind: 'CUSTOMER',
      changes: [{ field: 'status', from: 'APPROVED', to: 'CANCELLED' }],
    });
    expect(items[0]!.actor).toEqual({ id: customer.id, name: 'Ayşe Müşteri' });
  });

  it('history rows cannot be changed or deleted', async () => {
    const operator = await staff(AdminPermission.REQUESTS_STATUS);
    const { requestId } = await liveRequest();
    await request(ctx.server)
      .patch(`/service-requests/${requestId}/status`)
      .set('Cookie', operator.cookie)
      .send({ status: 'IN_REVIEW' })
      .expect(200);
    const row = await ctx.prisma.recordAuditLog.findFirstOrThrow();
    await expect(ctx.prisma.recordAuditLog.update({ where: { id: row.id }, data: { note: 'x' } })).rejects.toThrow();
    await expect(ctx.prisma.recordAuditLog.delete({ where: { id: row.id } })).rejects.toThrow();
  });
});

it('a package purchase names who closed it; the refused second attempt adds nothing', async () => {
  const operator = await staff(
    AdminPermission.PACKAGE_PURCHASES_READ,
    AdminPermission.PACKAGE_PURCHASE_STATUS_WRITE,
    AdminPermission.ADMIN_USERS_READ,
  );
  const provider = await createProviderProfile(ctx.prisma, {});
  const pkg = await createOfferPackage(ctx.prisma, { creditAmount: 10, priceAmount: 5000 });
  const purchase = await ctx.prisma.packagePurchase.create({
    data: {
      providerId: provider.id,
      packageId: pkg.id,
      creditAmountSnapshot: 10,
      priceAmountSnapshot: 5000,
      packageNameSnapshot: pkg.name,
    },
  });
  const close = () =>
    request(ctx.server)
      .patch(`/package-purchases/${purchase.id}/status`)
      .set('Cookie', operator.cookie)
      .send({ status: 'CANCELLED', adminNote: 'Yanlış paket' });
  await close().expect(200);
  await close().expect(409);

  const items = await history(`/package-purchases/${purchase.id}/history`, operator.cookie);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    changes: [{ field: 'status', from: 'PENDING', to: 'CANCELLED' }],
    note: 'Yanlış paket',
    actor: { id: operator.admin.id, email: operator.admin.email },
  });
});

it('a category history carries its questions, their rules and routes, each naming the question', async () => {
  const operator = await staff(
    AdminPermission.CATALOG_READ,
    AdminPermission.QUESTIONS_READ,
    AdminPermission.QUESTIONS_WRITE,
    AdminPermission.QUESTIONS_DELETE,
  );
  const target = await createCategory(ctx.prisma, 'Klima Montaj');
  const router = await createCategory(ctx.prisma, 'Klima', { kind: ServiceCategoryKind.ROUTER });
  const send = (method: 'post' | 'patch' | 'put' | 'delete', path: string, body: object = {}) =>
    request(ctx.server)[method](path).set('Cookie', operator.cookie).send(body);

  const created = await send('post', `/categories/${router.id}/questions`, {
    key: 'is',
    label: 'Ne yapılacak?',
    type: 'SELECT',
    isRequired: true,
    isRouter: true,
    sortOrder: 10,
    options: [{ key: 'montaj', label: 'Montaj' }],
  }).expect(201);
  const id: string = created.body.id;
  await send('put', `/questions/${id}/router-rules`, {
    rules: [{ optionKey: 'montaj', targetCategorySlug: target.slug }],
  }).expect(200);
  await send('patch', `/questions/${id}`, { label: 'Hangi iş?' }).expect(200);
  await send('patch', `/questions/${id}`, { label: 'Hangi iş?' }).expect(200);
  await send('patch', `/questions/${id}/status`, { isActive: false }).expect(200);
  const later = await createSelectQuestion(ctx.prisma, {
    categoryId: router.id,
    key: 'sonra',
    label: 'Sonraki',
    sortOrder: 20,
    options: [{ key: 'a', label: 'A' }],
  });
  await send('put', `/questions/${later.id}/conditions`, {
    conditions: [{ sourceQuestionKey: 'is', expectedValues: ['montaj'] }],
  }).expect(200);

  // A refused write leaves nothing behind, and says why in Turkish.
  const refused = await send('post', `/categories/${router.id}/questions`, {
    key: 'is',
    label: 'Aynı anahtar',
    type: 'TEXT',
    isRequired: false,
    sortOrder: 30,
  }).expect(409);
  expect(refused.body).toMatchObject({ code: 'QUESTION_KEY_TAKEN' });

  const items = await history(`/admin/categories/${router.slug}/history`, operator.cookie);
  expect(items.map((item) => [item.action, item.question?.name])).toEqual([
    ['UPDATED', 'Sonraki'],
    ['STATUS_CHANGED', 'Hangi iş?'],
    ['UPDATED', 'Hangi iş?'],
    ['UPDATED', 'Ne yapılacak?'],
    ['CREATED', 'Ne yapılacak?'],
  ]);
  expect(items[0]!.changes).toEqual([{ field: 'questionConditions', from: null, to: 'Hangi iş?: montaj' }]);
  expect(items[1]!.changes).toEqual([{ field: 'questionActive', from: true, to: false }]);
  expect(items[2]!.changes).toEqual([{ field: 'questionLabel', from: 'Ne yapılacak?', to: 'Hangi iş?' }]);
  expect(items[3]!.changes).toEqual([{ field: 'questionRoutes', from: null, to: `montaj → ${target.name}` }]);
  expect(items[4]!.changes).toContainEqual({ field: 'questionOptions', from: null, to: 'Montaj (montaj)' });
  expect(items.every((item) => item.actor.id === operator.admin.id)).toBe(true);
});

describe('a provider', () => {
  const details = {
    businessName: 'Yılmaz Klima',
    contactName: 'Mehmet Yılmaz',
    phone: '0555 111 22 33',
    email: 'yeni@example.com',
    city: 'İstanbul',
    district: 'Kadıköy',
    addressNote: null,
    description: 'Klima bakım ve montaj.',
  };

  it('records services bound and removed by staff, once each', async () => {
    const operator = await staff(
      AdminPermission.PROVIDERS_READ,
      AdminPermission.PROVIDERS_READ_DETAIL,
      AdminPermission.PROVIDER_CATEGORIES_WRITE,
    );
    const category = await createCategory(ctx.prisma, 'Boya');
    const provider = await createProviderProfile(ctx.prisma, {});
    const add = () =>
      request(ctx.server)
        .post(`/providers/${provider.id}/service-categories`)
        .set('Cookie', operator.cookie)
        .send({ categoryId: category.id });
    const remove = () =>
      request(ctx.server)
        .delete(`/providers/${provider.id}/service-categories/${category.id}`)
        .set('Cookie', operator.cookie);
    expect((await add().expect(201)).body.created).toBe(true);
    expect((await add().expect(201)).body.created).toBe(false);
    expect((await remove().expect(200)).body.removed).toBe(true);
    expect((await remove().expect(200)).body.removed).toBe(false);

    const ref = { id: category.id, name: category.name };
    const items = await history(`/providers/${provider.id}/change-history`, operator.cookie);
    expect(items.map((item) => [item.action, item.changes])).toEqual([
      ['CATEGORY_REMOVED', [{ field: 'serviceCategory', from: ref, to: null }]],
      ['CATEGORY_ADDED', [{ field: 'serviceCategory', from: null, to: ref }]],
    ]);
  });

  it('has its details corrected by permitted staff, leaving services and areas alone', async () => {
    const operator = await staff(AdminPermission.PROVIDERS_READ_DETAIL, AdminPermission.PROVIDERS_WRITE);
    const category = await createCategory(ctx.prisma, 'Klima');
    const provider = await createDiscoverableProvider(ctx.prisma, { categoryId: category.id });
    const before = await ctx.prisma.providerProfile.findUniqueOrThrow({
      where: { id: provider.id },
      include: { serviceCategories: true, serviceAreas: true },
    });
    const save = (body: object, cookie = operator.cookie) =>
      request(ctx.server).patch(`/providers/${provider.id}/details`).set('Cookie', cookie).send(body);

    await save(details).expect(200);
    await save(details).expect(200);
    const after = await ctx.prisma.providerProfile.findUniqueOrThrow({
      where: { id: provider.id },
      include: { serviceCategories: true, serviceAreas: true },
    });
    expect(after).toMatchObject({ businessName: 'Yılmaz Klima', phone: '+905551112233', email: 'yeni@example.com' });
    expect(after.serviceCategories).toEqual(before.serviceCategories);
    expect(after.serviceAreas).toEqual(before.serviceAreas);
    expect(after.status).toBe(ProviderStatus.APPROVED);

    const items = await history(`/providers/${provider.id}/change-history`, operator.cookie);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ action: 'DETAILS_UPDATED', actor: { id: operator.admin.id } });
    expect(items[0]!.changes).toContainEqual({
      field: 'businessName',
      from: before.businessName,
      to: 'Yılmaz Klima',
    });

    await save({ ...details, district: 'Çankaya' }).expect(400);
    await save({ ...details, phone: '12' }).expect(400);
    await save({ ...details, email: 'yanlis' }).expect(400);
    const reader = await staff(AdminPermission.PROVIDERS_READ_DETAIL);
    await save(details, reader.cookie).expect(403);
    expect(await ctx.prisma.recordAuditLog.count()).toBe(1);
  });

  it('keeps a claimed profile’s e-mail frozen, for staff too', async () => {
    const operator = await staff(AdminPermission.PROVIDERS_WRITE);
    const provider = await createProviderProfile(ctx.prisma, {});
    await ctx.prisma.providerProfile.update({
      where: { id: provider.id },
      data: { claimedAt: new Date(), email: 'sahibi@example.com' },
    });
    const refused = await request(ctx.server)
      .patch(`/providers/${provider.id}/details`)
      .set('Cookie', operator.cookie)
      .send(details)
      .expect(409);
    expect(refused.body.code).toBe('PROVIDER_EMAIL_IMMUTABLE');
    await request(ctx.server)
      .patch(`/providers/${provider.id}/details`)
      .set('Cookie', operator.cookie)
      .send({ ...details, email: 'sahibi@example.com' })
      .expect(200);
  });
});
