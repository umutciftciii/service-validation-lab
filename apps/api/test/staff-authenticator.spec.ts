import { randomBytes } from 'node:crypto';
import { UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TEST_ACCOUNT_PASSWORD } from './fixture-password';
import { decodeBase32, encodeBase32, matchTotp, totpCode, totpStep } from '../src/modules/auth/totp';
import { open, seal } from '../src/modules/auth/staff-authenticator.crypto';
import { pendingSetupCode } from '../src/modules/auth/staff-authenticator.service';
import { resetStaffAuthenticatorOnHost } from '../src/scripts/reset-staff-authenticator';
import {
  createUser,
  createTestApp,
  loginAs,
  resetAuthThrottle,
  resetDatabase,
  type TestContext,
} from './harness';

/** ADMIN-MFA-001: no staff session works before its second factor. */
describe('staff authenticator', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    resetAuthThrottle(ctx.app);
    ctx.notifications.clear();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const cookieOf = (response: request.Response) => String(response.headers['set-cookie']?.[0]).split(';')[0]!;

  async function password(user: { email: string | null }, rememberMe = false) {
    resetAuthThrottle(ctx.app);
    const response = await request(ctx.server)
      .post('/auth/login')
      .send({ email: user.email, password: TEST_ACCOUNT_PASSWORD, rememberMe })
      .expect(201);
    return { cookie: cookieOf(response), body: response.body };
  }

  const get = (path: string, cookie: string) => request(ctx.server).get(path).set('Cookie', cookie);
  const post = (path: string, cookie: string, body: object = {}) =>
    request(ctx.server).post(path).set('Cookie', cookie).send(body);
  const codeNow = (secret: string, offset = 0) => totpCode(secret, totpStep(new Date()) + offset);

  const mailedCodes = (user: { email: string | null }) =>
    ctx.notifications
      .ofTemplate('staff-authenticator-setup')
      .filter((message) => message.to === user.email)
      .map((message) => message.data!.setupCode!);

  /** Types the code the newest sign-in was mailed, and reads what it opened. */
  async function openSetup(user: { email: string | null }, cookie: string) {
    await post('/auth/mfa/setup-code', cookie, { code: mailedCodes(user).at(-1) }).expect(200);
    return get('/auth/mfa', cookie).expect(200);
  }

  /** Signs in and sets an authenticator up, with the code of the previous step so the current one stays unused. */
  async function enrol(role: UserRole = UserRole.SUPER_ADMIN) {
    const user = await createUser(ctx.prisma, { role, password: TEST_ACCOUNT_PASSWORD });
    const { cookie } = await password(user);
    const { body } = await openSetup(user, cookie);
    const done = await post('/auth/mfa/enrol', cookie, { code: codeNow(body.secret, -1) }).expect(200);
    return { user, secret: body.secret as string, recoveryCodes: body.recoveryCodes as string[], pending: cookie, cookie: cookieOf(done) };
  }

  it('computes the codes of RFC 6238 and of the QR contract', () => {
    const secret = encodeBase32(Buffer.from('12345678901234567890'));
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(decodeBase32(secret).toString()).toBe('12345678901234567890');
    // Appendix B, SHA-1, last six digits.
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']] as const) {
      expect(totpCode(secret, totpStep(new Date(seconds * 1000)))).toBe(code);
    }
    const at = new Date(1234567890 * 1000);
    expect(matchTotp(secret, '005924', new Date(at.getTime() + 30_000))).toBe(totpStep(at));
    expect(matchTotp(secret, '005924', new Date(at.getTime() + 90_000))).toBeNull();
    for (let i = 0; i < 20; i += 1) {
      const bytes = randomBytes(20);
      expect(decodeBase32(encodeBase32(bytes)).equals(bytes)).toBe(true);
    }
  });

  it('opens a sealed value for its owner only', () => {
    const sealed = seal('a', 'secret');
    expect(sealed).not.toContain('secret');
    expect(open('a', sealed)).toBe('secret');
    expect(() => open('b', sealed)).toThrow();
  });

  it.each([UserRole.ADMIN, UserRole.SUPER_ADMIN])('treats a %s who only gave the password as signed out', async (role) => {
    const user = await createUser(ctx.prisma, { role, password: TEST_ACCOUNT_PASSWORD });
    const { cookie, body } = await password(user);
    expect(body.mfaRequired).toBe(true);
    for (const path of ['/auth/me', '/auth/session', '/admin/me/permissions', '/users', '/auth/mfa/authenticator']) {
      await get(path, cookie).expect(401);
    }
    await post('/auth/session/touch', cookie).expect(401);
    await post('/auth/mfa/authenticator/reset', cookie, { code: '123456' }).expect(401);
  });

  it('asks customers and providers for nothing', async () => {
    for (const role of [UserRole.CUSTOMER, UserRole.PROVIDER]) {
      const user = await createUser(ctx.prisma, { role, password: TEST_ACCOUNT_PASSWORD });
      const { cookie, body } = await password(user);
      expect(body).not.toHaveProperty('mfaRequired');
      await get('/auth/me', cookie).expect(200);
      await get('/auth/mfa', cookie).expect(401);
    }
  });

  it('sets up an authenticator, stores no secret in the clear, and retires the pending id', async () => {
    const user = await createUser(ctx.prisma, { role: UserRole.ADMIN, password: TEST_ACCOUNT_PASSWORD });
    const { cookie } = await password(user);
    const first = await openSetup(user, cookie);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toMatchObject({ step: 'ENROL' });
    expect(first.body.recoveryCodes).toHaveLength(10);
    expect(first.body.otpauthUrl).toContain(`secret=${first.body.secret}`);
    // A reload shows the same secret; another sign-in does not.
    expect((await get('/auth/mfa', cookie)).body).toEqual(first.body);
    const other = await password(user);
    expect((await openSetup(user, other.cookie)).body.secret).not.toBe(first.body.secret);

    const wrong = await post('/auth/mfa/enrol', cookie, { code: '12345' }).expect(422);
    expect(wrong.body.code).toBe('MFA_CODE_INVALID');
    const done = await post('/auth/mfa/enrol', cookie, { code: codeNow(first.body.secret).replace(/(...)/, '$1 ') }).expect(200);
    await get('/auth/me', cookieOf(done)).expect(200);
    await get('/auth/me', cookie).expect(401);
    await get('/auth/mfa', cookie).expect(401);

    const stored = JSON.stringify({
      a: await ctx.prisma.staffAuthenticator.findMany(),
      c: await ctx.prisma.staffRecoveryCode.findMany(),
      s: await ctx.prisma.session.findMany(),
    });
    expect(stored).not.toContain(first.body.secret);
    expect(stored).not.toContain(first.body.recoveryCodes[0].replace(/-/g, ''));

    // The second window was still setting up: its secret no longer counts.
    expect((await get('/auth/mfa', other.cookie).expect(200)).body).toEqual({ step: 'VERIFY' });
    await post('/auth/mfa/enrol', other.cookie, { code: '000000' }).expect((res) => {
      expect([409, 422]).toContain(res.status);
    });
  });

  it('shows no authenticator to somebody who only knows the password', async () => {
    const user = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN, password: TEST_ACCOUNT_PASSWORD });
    const { cookie } = await password(user);
    const status = await get('/auth/mfa', cookie).expect(200);
    expect(status.body).toEqual({ step: 'MAIL', email: expect.stringContaining('*') });
    const [code] = mailedCodes(user);
    expect(code).toMatch(/^\d{8}$/);
    expect(JSON.stringify(await ctx.prisma.session.findMany())).not.toContain(code);
    expect(JSON.stringify(await ctx.prisma.notificationLog.findMany())).not.toContain(code);
    expect(await pendingSetupCode(ctx.prisma, user.email!, new Date())).toBe(code);

    // Setting up without the code, with a wrong one, and with another sign-in's.
    await post('/auth/mfa/enrol', cookie, { code: '123456' }).expect(409);
    const other = await password(user);
    const newest = mailedCodes(user).at(-1)!;
    expect(newest).not.toBe(code);
    await post('/auth/mfa/setup-code', cookie, { code: newest }).expect(422);
    expect((await get('/auth/mfa', cookie)).body.step).toBe('MAIL');
    for (let i = 0; i < 4; i += 1) await post('/auth/mfa/setup-code', cookie, { code: '00000000x' }).expect(422);
    // Five wrong ones lock the account's step, the right code included, in every window.
    resetAuthThrottle(ctx.app);
    await post('/auth/mfa/setup-code', cookie, { code }).expect(429);
    await post('/auth/mfa/setup-code', other.cookie, { code: newest }).expect(429);
    expect(await ctx.prisma.staffAuthenticator.count()).toBe(0);
  });

  it('mails nothing to an account that has an authenticator, nor to a customer', async () => {
    const { user } = await enrol();
    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER, password: TEST_ACCOUNT_PASSWORD });
    ctx.notifications.clear();
    const { cookie } = await password(user);
    await password(customer);
    expect(ctx.notifications.ofTemplate('staff-authenticator-setup')).toHaveLength(0);
    await post('/auth/mfa/setup-code', cookie, { code: '12345678' }).expect(409);
    expect(await pendingSetupCode(ctx.prisma, user.email!, new Date())).toBeNull();
  });

  it('refuses the same code twice, also at the same moment', async () => {
    const { user, secret } = await enrol();
    const sessions = [await password(user), await password(user), await password(user)];
    const code = codeNow(secret);
    const results = await Promise.all(sessions.map(({ cookie }) => post('/auth/mfa/verify', cookie, { code })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 422, 422]);
  });

  it('accepts a recovery code once and never shows the codes again', async () => {
    const { user, recoveryCodes } = await enrol();
    const typed = recoveryCodes[3]!.toLowerCase().replace(/-/g, ' ');
    const first = await password(user);
    const done = await post('/auth/mfa/verify', first.cookie, { code: typed }).expect(200);
    const own = await get('/auth/mfa/authenticator', cookieOf(done)).expect(200);
    expect(own.body).toMatchObject({ recoveryCodesLeft: 9, lastReset: null });
    expect(own.body.enrolledAt).toBeTruthy();
    const second = await password(user);
    await post('/auth/mfa/verify', second.cookie, { code: typed }).expect(422);
  });

  it('locks the code step after five wrong codes, whatever session they come from', async () => {
    const { user, secret } = await enrol();
    for (let i = 0; i < 5; i += 1) {
      const { cookie } = await password(user);
      await post('/auth/mfa/verify', cookie, { code: 'not-a-code' }).expect(422);
    }
    const { cookie } = await password(user);
    resetAuthThrottle(ctx.app);
    const refused = await post('/auth/mfa/verify', cookie, { code: codeNow(secret) }).expect(429);
    expect(refused.body.code).toBe('AUTH_TEMPORARILY_LOCKED');
  });

  it('gives the second step half an hour, even to a remembered session', async () => {
    const user = await createUser(ctx.prisma, { role: UserRole.ADMIN, password: TEST_ACCOUNT_PASSWORD });
    const { cookie } = await password(user, true);
    await get('/auth/mfa', cookie).expect(200);
    await ctx.prisma.session.updateMany({ data: { createdAt: new Date(Date.now() - 31 * 60 * 1000) } });
    const late = await get('/auth/mfa', cookie).expect(401);
    expect(late.body.code).toBe('MFA_SESSION_EXPIRED');
  });

  it('keeps "Beni hatırla" through the second step', async () => {
    const { user, secret } = await enrol();
    const { cookie } = await password(user, true);
    const done = await post('/auth/mfa/verify', cookie, { code: codeNow(secret) }).expect(200);
    expect(String(done.headers['set-cookie'])).toContain('Max-Age=');
  });

  it('lets the owner start over with a code, ending every session', async () => {
    const { user, secret, cookie } = await enrol();
    await post('/auth/mfa/authenticator/reset', cookie, { code: 'wrong' }).expect(422);
    await post('/auth/mfa/authenticator/reset', cookie, { code: codeNow(secret) }).expect(200);
    await get('/auth/me', cookie).expect(401);
    const next = await password(user);
    expect((await get('/auth/mfa', next.cookie)).body.step).toBe('MAIL');
  });

  it('lets a super admin reset a colleague, and nobody else', async () => {
    const { user, cookie } = await enrol(UserRole.ADMIN);
    const path = `/users/${user.id}/authenticator/reset`;
    await post(path, cookie).expect(403);
    const superAdmin = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN, name: 'Nöbetçi' });
    const superCookie = await loginAs(ctx.prisma, superAdmin.id);
    await post(`/users/${superAdmin.id}/authenticator/reset`, superCookie).expect(409);
    await post(path, superCookie).expect(200);
    await post(path, superCookie).expect(409);
    await get('/auth/me', cookie).expect(401);
    const detail = await get(`/users/${user.id}`, superCookie).expect(200);
    expect(detail.body.authenticator).toMatchObject({
      enrolledAt: null,
      recoveryCodesLeft: 0,
      lastReset: { action: 'RESET_BY_SUPER_ADMIN', byName: 'Nöbetçi' },
    });
    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    await post(`/users/${customer.id}/authenticator/reset`, superCookie).expect(404);
  });

  it('can be reset on the host, with a dry run first', async () => {
    const { user, cookie } = await enrol();
    expect(await resetStaffAuthenticatorOnHost(ctx.prisma, user.email!, false)).toBe('would-reset');
    await get('/auth/me', cookie).expect(200);
    expect(await resetStaffAuthenticatorOnHost(ctx.prisma, user.email!, true)).toBe('reset');
    await get('/auth/me', cookie).expect(401);
    expect(await resetStaffAuthenticatorOnHost(ctx.prisma, user.email!, true)).toBe('none');
    expect(await resetStaffAuthenticatorOnHost(ctx.prisma, 'nobody@example.test', true)).toBe('not-staff');
  });
});
