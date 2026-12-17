import { UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createCategory,
  createTestApp,
  createUser,
  loginAs,
  resetDatabase,
  serviceRequestPayload,
  type TestContext,
} from './harness';

/**
 * What `POST /service-requests` says back. Anybody may call it, so the answer
 * is a closed list of keys: the stored row, with its account id and contact
 * details, stays inside.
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

const KEYS = ['id', 'qualityLabel', 'qualityTips', 'requestNumber', 'status'];

describe('the public create answer', () => {
  it('names the request and nothing about the account or the contact, to a guest', async () => {
    const category = await createCategory(ctx.prisma, 'Klima');
    const payload = serviceRequestPayload(category.slug);
    const response = await request(ctx.server).post('/service-requests').send(payload).expect(201);

    expect(Object.keys(response.body).sort()).toEqual(KEYS);
    const row = await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id: response.body.id } });
    expect(response.body.requestNumber).toBe(row.requestNumber);
    expect(response.body.status).toBe(row.status);
    expect(row.customerId).not.toBeNull();
    const answer = JSON.stringify(response.body);
    for (const secret of [row.customerId!, row.customerPhone, row.customerEmail!, row.customerName]) {
      expect(answer).not.toContain(secret);
    }
  });

  it('is the same list of keys for a signed-in customer', async () => {
    const category = await createCategory(ctx.prisma, 'Klima');
    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    const response = await request(ctx.server)
      .post('/service-requests')
      .set('Cookie', await loginAs(ctx.prisma, customer.id))
      .send(serviceRequestPayload(category.slug))
      .expect(201);
    expect(Object.keys(response.body).sort()).toEqual(KEYS);
  });
});
