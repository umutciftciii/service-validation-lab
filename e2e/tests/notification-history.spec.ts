import { expect, test } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import {
  createAdmin,
  createCategory,
  createCustomer,
  createProvider,
  createStaffAdmin,
  prisma,
  requestFormValues,
  uniqueLocation,
} from '../src/fixtures';
import { createRequest } from '../src/journeys';
import { waitForLatestSmsCode } from '../src/outbox';
import { primaryRuntime } from '../src/runtime';

/**
 * Scenario 5 — the delivery history, and what it must never show.
 *
 * The integration suite proves the payload's allow-list. This proves the claim
 * end to end, on a record produced by a real send: the browser reads the same
 * one-time code the application sent (from the test transport, the only place it
 * exists outside the SMS itself) and then asserts that neither the code nor the
 * customer's number appears anywhere on the admin screen that reports the send.
 */

const CATEGORY_COST = 2;

test.describe('notification delivery history', () => {
  test('the admin filters the history and sees no code or raw recipient', async ({ browser }) => {
    const location = uniqueLocation();
    const category = await createCategory(CATEGORY_COST);
    const customerAccount = await createCustomer();
    const adminAccount = await createAdmin();

    const customer = await Actor.open(browser, 'customer', primaryRuntime);
    const admin = await Actor.open(browser, 'admin', primaryRuntime);

    try {
      await customer.loginToWeb(customerAccount.email, customerAccount.password);
      const values = requestFormValues(location, customerAccount.name);
      const requestId = await createRequest(customer, category, values);

      // ---- a real send, through the real screen -------------------------
      await customer.gotoWeb(`/requests/${requestId}/offers`);
      await customer.page.getByRole('button', { name: 'Doğrulama kodu gönder' }).click();
      await expect(customer.page).toHaveURL(/verification=ok/);

      const code = await waitForLatestSmsCode(values.customerPhone);

      // A failed attempt on the same request, so the FAILED badge and its safe
      // label have something to render. Written directly: making a live
      // transport fail mid-suite would need a third runtime with a broken
      // adapter, and this screen is what is under test, not the dispatcher.
      await prisma().notificationLog.create({
        data: {
          channel: 'SMS',
          template: 'phone-verification-code',
          maskedRecipient: '+90 ******* 00',
          status: 'FAILED',
          errorCode: 'TRANSPORT_UNAVAILABLE',
          requestId,
          failedAt: new Date(),
        },
      });

      // ---- the admin reads the history ----------------------------------
      await admin.loginToAdmin(adminAccount.email, adminAccount.password);
      await admin.gotoAdmin(`/notifications?requestId=${requestId}`);
      await expect(admin.page.getByRole('heading', { level: 1, name: 'Gönderilen bildirimler' })).toBeVisible();
      // Three sends belong to this request: the receipt mailed when it was
      // submitted, the verification code the screen above asked for, and the
      // failed attempt written just now.
      await expect(admin.page.getByTestId('notification-row')).toHaveCount(3);
      await assertNoErrorScreen(admin.page);

      await admin.gotoAdmin(`/notifications?requestId=${requestId}&channel=EMAIL`);
      const emailRows = admin.page.getByTestId('notification-row');
      await expect(emailRows).toHaveCount(1);
      await expect(emailRows.first()).toContainText('Talep alındı');

      await admin.gotoAdmin(`/notifications?requestId=${requestId}`);

      // ---- filters narrow it, through the URL ---------------------------
      await admin.gotoAdmin(`/notifications?requestId=${requestId}&status=FAILED`);
      await expect(admin.page.getByTestId('notification-row')).toHaveCount(1);
      // The failure reaches the operator as a class, never as provider text.
      await expect(admin.page.getByTestId('notification-error-label')).toHaveText(
        'Taşıma servisi kullanılamıyor',
      );

      await admin.gotoAdmin(`/notifications?requestId=${requestId}&status=SENT&channel=SMS`);
      const sentRows = admin.page.getByTestId('notification-row');
      await expect(sentRows).toHaveCount(1);
      await expect(sentRows.first()).toHaveAttribute('data-status', 'SENT');
      // SENT means the transport accepted the request, and nothing more. This
      // platform stores no delivery callback, so the screen must not read as a
      // delivery confirmation — an accepted-then-bounced provider invitation
      // looked like a success for exactly that reason.
      await expect(sentRows.first()).toContainText('Gönderim sağlayıcısına iletildi');
      await expect(sentRows.first()).not.toContainText('Teslim edildi');

      // ---- and it discloses nothing about the message -------------------
      const listBody = await admin.page.locator('body').innerText();
      expect(listBody).not.toContain(code);
      expect(listBody).not.toContain(values.customerPhone);
      expect(listBody).not.toContain(values.customerEmail);

      // ---- the same holds on the detail screen --------------------------
      await sentRows.first().getByRole('link', { name: /^Aç/ }).click();
      await expect(admin.page.getByTestId('notification-masked-recipient')).toBeVisible();
      // And the detail screen spells the distinction out rather than leaving an
      // operator to infer it from a badge.
      await expect(admin.page.getByTestId('notification-status-meaning')).toContainText(
        'alıcının kutusuna ulaştığı anlamına gelmez',
      );
      await assertNoErrorScreen(admin.page);

      const detailBody = await admin.page.locator('body').innerText();
      expect(detailBody).not.toContain(code);
      expect(detailBody).not.toContain(values.customerPhone);
      expect(detailBody).not.toContain(values.customerEmail);

      // A delivered SMS. Nothing here offers to send it again, or to change it:
      // the code was never stored, so there is nothing to re-send, and an audit
      // row that could be edited would stop being one.
      for (const forbidden of ['Yeniden gönder', 'Tekrar dene', 'Sil', 'Düzenle']) {
        await expect(admin.page.getByRole('button', { name: forbidden })).toHaveCount(0);
      }
    } finally {
      await Promise.all([customer.close(), admin.close()]);
    }
  });

  test('the admin re-sends one failed transactional e-mail, once', async ({ browser }) => {
    const location = uniqueLocation();
    const category = await createCategory(CATEGORY_COST);
    const customerAccount = await createCustomer();
    const adminAccount = await createAdmin();

    const customer = await Actor.open(browser, 'customer', primaryRuntime);
    const admin = await Actor.open(browser, 'admin', primaryRuntime);

    try {
      await customer.loginToWeb(customerAccount.email, customerAccount.password);
      const values = requestFormValues(location, customerAccount.name);
      const requestId = await createRequest(customer, category, values);

      // The receipt really was composed and sent by the real flow. It is then
      // recorded as the failure this feature exists for — the company footer
      // was unfinished at the time — because making the live transport refuse
      // one message mid-suite would need a runtime with a broken adapter, and
      // what is under test here is the recovery, not the failure.
      const receipt = await prisma().notificationLog.findFirstOrThrow({
        where: { requestId, template: 'request-received' },
      });
      await prisma().notificationLog.update({
        where: { id: receipt.id },
        data: {
          status: 'FAILED',
          sentAt: null,
          failedAt: new Date(),
          providerMessageId: null,
          errorCode: 'EMAIL_BRANDING_INCOMPLETE',
        },
      });

      await admin.loginToAdmin(adminAccount.email, adminAccount.password);
      await admin.gotoAdmin(`/notifications/${receipt.id}`);
      await expect(admin.page.getByTestId('notification-attempt-count')).toHaveText('1');

      // G11-A (K1): every retry carries the operator's reason.
      await admin.page.getByTestId('notification-retry-reason').fill('Destek talebi üzerine yeniden gönderim (e2e)');
      await admin.page.getByTestId('notification-retry-button').click();

      await expect(admin.page.getByTestId('notification-retry-result')).toContainText(
        'yeniden gönderildi',
      );
      await expect(admin.page.getByTestId('notification-attempt-count')).toHaveText('2');
      // Settled and sent, so the control is gone: a second click has nothing to
      // click, and the same row now reports one delivery rather than two.
      await expect(admin.page.getByTestId('notification-retry-button')).toHaveCount(0);
      await assertNoErrorScreen(admin.page);

      expect(
        await prisma().notificationLog.count({ where: { requestId, template: 'request-received' } }),
      ).toBe(1);

      // The screen still discloses nothing about the message it just re-sent.
      const detailBody = await admin.page.locator('body').innerText();
      expect(detailBody).not.toContain(values.customerEmail);
      expect(detailBody).not.toContain(values.customerPhone);
    } finally {
      await Promise.all([customer.close(), admin.close()]);
    }
  });

  test('a customer and a provider cannot open the history', async ({ browser }) => {
    const location = uniqueLocation();
    const category = await createCategory(CATEGORY_COST);
    const customerAccount = await createCustomer();
    const providerAccount = await createProvider({
      categoryId: category.id,
      location,
      credits: 5,
    });

    const customer = await Actor.open(browser, 'customer', primaryRuntime);
    const provider = await Actor.open(browser, 'provider', primaryRuntime);

    try {
      // Both hold a real session — cookies ignore ports, so each one arrives at
      // the admin app already signed in. What stops them is the role check, not
      // the absence of a cookie, which is exactly the case worth testing.
      await customer.loginToWeb(customerAccount.email, customerAccount.password);
      await provider.loginToWeb(providerAccount.email, providerAccount.password);

      for (const actor of [customer, provider]) {
        await actor.gotoAdmin('/notifications');
        await expect(actor.page).toHaveURL(/\/login/);
        await expect(actor.page.getByTestId('notification-table')).toHaveCount(0);
        await assertNoErrorScreen(actor.page);
      }
    } finally {
      await Promise.all([customer.close(), provider.close()]);
    }
  });

  test('an account screen leads to its messages and says when one did not arrive', async ({ browser }) => {
    const account = await createCustomer();
    const staff = await createStaffAdmin(['CUSTOMERS_READ', 'NOTIFICATION_LOGS_READ']);
    const without = await createStaffAdmin(['CUSTOMERS_READ']);
    const user = await prisma().user.findUniqueOrThrow({ where: { email: account.email } });
    const common = { channel: 'EMAIL', maskedRecipient: 'e***@example.test', status: 'SENT', userId: user.id, sentAt: new Date() } as const;
    await prisma().notificationLog.create({ data: { ...common, template: 'offer-received', deliveryStatus: 'DELIVERED' } });
    await prisma().notificationLog.create({
      data: {
        ...common,
        template: 'message-unread',
        deliveryStatus: 'BOUNCED',
        deliveryStatusAt: new Date(),
        deliveryEvents: { create: { id: `msg_${user.id}`, status: 'BOUNCED', bounceType: 'Permanent', occurredAt: new Date() } },
      },
    });

    const admin = await Actor.open(browser, 'admin', primaryRuntime);
    const other = await Actor.open(browser, 'admin-without', primaryRuntime);
    try {
      const { page } = admin;
      await admin.loginToAdmin(staff.email, staff.password);
      await admin.gotoAdmin(`/customers/${user.id}`);
      await expect(page.getByTestId('notification-undelivered-link')).toHaveText('1 e-posta ulaşmadı');
      await page.getByTestId('notification-undelivered-link').click();
      await expect(page.getByTestId('notification-row')).toHaveCount(1);
      await expect(page.getByTestId('notification-row')).toContainText('Okunmamış mesaj');
      await expect(page.getByTestId('notification-delivery-status')).toHaveText('Geri döndü');
      await expect(page.getByLabel('Teslim bildirimi')).toHaveValue('UNDELIVERED');

      await page.getByTestId('notification-row').getByRole('link').first().click();
      await expect(page.getByTestId('notification-delivery-reports')).toContainText('kalıcı');

      await admin.gotoAdmin(`/customers/${user.id}`);
      await page.getByTestId('notification-history-link').click();
      await expect(page.getByTestId('notification-row')).toHaveCount(2);
      await assertNoErrorScreen(page);

      await other.loginToAdmin(without.email, without.password);
      await other.gotoAdmin(`/customers/${user.id}`);
      await expect(other.page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(other.page.getByTestId('notification-history-link')).toHaveCount(0);
    } finally {
      await Promise.all([admin.close(), other.close()]);
    }
  });
});
