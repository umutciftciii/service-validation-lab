import { Logger } from '@nestjs/common';
import { CustomerOrigin, NotificationStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CUSTOMER_ACTIVATION_MAX_PER_WINDOW,
  CUSTOMER_ACTIVATION_RESEND_COOLDOWN_MINUTES,
} from '../src/modules/customer-activation/customer-activation.constants';
import { generateFixturePassword, TEST_ACCOUNT_PASSWORD } from './fixture-password';
import {
  createCategory,
  createTestApp,
  createUser,
  loginAs,
  resetAuthThrottle,
  resetDatabase,
  serviceRequestPayload,
  type TestContext,
  storedRequest,
} from './harness';

/**
 * TT-ACT-001 PR-1 (Board decisions B-ASF-01/02, 2026-12-12).
 *
 * - The activation-mail cooldown: inside it no second mail is produced and the
 *   live link is not voided; after it a new one is; a FAILED send holds
 *   nothing.
 * - Rule 1: an e-mail OR a telephone collision creates neither an account nor
 *   a request, through registration and through a guest request alike.
 * - Rule 2: an account that was never activated cannot sign in, and the
 *   sign-in screen's "send it again" reaches it — without the endpoint telling
 *   anybody which addresses are in that state.
 * - Rule 3 (A): no request without an account, and a failed mail leaves the
 *   request, the account and the way back intact.
 * - The structured log lines carry no address, number, name, token or link.
 */

const PASSWORD = generateFixturePassword();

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
  resetAuthThrottle(ctx.app);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const activationMails = () => ctx.notifications.ofTemplate('customer-activation');

function tokenOf(url: string): string {
  return new URL(url).searchParams.get('token') ?? '';
}

async function claimableCustomer(overrides: { email?: string; phone?: string } = {}) {
  return createUser(ctx.prisma, {
    role: UserRole.CUSTOMER,
    password: null,
    customerOrigin: CustomerOrigin.AUTO_CREATED_REQUEST,
    ...overrides,
  });
}

function resend(email: string) {
  return request(ctx.server).post('/auth/activation/resend').send({ email });
}

async function guestRequest(overrides: Record<string, unknown> = {}) {
  const category = await createCategory(ctx.prisma);
  return request(ctx.server).post('/service-requests').send(serviceRequestPayload(category.slug, overrides));
}

/** Moves every activation token and audit row of this customer past the cooldown. */
async function outlastCooldown(customerId: string) {
  const past = new Date(Date.now() - (CUSTOMER_ACTIVATION_RESEND_COOLDOWN_MINUTES + 1) * 60 * 1000);
  await ctx.prisma.customerActivationToken.updateMany({ where: { customerId }, data: { createdAt: past } });
  await ctx.prisma.notificationLog.updateMany({
    where: { userId: customerId, template: 'customer-activation' },
    data: { createdAt: past },
  });
}

async function liveTokens(customerId: string) {
  return ctx.prisma.customerActivationToken.count({
    where: { customerId, usedAt: null, expiresAt: { gt: new Date() } },
  });
}

function validate(token: string) {
  return request(ctx.server).get('/auth/customer-activation').query({ token });
}

// ─────────────────────────────── cooldown ───────────────────────────────

describe('the activation-mail cooldown', () => {
  it('inside the cooldown produces no second mail and leaves the live link valid and usable', async () => {
    const customer = await claimableCustomer();

    await resend(customer.email!).expect(202);
    expect(activationMails()).toHaveLength(1);
    const first = activationMails()[0]!.actionUrl!;

    // Every other trigger, moments later.
    await resend(customer.email!).expect(202);
    const collision = await request(ctx.server)
      .post('/auth/register-customer')
      .send({ name: 'Yeni Kayıt', email: customer.email, password: PASSWORD })
      .expect(409);
    expect(collision.body.code).toBe('ACTIVATION_REQUIRED');
    await request(ctx.server)
      .post('/auth/request-identity-check/activate')
      .send({ phone: customer.phone, email: customer.email })
      .expect(202);

    expect(activationMails()).toHaveLength(1);
    expect(await ctx.prisma.customerActivationToken.count({ where: { customerId: customer.id } })).toBe(1);
    expect(await liveTokens(customer.id)).toBe(1);

    await validate(tokenOf(first)).expect(200);
    await request(ctx.server)
      .post('/auth/customer-activation')
      .send({ token: tokenOf(first), password: PASSWORD })
      .expect(201);
  });

  it('after the cooldown produces a new mail, and that one replaces the old link', async () => {
    const customer = await claimableCustomer();
    await resend(customer.email!).expect(202);
    const first = activationMails()[0]!.actionUrl!;

    await outlastCooldown(customer.id);
    await resend(customer.email!).expect(202);

    expect(activationMails()).toHaveLength(2);
    const second = activationMails()[1]!.actionUrl!;
    expect(second).not.toBe(first);
    expect(await liveTokens(customer.id)).toBe(1);
    const replaced = await validate(tokenOf(first)).expect(400);
    expect(replaced.body.code).toBe('ACTIVATION_LINK_SUPERSEDED');
    await validate(tokenOf(second)).expect(200);
  });

  it('a FAILED send holds no cooldown: asking again straight away mails a new link', async () => {
    const customer = await claimableCustomer();
    ctx.notifications.failNextSend = true;

    await resend(customer.email!).expect(202);
    expect(activationMails()).toHaveLength(0);
    const failed = await ctx.prisma.notificationLog.findFirstOrThrow({
      where: { userId: customer.id, template: 'customer-activation' },
    });
    expect(failed.status).toBe(NotificationStatus.FAILED);

    await resend(customer.email!).expect(202);
    expect(activationMails()).toHaveLength(1);
    expect(await liveTokens(customer.id)).toBe(1);
    await validate(tokenOf(activationMails()[0]!.actionUrl!)).expect(200);
  });

  it('a link that is no longer live holds no cooldown', async () => {
    const customer = await claimableCustomer();
    await resend(customer.email!).expect(202);
    await ctx.prisma.customerActivationToken.updateMany({
      where: { customerId: customer.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    await resend(customer.email!).expect(202);
    expect(activationMails()).toHaveLength(2);
  });

  it(`stops at ${CUSTOMER_ACTIVATION_MAX_PER_WINDOW} delivered mails a day, and failed ones do not count`, async () => {
    const customer = await claimableCustomer();
    const earlier = new Date(Date.now() - 60 * 60 * 1000);
    const row = (status: NotificationStatus) => ({
      channel: 'EMAIL' as const,
      template: 'customer-activation',
      maskedRecipient: 'u***@example.test',
      status,
      userId: customer.id,
      createdAt: earlier,
    });
    await ctx.prisma.notificationLog.createMany({
      data: [
        ...Array.from({ length: CUSTOMER_ACTIVATION_MAX_PER_WINDOW - 1 }, () => row(NotificationStatus.SENT)),
        ...Array.from({ length: 3 }, () => row(NotificationStatus.FAILED)),
      ],
    });

    // One short of the budget: this one goes out.
    await resend(customer.email!).expect(202);
    expect(activationMails()).toHaveLength(1);

    await outlastCooldown(customer.id);
    await resend(customer.email!).expect(202);
    expect(activationMails()).toHaveLength(1);
    expect(await ctx.prisma.customerActivationToken.count({ where: { customerId: customer.id } })).toBe(1);
  });

  it('never holds back the operator’s link (createForCustomer is unchanged)', async () => {
    const customer = await claimableCustomer();
    await resend(customer.email!).expect(202);
    const admin = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });

    const issued = await request(ctx.server)
      .post(`/customers/${customer.id}/activation-link`)
      .set('Cookie', await loginAs(ctx.prisma, admin.id))
      .send({ replaceExisting: true })
      .expect(201);

    await validate(tokenOf(issued.body.activationUrl)).expect(200);
    await validate(tokenOf(activationMails()[0]!.actionUrl!)).expect(400);
  });
});

// ─────────────────────────────── rule 1 ───────────────────────────────

describe('rule 1: an e-mail or a telephone collision creates no account and no request', () => {
  async function counts() {
    const [users, requests, sessions] = await Promise.all([
      ctx.prisma.user.count(),
      ctx.prisma.serviceRequest.count(),
      ctx.prisma.session.count(),
    ]);
    return { users, requests, sessions };
  }

  it.each([
    ['the e-mail alone', (held: { email: string; phone: string }) => ({ email: held.email, phone: '05329990001' })],
    ['the number alone', (held: { email: string; phone: string }) => ({ email: 'fresh-1@example.test', phone: held.phone })],
  ])('registration colliding on %s with a waiting account', async (_label, contact) => {
    const held = await claimableCustomer({ email: 'held-1@example.test', phone: '05321110001' });
    const before = await counts();

    const response = await request(ctx.server)
      .post('/auth/register-customer')
      .send({ name: 'İkinci Hesap', password: PASSWORD, ...contact({ email: held.email!, phone: '05321110001' }) })
      .expect(409);

    expect(response.body.code).toBe('ACTIVATION_REQUIRED');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(await counts()).toEqual(before);
    // The waiting account is untouched: still no password.
    expect((await ctx.prisma.user.findUniqueOrThrow({ where: { id: held.id } })).passwordHash).toBeNull();
  });

  it.each([
    ['the e-mail alone', { email: 'held-2@example.test', phone: '05329990002' }],
    ['the number alone', { email: 'fresh-2@example.test', phone: '05321110002' }],
  ])('a guest request colliding on %s with a waiting account', async (_label, contact) => {
    await claimableCustomer({ email: 'held-2@example.test', phone: '05321110002' });
    const before = await counts();

    const response = await guestRequest({ customerEmail: contact.email, customerPhone: contact.phone });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('CUSTOMER_IDENTITY_CONFLICT');
    expect(await counts()).toEqual(before);
  });

  it.each([
    ['the e-mail alone', { email: 'held-3@example.test', phone: '05329990003' }],
    ['the number alone', { email: 'fresh-3@example.test', phone: '05321110003' }],
  ])('registration colliding on %s with an activated account mails nothing', async (_label, contact) => {
    await createUser(ctx.prisma, {
      role: UserRole.CUSTOMER,
      email: 'held-3@example.test',
      phone: '05321110003',
      customerOrigin: CustomerOrigin.REGISTERED,
      password: TEST_ACCOUNT_PASSWORD,
    });
    const before = await counts();

    const response = await request(ctx.server)
      .post('/auth/register-customer')
      .send({ name: 'İkinci Hesap', password: PASSWORD, ...contact })
      .expect(409);

    expect(response.body.code).toBe('CUSTOMER_IDENTITY_CONFLICT');
    expect(await counts()).toEqual(before);
    expect(activationMails()).toHaveLength(0);
  });
});

// ─────────────────────────────── rule 2 ───────────────────────────────

describe('rule 2: an account that was never activated, at the sign-in screen', () => {
  it('cannot sign in, and is refused exactly like an unknown address or a wrong password', async () => {
    const waiting = await claimableCustomer();
    const active = await createUser(ctx.prisma, {
      role: UserRole.CUSTOMER,
      customerOrigin: CustomerOrigin.REGISTERED,
      password: TEST_ACCOUNT_PASSWORD,
    });

    const attempts: request.Response[] = [];
    for (const email of [waiting.email, 'nobody@example.test', active.email]) {
      attempts.push(await request(ctx.server).post('/auth/login').send({ email, password: PASSWORD }));
    }

    for (const attempt of attempts) {
      expect(attempt.status).toBe(401);
      expect(attempt.headers['set-cookie']).toBeUndefined();
    }
    expect(attempts[0]!.body).toEqual(attempts[1]!.body);
    expect(attempts[0]!.body).toEqual(attempts[2]!.body);
  });

  it('gets a new link through "send it again", to the address on file', async () => {
    const waiting = await claimableCustomer({ email: 'waiting@example.test' });

    const response = await resend('WAITING@example.test').expect(202);

    expect(response.body).toEqual({ status: 'accepted' });
    expect(activationMails()).toHaveLength(1);
    expect(activationMails()[0]!.to).toBe('waiting@example.test');
    expect(response.text).not.toContain('token');
    await request(ctx.server)
      .post('/auth/customer-activation')
      .send({ token: tokenOf(activationMails()[0]!.actionUrl!), password: PASSWORD })
      .expect(201);
    await request(ctx.server).post('/auth/login').send({ email: waiting.email, password: PASSWORD }).expect(201);
  });

  it('answers the same 202 for every other address, and mails nothing', async () => {
    const active = await createUser(ctx.prisma, {
      role: UserRole.CUSTOMER,
      customerOrigin: CustomerOrigin.REGISTERED,
      password: TEST_ACCOUNT_PASSWORD,
    });
    const provider = await createUser(ctx.prisma, { role: UserRole.PROVIDER, password: null });
    const inactive = await createUser(ctx.prisma, {
      role: UserRole.CUSTOMER,
      password: null,
      customerOrigin: CustomerOrigin.AUTO_CREATED_REQUEST,
      isActive: false,
    });
    const waiting = await claimableCustomer();
    const reference = await resend(waiting.email!).expect(202);

    for (const email of ['nobody@example.test', active.email!, provider.email!, inactive.email!]) {
      const response = await resend(email).expect(202);
      expect(response.body).toEqual(reference.body);
    }
    expect(activationMails()).toHaveLength(1);
    expect(activationMails()[0]!.to).toBe(waiting.email);
  });

  it('refuses a malformed address before anything is looked up', async () => {
    await resend('not-an-address').expect(400);
    expect(ctx.notifications.sent).toHaveLength(0);
  });
});

// ─────────────────────────────── rule 3 ───────────────────────────────

describe('rule 3 (A): no request without an account, and a failed mail locks nothing', () => {
  it('every guest request hangs on the customer account created for it', async () => {
    const response = await guestRequest({ customerEmail: 'guest-a@example.test', customerPhone: '05321112233' });
    expect(response.status).toBe(201);

    const stored = await ctx.prisma.serviceRequest.findUniqueOrThrow({
      where: { id: response.body.id },
      select: { customer: { select: { role: true, email: true, customerOrigin: true, passwordHash: true } } },
    });
    expect(stored.customer).toEqual({
      role: UserRole.CUSTOMER,
      email: 'guest-a@example.test',
      customerOrigin: CustomerOrigin.AUTO_CREATED_REQUEST,
      passwordHash: null,
    });
    expect(await ctx.prisma.serviceRequest.count({ where: { customerId: null } })).toBe(0);
  });

  it('a mail that fails leaves the request and the account intact, and the way back open', async () => {
    ctx.notifications.failNextSend = true;

    const response = await guestRequest({ customerEmail: 'guest-b@example.test', customerPhone: '05321112244' });

    expect(response.status).toBe(201);
    const customerId = (await storedRequest(ctx.prisma, response)).customerId as string;
    expect(await ctx.prisma.serviceRequest.count({ where: { id: response.body.id, customerId } })).toBe(1);
    expect(await ctx.prisma.user.count({ where: { id: customerId } })).toBe(1);
    const log = await ctx.prisma.notificationLog.findFirstOrThrow({
      where: { userId: customerId, template: 'customer-activation' },
    });
    expect(log.status).toBe(NotificationStatus.FAILED);
    expect(activationMails()).toHaveLength(0);

    // The sign-in screen's way back works at once — the failure held no cooldown.
    await resend('guest-b@example.test').expect(202);
    expect(activationMails()).toHaveLength(1);
    await request(ctx.server)
      .post('/auth/customer-activation')
      .send({ token: tokenOf(activationMails()[0]!.actionUrl!), password: PASSWORD })
      .expect(201);
  });
});

// ─────────────────────────────── structured log ───────────────────────────────

describe('the structured activation and registration log', () => {
  function captureLog() {
    const lines: string[] = [];
    vi.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
      lines.push(String(message));
    });
    return lines;
  }

  it('records every trigger and every 409 with codes only — no address, number, name, token or link', async () => {
    const lines = captureLog();
    const waiting = await claimableCustomer({ email: 'log-waiting@example.test', phone: '05321119999' });
    await createUser(ctx.prisma, {
      role: UserRole.CUSTOMER,
      email: 'log-active@example.test',
      customerOrigin: CustomerOrigin.REGISTERED,
      password: TEST_ACCOUNT_PASSWORD,
    });

    const guest = await guestRequest({ customerEmail: 'log-guest@example.test', customerPhone: '05321118888' });
    expect(guest.status).toBe(201);
    await resend('log-waiting@example.test').expect(202);
    await resend('log-waiting@example.test').expect(202);
    await request(ctx.server)
      .post('/auth/register-customer')
      .send({ name: 'Log Kişi', email: 'fresh-log@example.test', phone: '0532 111 99 99', password: PASSWORD })
      .expect(409);
    await request(ctx.server)
      .post('/auth/register-customer')
      .send({ name: 'Log Kişi', email: 'log-active@example.test', password: PASSWORD })
      .expect(409);
    await request(ctx.server)
      .post('/auth/request-identity-check/activate')
      .send({ phone: '05321119999', email: 'log-waiting@example.test' })
      .expect(202);
    await resend('nobody@example.test').expect(202);

    const ours = lines.filter((line) => line.startsWith('customer-activation ') || line.startsWith('auth register '));
    expect(ours).toEqual([
      'customer-activation trigger=guest-request outcome=SENT accountKind=CUSTOMER field=none',
      'customer-activation trigger=resend outcome=SENT accountKind=CUSTOMER field=email',
      'customer-activation trigger=resend outcome=SKIPPED_COOLDOWN accountKind=CUSTOMER field=email',
      'customer-activation trigger=register-collision outcome=SKIPPED_COOLDOWN accountKind=CUSTOMER field=phone',
      'auth register outcome=ACTIVATION_REQUIRED accountKind=CUSTOMER field=phone',
      'customer-activation trigger=register-collision outcome=NOT_CLAIMABLE accountKind=unknown field=email',
      'auth register outcome=CUSTOMER_IDENTITY_CONFLICT accountKind=CUSTOMER field=email',
      'customer-activation trigger=request-identity-activate outcome=SKIPPED_COOLDOWN accountKind=CUSTOMER field=none',
      'customer-activation trigger=resend outcome=NOT_CLAIMABLE accountKind=unknown field=email',
    ]);

    const tokens = await ctx.prisma.customerActivationToken.findMany({ select: { tokenHash: true } });
    const forbidden = [
      'log-waiting',
      'log-guest',
      'log-active',
      'fresh-log',
      'nobody',
      '@',
      '5321119999',
      '5321118888',
      'Log Kişi',
      waiting.name!,
      'token=',
      'http',
      ...tokens.map((token) => token.tokenHash),
      ...activationMails().map((mail) => tokenOf(mail.actionUrl!)),
    ];
    for (const line of ours) {
      for (const fragment of forbidden) {
        expect(line, `log line must not contain "${fragment}"`).not.toContain(fragment);
      }
    }
  });
});
