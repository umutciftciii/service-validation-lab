import { expect, test, type Page } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { createCategory, createCustomer, createProvider, prisma, uniqueLocation } from '../src/fixtures';
import { seedCustomerRequest } from '../src/request-fixtures';
import { primaryRuntime } from '../src/runtime';

/**
 * G-10 / PR-A — a live request's own screens say what its reach really is.
 *
 * - Nobody can answer (no business serves the category there): the summary,
 *   the empty-offers box and the success receipt say so plainly — no
 *   "iletildi", no "ulaştı", no count.
 * - A "new request" e-mail to an eligible business was handed to the
 *   transport (SENT): the page says a notification was *sent*, nothing more.
 * - A cancel with no offer at all says nothing about businesses being told.
 *
 * The reach is derived by the API (`reach.state` on the owner's read); these
 * checks pin the words, and that no business detail reaches the page.
 */

const DELIVERY_CLAIMS = /iletildi|ulaştı|yolda/;
const COUNT_CLAIM = /\d+\s+(hizmet veren|uzman|işletme)/;

async function expectHonestPage(page: Page) {
  const summary = await page.getByTestId('request-summary-body').innerText();
  const empty = await page.getByTestId('offers-empty').innerText();
  for (const text of [summary, empty]) {
    expect(text).not.toMatch(DELIVERY_CLAIMS);
    expect(text).not.toMatch(COUNT_CLAIM);
  }
}

test.describe('the reach of a live request (G-10)', () => {
  test('says plainly when nobody can answer — detail, empty box and success receipt', async ({ browser }) => {
    const location = uniqueLocation();
    const category = await createCategory(1, { namePrefix: 'E2E Ulaşım Yok' });
    const owner = await createCustomer('E2E Ulaşım Yok');
    const seeded = await seedCustomerRequest({
      customerId: owner.id,
      categoryId: category.id,
      location,
      phoneVerifiedAt: new Date(),
      content: 'empty',
    });

    const customer = await Actor.open(browser, 'customer', primaryRuntime);
    try {
      await customer.loginToWeb(owner.email, owner.password);

      await customer.gotoWeb(`/requests/${seeded.id}/offers`);
      await assertNoErrorScreen(customer.page);
      // "Nobody can make an offer now" — never "nobody serves this district":
      // no district, no service, no count, no business.
      await expect(customer.page.getByTestId('request-summary-body')).toContainText(
        'şu anda talebinize teklif verebilecek uygun bir hizmet veren bulunmuyor',
      );
      await expect(customer.page.getByTestId('request-summary-body')).not.toContainText(location.district);
      await expect(customer.page.getByTestId('request-summary-body')).toContainText('tarihine kadar yayında kalır');
      await expect(customer.page.getByTestId('offers-empty')).toContainText('uygun bir hizmet veren bulunmuyor');
      await expectHonestPage(customer.page);

      await customer.gotoWeb(`/requests/success?id=${seeded.id}`);
      await expect(customer.page.getByTestId('request-success')).toHaveAttribute('data-variant', 'published');
      const reach = customer.page.getByTestId('request-success-reach');
      await expect(reach).toHaveAttribute('data-reach', 'NO_ELIGIBLE_PROVIDER');
      await expect(reach).toContainText('uygun bir hizmet veren bulunmuyor');
      expect(await reach.innerText()).not.toMatch(DELIVERY_CLAIMS);
    } finally {
      await customer.close();
    }
  });

  test('says a notification was sent once one was, and shows nothing about the business', async ({ browser }) => {
    const location = uniqueLocation();
    const category = await createCategory(1, { namePrefix: 'E2E Ulaşım Var' });
    const business = await createProvider({ categoryId: category.id, location, credits: 5 });
    const owner = await createCustomer('E2E Ulaşım Var');
    const seeded = await seedCustomerRequest({
      customerId: owner.id,
      categoryId: category.id,
      location,
      phoneVerifiedAt: new Date(),
      content: 'empty',
    });

    const customer = await Actor.open(browser, 'customer', primaryRuntime);
    try {
      await customer.loginToWeb(owner.email, owner.password);

      // Eligible, but no mail handed to the transport yet: no notification claim.
      await customer.gotoWeb(`/requests/${seeded.id}/offers`);
      await expect(customer.page.getByTestId('request-summary-body')).toContainText('panellerinde görebilir');
      await expect(customer.page.getByTestId('request-summary-body')).not.toContainText('bildirim');
      await expectHonestPage(customer.page);

      // The outbox's own row, as a delivered sweep leaves it (Round 1's key).
      await prisma().notificationLog.create({
        data: {
          channel: 'EMAIL',
          template: 'request-available',
          maskedRecipient: 'e***@example.test',
          status: 'SENT',
          sentAt: new Date(),
          requestId: seeded.id,
          providerId: business.id,
          dedupeKey: `request-available:${seeded.id}:${business.id}`,
        },
      });

      await customer.gotoWeb(`/requests/${seeded.id}/offers`);
      await expect(customer.page.getByTestId('request-summary-body')).toContainText('yeni talep bildirimi gönderildi');
      await expect(customer.page.getByTestId('offers-empty')).toContainText('bildirimi gönderildi');
      await expectHonestPage(customer.page);
      const body = await customer.page.locator('body').innerText();
      expect(body).not.toContain(business.businessName);
      expect(body).not.toContain(business.email);
    } finally {
      await customer.close();
    }
  });

  test('a cancel with no offer at all says nothing about businesses being told', async ({ browser }) => {
    const location = uniqueLocation();
    const category = await createCategory(1, { namePrefix: 'E2E Ulaşım İptal' });
    const owner = await createCustomer('E2E Ulaşım İptal');
    const seeded = await seedCustomerRequest({
      customerId: owner.id,
      categoryId: category.id,
      location,
      phoneVerifiedAt: new Date(),
      content: 'empty',
    });

    const customer = await Actor.open(browser, 'customer', primaryRuntime);
    try {
      await customer.loginToWeb(owner.email, owner.password);
      await customer.gotoWeb(`/requests/${seeded.id}/offers`);
      await customer.page.getByTestId('customer-cancel-request').click();
      await customer.page.getByTestId('customer-cancel-confirm').click();

      const outcome = customer.page.getByTestId('customer-cancel-outcome');
      await expect(outcome).toHaveText('Talebiniz iptal edildi. Talep artık teklif almıyor.');
      await expect(customer.page.getByTestId('request-summary-body')).toContainText('iptal edildi');
      await expect(customer.page.getByTestId('offers-empty')).toContainText('iptal edildi');
      await expect
        .poll(async () => (await prisma().serviceRequest.findUniqueOrThrow({ where: { id: seeded.id } })).status)
        .toBe('CANCELLED');
    } finally {
      await customer.close();
    }
  });
});
