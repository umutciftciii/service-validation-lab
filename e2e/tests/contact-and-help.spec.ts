import { expect, test, type Page } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { createAdmin, prisma } from '../src/fixtures';
import { primaryRuntime } from '../src/runtime';

/**
 * U-09 / U-14: reaching the desk without an account, and the help pages.
 *
 * The message goes from the public form to the operators' inbox through real
 * screens, and the operator closes it there.
 */

async function expectNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label}: the page is ${overflow}px wider than the viewport`).toBeLessThanOrEqual(0);
}

test('a visitor who cannot sign in writes from the login screen and an operator closes the message', async ({
  browser,
}) => {
  const adminAccount = await createAdmin();
  const stamp = Date.now().toString(36);
  const email = `ziyaretci-${stamp}@ornek.test`;
  const body = `Şifremi sıfırladım ama giriş yapamıyorum.\nİkinci satır ${stamp}`;

  // The form allows five messages per address in ten minutes; this test brings its own.
  const visitor = await Actor.open(browser, 'visitor', primaryRuntime, {
    extraHTTPHeaders: { 'x-forwarded-for': `10.77.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}` },
  });
  const admin = await Actor.open(browser, 'admin', primaryRuntime);

  try {
    await visitor.gotoWeb('/login');
    await visitor.page.getByTestId('login-contact-link').click();
    await expect(visitor.page).toHaveURL(/\/iletisim$/);
    await expect(visitor.page.getByTestId('contact-signed-in-hint')).toHaveCount(0);

    const form = visitor.page.getByTestId('contact-form');
    await form.locator('[name="topic"]').selectOption('ACCOUNT_ACCESS');
    await form.locator('[name="name"]').fill('Deneme Ziyaretçi');
    await form.locator('[name="email"]').fill(email);
    await form.locator('[name="message"]').fill(body);
    await visitor.page.getByTestId('contact-submit').click();
    await expect(visitor.page.getByTestId('contact-sent')).toBeVisible();

    await admin.loginToAdmin(adminAccount.email, adminAccount.password);
    await admin.gotoAdmin('/support/contact');
    const row = admin.page.getByTestId('contact-message-row').filter({ hasText: email });
    await expect(row).toContainText(`İkinci satır ${stamp}`);
    await expect(row.getByRole('link', { name: 'E-postayla yanıtla' })).toHaveAttribute(
      'href',
      new RegExp(`^mailto:${email}\\?subject=`),
    );
    await row.getByTestId('contact-message-toggle').click();
    await expect(admin.page.getByTestId('contact-status-saved')).toBeVisible();
    await expect(admin.page.getByTestId('contact-message-row').filter({ hasText: email })).toHaveCount(0);

    await admin.page.getByTestId('contact-view-handled').click();
    const closed = admin.page.getByTestId('contact-message-row').filter({ hasText: email });
    await expect(closed).toContainText('Yanıtlandı');

    const stored = await prisma().contactMessage.findFirstOrThrow({ where: { email }, include: { events: true } });
    expect(stored.body).toBe(body);
    expect(stored.handledById).toBe(adminAccount.id);
    expect(stored.events).toHaveLength(1);
    await assertNoErrorScreen(admin.page);
  } finally {
    await visitor.close();
    await admin.close();
  }
});

test('the help pages answer both sides without signing in and fit a phone', async ({ browser }) => {
  const visitor = await Actor.open(browser, 'visitor', primaryRuntime, { viewport: { width: 320, height: 720 } });
  try {
    for (const path of ['/yardim', '/yardim/musteri', '/yardim/hizmet-veren', '/iletisim']) {
      await visitor.gotoWeb(path);
      await expect(visitor.page).toHaveURL(new RegExp(`${path}$`));
      await expect(visitor.page.locator('h1')).toHaveCount(1);
      await assertNoErrorScreen(visitor.page);
      await expectNoHorizontalOverflow(visitor.page, path);
    }

    await visitor.gotoWeb('/yardim/hizmet-veren');
    const refund = visitor.page.locator('#kredi-gorulmeyen');
    await refund.locator('summary').click();
    const policy = await prisma().operationsSettings.findFirst({ select: { unviewedOfferRefundWindowHours: true } });
    await expect(refund).toContainText(`${policy?.unviewedOfferRefundWindowHours ?? 48} saat`);
    await expectNoHorizontalOverflow(visitor.page, 'open answer');
  } finally {
    await visitor.close();
  }
});
