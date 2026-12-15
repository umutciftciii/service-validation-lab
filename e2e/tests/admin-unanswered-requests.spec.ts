import { expect, test, type Page } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import {
  alignRoundWithRequest,
  createAdmin,
  createCategory,
  createCustomer,
  createProvider,
  createStaffAdmin,
  prisma,
  uniqueLocation,
} from '../src/fixtures';
import { seedCustomerRequest } from '../src/request-fixtures';
import { primaryRuntime } from '../src/runtime';

/**
 * G-10 PR-B — "Teklifsiz talepler" and the request's "Ulaşım durumu" tab.
 *
 * The suite shares one database, so the queue holds other specs' requests
 * too: everything here is asserted on this spec's own rows, by id. They are
 * published thirteen days ago so they sort first (oldest first) and sit on
 * page one, still inside their offer window.
 *
 * - A super admin sees the reach state, the mail counts and the link to the
 *   notification log filtered to this request; the panel names the business
 *   that can answer, with its mail status.
 * - REQUESTS_READ alone: no mail column, no mail block, no business list.
 * - The dashboard's "uygun hizmet vereni olmayan" number is the queue view's
 *   own count.
 * - Read-only: no button notifies, invites or assigns.
 */

const DESKTOP = { width: 1440, height: 900 } as const;

async function backdate(requestId: string, hours: number) {
  const at = new Date(Date.now() - hours * 60 * 60 * 1000);
  await prisma().serviceRequest.update({ where: { id: requestId }, data: { approvedAt: at, submittedAt: at } });
  await alignRoundWithRequest(requestId);
}

async function seedScene() {
  const owner = await createCustomer('E2E Teklifsiz');
  const lonely = await createCategory(1, { namePrefix: 'E2E Teklifsiz Yok' });
  const served = await createCategory(1, { namePrefix: 'E2E Teklifsiz Var' });
  const location = uniqueLocation();
  const business = await createProvider({ categoryId: served.id, location, credits: 5 });

  const noEligible = await seedCustomerRequest({
    customerId: owner.id,
    categoryId: lonely.id,
    location,
    phoneVerifiedAt: new Date(),
    content: 'empty',
  });
  const notified = await seedCustomerRequest({
    customerId: owner.id,
    categoryId: served.id,
    location,
    phoneVerifiedAt: new Date(),
    content: 'empty',
  });
  // Thirteen days: old enough to sort ahead of what other specs seed, and
  // still inside the 14-day offer window (the round's expiresAt stays ahead).
  await backdate(noEligible.id, 24 * 13);
  await backdate(notified.id, 24 * 13 - 1);
  // The outbox's own row for Round 1, as a delivered sweep leaves it.
  await prisma().notificationLog.create({
    data: {
      channel: 'EMAIL',
      template: 'request-available',
      maskedRecipient: 'e***@example.test',
      status: 'SENT',
      sentAt: new Date(),
      requestId: notified.id,
      providerId: business.id,
      dedupeKey: `request-available:${notified.id}:${business.id}`,
    },
  });
  return { noEligible, notified, business };
}

function row(page: Page, requestId: string) {
  return page.locator(`[data-testid="unanswered-row"][data-request-id="${requestId}"]`);
}

test.describe('Teklifsiz talepler (G-10 PR-B)', () => {
  test('a super admin reads the queue, follows a row to its reach panel and to the filtered mail log', async ({
    browser,
  }) => {
    const scene = await seedScene();
    const account = await createAdmin();
    const admin = await Actor.open(browser, 'admin-unanswered', primaryRuntime, { viewport: DESKTOP });

    try {
      await admin.loginToAdmin(account.email, account.password);
      await admin.gotoAdmin('/requests/unanswered');
      await assertNoErrorScreen(admin.page);
      await expect(admin.page.getByRole('heading', { level: 1 })).toHaveText('Teklifsiz talepler');

      const lonely = row(admin.page, scene.noEligible.id);
      const notified = row(admin.page, scene.notified.id);
      await expect(lonely).toHaveAttribute('data-state', 'NO_ELIGIBLE_PROVIDER');
      await expect(lonely).toHaveAttribute('data-priority', 'OVER_72H');
      await expect(lonely.getByTestId('unanswered-eligible')).toHaveText('0');
      await expect(notified).toHaveAttribute('data-state', 'NOTIFIED_NO_OFFER');
      await expect(notified.getByTestId('unanswered-state')).toHaveText('Bildirim gönderildi, teklif yok');
      await expect(notified.getByTestId('unanswered-notifications')).toContainText('Gönderildi 1');
      await expect(notified.getByTestId('unanswered-logs-link')).toHaveAttribute(
        'href',
        `/notifications?requestId=${scene.notified.id}&template=request-available`,
      );
      // Read-only: no action on the queue but opening.
      await expect(admin.page.getByTestId('unanswered-table').getByRole('button')).toHaveCount(0);

      // The state view narrows the list to its own rows.
      await admin.page.getByTestId('unanswered-view-no_eligible_provider').click();
      await expect(admin.page).toHaveURL(/state=NO_ELIGIBLE_PROVIDER/);
      await expect(row(admin.page, scene.noEligible.id)).toHaveCount(1);
      await expect(row(admin.page, scene.notified.id)).toHaveCount(0);

      // ---- the reach panel ----------------------------------------------
      await admin.gotoAdmin(`/requests/${scene.notified.id}?tab=ulasim`);
      await assertNoErrorScreen(admin.page);
      await expect(admin.page.getByTestId('reach-state')).toHaveAttribute('data-state', 'NOTIFIED_NO_OFFER');
      await expect(admin.page.getByTestId('reach-description')).toContainText('teslim ya da okunma kanıtı değildir');
      await expect(admin.page.getByTestId('reach-eligible-count')).toHaveText('1');
      await expect(admin.page.getByTestId('reach-notifications')).toBeVisible();
      const providerRow = admin.page.locator(
        `[data-testid="reach-provider-row"][data-provider-id="${scene.business.id}"]`,
      );
      await expect(providerRow).toContainText(scene.business.businessName);
      await expect(providerRow).toContainText('Gönderildi');
      await expect(admin.page.getByTestId('reach-panel').getByRole('button')).toHaveCount(0);

      await admin.page.getByTestId('reach-logs-link').click();
      await expect(admin.page).toHaveURL(new RegExp(`/notifications\\?requestId=${scene.notified.id}&template=request-available`));
      await assertNoErrorScreen(admin.page);
      await expect(admin.page.getByTestId('notification-row')).toHaveCount(1);
    } finally {
      await admin.close();
    }
  });

  test('REQUESTS_READ alone sees states and counts, but no mails and no businesses', async ({ browser }) => {
    const scene = await seedScene();
    const staff = await createStaffAdmin(['REQUESTS_READ']);
    const actor = await Actor.open(browser, 'admin-unanswered-narrow', primaryRuntime, { viewport: DESKTOP });

    try {
      await actor.loginToAdmin(staff.email, staff.password);
      await actor.gotoAdmin('/requests/unanswered');
      await assertNoErrorScreen(actor.page);
      await expect(row(actor.page, scene.notified.id)).toHaveAttribute('data-state', 'NOTIFIED_NO_OFFER');
      await expect(actor.page.getByTestId('unanswered-notifications')).toHaveCount(0);
      await expect(actor.page.getByTestId('unanswered-logs-link')).toHaveCount(0);

      await actor.gotoAdmin(`/requests/${scene.notified.id}?tab=ulasim`);
      await assertNoErrorScreen(actor.page);
      await expect(actor.page.getByTestId('reach-state')).toHaveAttribute('data-state', 'NOTIFIED_NO_OFFER');
      await expect(actor.page.getByTestId('reach-notifications')).toHaveCount(0);
      await expect(actor.page.getByTestId('reach-providers')).toHaveCount(0);
      expect(await actor.page.locator('main').innerText()).not.toContain(scene.business.businessName);
    } finally {
      await actor.close();
    }
  });

  test('the dashboard\'s "no eligible provider" number is the queue view\'s own count', async ({ browser }) => {
    await seedScene();
    const account = await createAdmin();
    const admin = await Actor.open(browser, 'admin-unanswered-dashboard', primaryRuntime, { viewport: DESKTOP });

    try {
      await admin.loginToAdmin(account.email, account.password);
      await admin.gotoAdmin('/');
      await assertNoErrorScreen(admin.page);
      const cell = admin.page.locator('[data-testid="dashboard-reach-queue"][data-metric="noEligibleProviderRequests"]');
      // Digits only: a partial count reads "En az 1.000" (thousands grouped).
      const shown = Number.parseInt(
        ((await cell.getByTestId('dashboard-queue-value').textContent()) ?? '').replace(/\D/g, ''),
        10,
      );
      expect(shown).toBeGreaterThanOrEqual(1);
      // Below the scan cap here: the card claims no partial count.
      await expect(admin.page.getByTestId('dashboard-reach-partial')).toHaveCount(0);
      await expect(cell).not.toHaveAttribute('data-partial', 'true');

      await cell.click();
      await expect(admin.page).toHaveURL(/\/requests\/unanswered\?state=NO_ELIGIBLE_PROVIDER$/);
      await assertNoErrorScreen(admin.page);
      await expect(admin.page.getByTestId('unanswered-view-no_eligible_provider')).toContainText(String(shown));
    } finally {
      await admin.close();
    }
  });
});
