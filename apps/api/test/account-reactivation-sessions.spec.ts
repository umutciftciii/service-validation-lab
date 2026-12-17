import { UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, createUser, loginAs, resetDatabase, type TestContext } from './harness';

/**
 * A-01. An inactive account's session is refused, but its row used to stay
 * alive: switching the account back on signed every old cookie in again.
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

describe.each([
  { kind: 'customer', role: UserRole.CUSTOMER, path: 'customers' },
  { kind: 'staff', role: UserRole.ADMIN, path: 'users' },
])('reactivating a $kind account', ({ role, path }) => {
  async function fixture() {
    const root = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
    const rootCookie = await loginAs(ctx.prisma, root.id);
    const target = await createUser(ctx.prisma, { role });
    const switchTo = (isActive: boolean) =>
      request(ctx.server)
        .patch(`/${path}/${target.id}/status`)
        .set('Cookie', rootCookie)
        .send({ isActive })
        .expect(200);
    const me = (cookie: string) => request(ctx.server).get('/auth/me').set('Cookie', cookie);
    return { target, rootCookie, switchTo, me };
  }

  it('leaves no cookie from before working', async () => {
    const { target, rootCookie, switchTo, me } = await fixture();
    const oldCookies = [await loginAs(ctx.prisma, target.id), await loginAs(ctx.prisma, target.id)];
    await me(oldCookies[0]!).expect(200);

    await switchTo(false);
    expect(await ctx.prisma.session.count({ where: { userId: target.id, revokedAt: null } })).toBe(0);

    await switchTo(true);
    for (const cookie of oldCookies) await me(cookie).expect(401);

    // A new sign-in works, and nobody else was signed out.
    await me(await loginAs(ctx.prisma, target.id)).expect(200);
    await me(rootCookie).expect(200);
  });

  it('also ends a session that outlived the switch-off', async () => {
    const { target, switchTo, me } = await fixture();
    await switchTo(false);
    // A sign-in that raced the switch, or an account switched off before A-01.
    const straggler = await loginAs(ctx.prisma, target.id);

    await switchTo(true);
    await me(straggler).expect(401);
  });

  it('a repeated save of the same status signs nobody out', async () => {
    const { target, switchTo, me } = await fixture();
    const cookie = await loginAs(ctx.prisma, target.id);
    await switchTo(true);
    await me(cookie).expect(200);
  });
});
