import { ServiceRequestQuestionType, UserRole } from '@prisma/client';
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
 * M-01: a photo question has no upload behind it. Until it does, no public
 * form shows one, no request owes it an answer, and no new one can be made.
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

async function categoryWithPhotoQuestion() {
  const category = await createCategory(ctx.prisma);
  const photo = await ctx.prisma.serviceRequestQuestion.create({
    data: {
      categoryId: category.id,
      key: 'gorsel',
      label: 'Görsel eklemek ister misiniz?',
      type: ServiceRequestQuestionType.IMAGE,
      isRequired: true,
      isActive: true,
      sortOrder: 0,
    },
  });
  return { category, photo };
}

async function adminCookie() {
  const admin = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
  return loginAs(ctx.prisma, admin.id);
}

describe('a photo question', () => {
  it('is on the admin view and not on the public form', async () => {
    const { category, photo } = await categoryWithPhotoQuestion();

    const publicView = await request(ctx.server).get(`/categories/${category.slug}`).expect(200);
    expect(publicView.body.questions.map((question: { key: string }) => question.key)).not.toContain(photo.key);

    const adminView = await request(ctx.server)
      .get(`/admin/categories/${category.slug}`)
      .set('Cookie', await adminCookie())
      .expect(200);
    expect(adminView.body.questions.map((question: { key: string }) => question.key)).toContain(photo.key);
  });

  it('does not block a request, even when it is marked required', async () => {
    const { category } = await categoryWithPhotoQuestion();

    await request(ctx.server).post('/service-requests').send(serviceRequestPayload(category.slug)).expect(201);
    expect(await ctx.prisma.serviceRequest.count()).toBe(1);
  });

  it('cannot be created or switched to, and an old one stays editable', async () => {
    const { category, photo } = await categoryWithPhotoQuestion();
    const cookie = await adminCookie();
    const create = (type: string) =>
      request(ctx.server)
        .post(`/categories/${category.id}/questions`)
        .set('Cookie', cookie)
        .send({ key: `soru-${type.toLowerCase()}`, label: 'Soru', type, isRequired: false, sortOrder: 10 });
    const update = (id: string, body: object) =>
      request(ctx.server).patch(`/questions/${id}`).set('Cookie', cookie).send(body);

    const refused = await create('IMAGE').expect(400);
    expect(refused.body.message).toContain('Fotoğraf sorusu henüz kullanılamıyor');

    const text = await create('TEXT').expect(201);
    await update(text.body.id, { type: 'IMAGE' }).expect(400);
    await update(photo.id, { type: 'IMAGE', label: 'Yeni etiket' }).expect(200);
    await update(photo.id, { type: 'TEXT' }).expect(200);
  });
});
