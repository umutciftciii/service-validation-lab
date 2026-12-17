import { AdminPermission, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTACT_MESSAGE_THROTTLE_LIMIT } from '../src/modules/contact-messages/contact-messages.config';
import {
  createAdminWithPermissions,
  createTestApp,
  createUser,
  loginAs,
  resetAuthThrottle,
  resetDatabase,
  type TestContext,
} from './harness';

/** U-09: writing to the desk without an account, and the desk's own list of it. */

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await resetDatabase(ctx.prisma);
  resetAuthThrottle(ctx.app);
  ctx.notifications.sent.length = 0;
});

const VALID = {
  topic: 'ACCOUNT_ACCESS',
  name: 'Deniz Kaya',
  email: 'ziyaretci@example.test',
  message: 'Hesabıma giriş yapamıyorum, yardım eder misiniz?',
};

const submit = (body: Record<string, unknown> = {}) =>
  request(ctx.server).post('/contact-messages').send({ ...VALID, ...body });

describe('POST /contact-messages', () => {
  it('stores what a signed-out visitor wrote and tells the desk, without quoting it', async () => {
    const response = await submit({ name: '  Deniz   Kaya ', email: ' Ziyaretci@Example.test ' }).expect(201);
    expect(response.body).toEqual({ received: true });

    const row = await ctx.prisma.contactMessage.findFirstOrThrow();
    expect(row).toMatchObject({
      topic: 'ACCOUNT_ACCESS',
      name: 'Deniz Kaya',
      email: 'ziyaretci@example.test',
      body: VALID.message,
      status: 'NEW',
      handledAt: null,
      handledById: null,
    });

    expect(ctx.notifications.sent).toHaveLength(1);
    const mail = ctx.notifications.sent[0]!;
    expect(mail.template).toBe('contact-message-new-for-support');
    expect(mail.to).not.toBe('ziyaretci@example.test');
    expect(JSON.stringify(mail.data)).not.toContain('Deniz');
    expect(JSON.stringify(mail.data)).not.toContain('ziyaretci@');
    expect(JSON.stringify(mail.data)).not.toContain('giriş yapamıyorum');
  });

  it('answers the same for an address that has an account', async () => {
    await createUser(ctx.prisma, { role: UserRole.CUSTOMER, email: 'uye@example.test' });
    const known = await submit({ email: 'uye@example.test' });
    const unknown = await submit({ email: 'yabanci@example.test' });
    expect([known.status, known.body]).toEqual([unknown.status, unknown.body]);
  });

  it.each([
    ['topic', { topic: 'SALES' }, 'Bir konu seçin.'],
    ['name', { name: '   ' }, 'Adınızı yazın.'],
    ['email', { email: 'adres-degil' }, 'Geçerli bir e-posta adresi yazın.'],
    ['short message', { message: `   kısa${' '.repeat(20)}` }, 'Mesajınızı en az 10 karakterle anlatın.'],
    ['long message', { message: 'a'.repeat(2001) }, 'Mesaj en fazla 2000 karakter olabilir.'],
  ])('refuses a bad %s in Turkish and stores nothing', async (_name, body, sentence) => {
    const response = await submit(body).expect(400);
    expect([response.body.message].flat()).toContain(sentence);
    expect(await ctx.prisma.contactMessage.count()).toBe(0);
  });

  it('stops one address after its budget', async () => {
    for (let i = 0; i < CONTACT_MESSAGE_THROTTLE_LIMIT; i += 1) await submit().expect(201);
    await submit().expect(429);
    expect(await ctx.prisma.contactMessage.count()).toBe(CONTACT_MESSAGE_THROTTLE_LIMIT);
  });
});

describe('/admin/contact-messages', () => {
  async function staff(...permissions: AdminPermission[]) {
    const { admin } = await createAdminWithPermissions(ctx.prisma, permissions);
    return { user: admin, cookie: await loginAs(ctx.prisma, admin.id) };
  }

  it('lists messages to SUPPORT_READ and to nobody else', async () => {
    await submit().expect(201);
    await request(ctx.server).get('/admin/contact-messages').expect(401);

    const customer = await createUser(ctx.prisma, { role: UserRole.CUSTOMER });
    await request(ctx.server)
      .get('/admin/contact-messages')
      .set('Cookie', await loginAs(ctx.prisma, customer.id))
      .expect(403);

    const other = await staff(AdminPermission.OFFERS_READ);
    await request(ctx.server).get('/admin/contact-messages').set('Cookie', other.cookie).expect(403);

    const reader = await staff(AdminPermission.SUPPORT_READ);
    const response = await request(ctx.server)
      .get('/admin/contact-messages?status=NEW')
      .set('Cookie', reader.cookie)
      .expect(200);
    expect(response.body).toMatchObject({ total: 1, statusCounts: { NEW: 1, HANDLED: 0 } });
    expect(response.body.items[0]).toMatchObject({ name: 'Deniz Kaya', email: VALID.email, body: VALID.message });

    await request(ctx.server)
      .post(`/admin/contact-messages/${response.body.items[0].id}/status`)
      .set('Cookie', reader.cookie)
      .send({ status: 'HANDLED' })
      .expect(403);
  });

  it('closes and reopens a message, recording who did each', async () => {
    await submit().expect(201);
    const { id } = await ctx.prisma.contactMessage.findFirstOrThrow();
    const writer = await staff(AdminPermission.SUPPORT_READ, AdminPermission.SUPPORT_WRITE);
    const move = (status: string) =>
      request(ctx.server)
        .post(`/admin/contact-messages/${id}/status`)
        .set('Cookie', writer.cookie)
        .send({ status });

    const closed = await move('HANDLED').expect(200);
    expect(closed.body).toMatchObject({ status: 'HANDLED', handledBy: { id: writer.user.id } });
    expect((await move('HANDLED').expect(409)).body.code).toBe('CONTACT_MESSAGE_STATUS_CONFLICT');
    const reopened = await move('NEW').expect(200);
    expect(reopened.body).toMatchObject({ status: 'NEW', handledAt: null, handledBy: null });

    const history = await ctx.prisma.contactMessageStatusChange.findMany({ orderBy: { createdAt: 'asc' } });
    expect(history.map((row) => [row.fromStatus, row.toStatus, row.actorId])).toEqual([
      ['NEW', 'HANDLED', writer.user.id],
      ['HANDLED', 'NEW', writer.user.id],
    ]);
  });

  it('lets exactly one of two operators close the same message', async () => {
    await submit().expect(201);
    const { id } = await ctx.prisma.contactMessage.findFirstOrThrow();
    const writer = await staff(AdminPermission.SUPPORT_WRITE);
    const close = () =>
      request(ctx.server)
        .post(`/admin/contact-messages/${id}/status`)
        .set('Cookie', writer.cookie)
        .send({ status: 'HANDLED' });
    const statuses = (await Promise.all([close(), close()])).map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(await ctx.prisma.contactMessageStatusChange.count()).toBe(1);
  });

  it('answers 404 for a message that does not exist', async () => {
    const writer = await staff(AdminPermission.SUPPORT_WRITE);
    await request(ctx.server)
      .post('/admin/contact-messages/yok/status')
      .set('Cookie', writer.cookie)
      .send({ status: 'HANDLED' })
      .expect(404);
  });
});
