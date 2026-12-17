import { UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, createUser, loginAs, resetDatabase, type TestContext } from './harness';

/**
 * Registration writes the account and its first session together.
 *
 * Written apart, a failure between them left an account behind while the
 * visitor read an error; trying again then answered "this address is taken".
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

afterEach(allowSessions);

/** Makes PostgreSQL refuse every new session, as a failing write would. */
async function refuseSessions() {
  await ctx.prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_refuse_session() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'test: session write refused'; END $$ LANGUAGE plpgsql
  `);
  await ctx.prisma.$executeRawUnsafe(`
    CREATE TRIGGER test_refuse_session BEFORE INSERT ON "Session"
    FOR EACH ROW EXECUTE FUNCTION test_refuse_session()
  `);
}

async function allowSessions() {
  await ctx.prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_refuse_session ON "Session"');
  await ctx.prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_refuse_session()');
}

describe.each([
  ['customer', UserRole.CUSTOMER],
  ['provider', UserRole.PROVIDER],
])('POST /auth/register-%s', (kind, role) => {
  const body = {
    name: 'Ayşe Yılmaz',
    email: 'atomik@example.com',
    phone: '+905321112233',
    password: 'Guclu-Sifre-2026!',
  };

  it('leaves no account behind when the session cannot be written, so the retry succeeds', async () => {
    await refuseSessions();
    await request(ctx.server).post(`/auth/register-${kind}`).send(body).expect(500);
    expect(await ctx.prisma.user.count({ where: { email: body.email } })).toBe(0);

    await allowSessions();
    await request(ctx.server).post(`/auth/register-${kind}`).send(body).expect(201);
    const user = await ctx.prisma.user.findFirstOrThrow({ where: { email: body.email } });
    expect(user.role).toBe(role);
    expect(user.lastLoginAt).not.toBeNull();
    expect(await ctx.prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
  });

  it('keeps the session the browser already had when the registration fails', async () => {
    const existing = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    const cookie = await loginAs(ctx.prisma, existing.id);

    await refuseSessions();
    await request(ctx.server)
      .post(`/auth/register-${kind}`)
      .set('Cookie', cookie)
      .send(body)
      .expect(500);

    await allowSessions();
    await request(ctx.server).get('/auth/me').set('Cookie', cookie).expect(200);
  });
});
