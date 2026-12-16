import { expect, test, type Browser, type Page, type TestInfo } from '@playwright/test';
import { resolve } from 'node:path';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { confirmThrough } from '../src/confirm-dialog';
import {
  createAdmin,
  createCategory,
  createClaimableCustomer,
  createCustomer,
  generateFixturePassword,
  prisma,
  type SeededCategory,
} from '../src/fixtures';
import { expectHydrated } from '../src/hydration';
import { emailCountFor, waitForLatestActivationUrl } from '../src/outbox';
import { artifactsDir, primaryRuntime } from '../src/runtime';

/**
 * TT-ACT-001, after the staging acceptance: what a person is told about an
 * activation mail and an activation link, and where they land once they are in.
 *
 * - Nobody is told a mail was sent when none was: a request held by the
 *   cooldown, and one whose mail failed, read the same honest sentence.
 * - Signing in or activating goes back to the request this browser left
 *   half-way — for the account it belongs to, and for nobody else.
 * - A link that no longer opens says which kind it is and offers a way on.
 *
 * The limits themselves are the API's and are covered there
 * (customer-activation-cooldown.spec.ts); here they are only met, never moved.
 */

const PASSWORD = generateFixturePassword();
const PHONE_WIDTHS = [320, 390] as const;
const SCREENSHOTS = resolve(artifactsDir, 'screens');
const DESCRIPTION = 'Salon klimasının montajı ve ilk bakımı gerekiyor.';
const DRAFT_COOKIE = 'taktic_request_draft';

/** Own draft budget per test; see request-identity-gate.spec.ts on client addresses. */
let serial = 0;
async function openVisitor(browser: Browser, testInfo: TestInfo): Promise<Actor> {
  serial += 1;
  return Actor.open(browser, 'web', primaryRuntime, {
    extraHTTPHeaders: { 'x-forwarded-for': `10.${97 + testInfo.retry}.${testInfo.workerIndex % 250}.${serial}` },
  });
}

const activationMails = (email: string) => emailCountFor(email, 'customer-activation');

/** Asks for a link on the public "send it again" page, through its own form. */
async function requestLinkByEmail(page: Page, email: string): Promise<void> {
  await page.goto(new URL('/login/aktivasyon', primaryRuntime.webUrl).toString(), { waitUntil: 'domcontentloaded' });
  await submitResendForm(page, email);
}

async function submitResendForm(page: Page, email: string): Promise<void> {
  const form = page.getByTestId('activation-resend-form');
  await expectHydrated(form.locator('input[name="email"]'));
  await form.locator('input[name="email"]').fill(email);
  await form.locator('button[type="submit"]').click();
  await expect(page.getByTestId('activation-resend-sent')).toBeVisible();
}

async function activateWithPassword(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Şifre belirleyin' })).toBeVisible();
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.locator('input[name="passwordConfirm"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Şifreyi Kaydet' }).click();
  await expect(page).not.toHaveURL(/\/activate-customer/);
  await assertNoErrorScreen(page);
}

/** The marketplace form with this contact typed and the check answered. */
async function typeContactOnForm(
  visitor: Actor,
  category: SeededCategory,
  contact: { name: string; phone: string; email: string },
): Promise<void> {
  await visitor.gotoWeb(`/categories/${category.slug}`);
  const form = visitor.page.locator('form.form-card');
  const email = form.locator('input[name="customerEmail"]');
  await expectHydrated(email);
  await form.locator('input[name="customerName"]').fill(contact.name);
  await form.locator('input[name="customerPhone"]').fill(contact.phone);
  await email.fill(contact.email);
  await email.blur();
}

async function expectOnForm(page: Page, category: SeededCategory): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/categories/${category.slug}$`));
  await expect(page.getByTestId('account-contact-summary')).toBeVisible();
  await assertNoErrorScreen(page);
}

/** Puts a description into the parked draft, so "restored" is seen and not assumed. */
async function describeDraftOf(userId: string): Promise<void> {
  const draft = await prisma().requestDraft.findFirstOrThrow({ where: { expectedUserId: userId, consumedAt: null } });
  await prisma().requestDraft.update({
    where: { id: draft.id },
    data: { payload: { ...(draft.payload as object), description: DESCRIPTION } },
  });
}

async function expectDescriptionRestored(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Devam et' }).click();
  await expect(page.locator('textarea[name="description"]')).toHaveValue(DESCRIPTION);
}

/** At each phone width: nothing wider than the screen, every way on inside it and tappable. */
async function expectFitsPhones(page: Page, name: string): Promise<void> {
  const before = page.viewportSize();
  for (const width of PHONE_WIDTHS) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${name} at ${width}px`).toBeLessThanOrEqual(0);
    for (const control of await page.locator('a.auth-screen-submit, button.auth-screen-submit, .identity-notice button').all()) {
      const box = (await control.boundingBox())!;
      expect(box.x, `${name} at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${name} at ${width}px`).toBeLessThanOrEqual(width);
    }
    await page.screenshot({ path: resolve(SCREENSHOTS, `tt-act-001-${name}-${width}.png`), fullPage: true });
  }
  if (before) await page.setViewportSize(before);
}

test.describe('TT-ACT-001: etkinleştirme bağlantıları', () => {
  test('bekleme süresinde "gönderildi" denmez; önceki bağlantı güncel taslağa döndürür', async ({ browser }, testInfo) => {
    const category = await createCategory(3, { namePrefix: 'E2E Aktivasyon Bekleme' });
    const customer = await createClaimableCustomer('E2E Bekleme');
    const visitor = await openVisitor(browser, testInfo);
    const { page } = visitor;

    try {
      // The only mail: written before there was any draft, so it points nowhere near the form.
      await requestLinkByEmail(page, customer.email);
      await expect(page.getByTestId('activation-resend-sent')).not.toContainText('gönderdik');
      await expect(page.getByTestId('activation-resend-sent')).toContainText('yenisi gönderilmeyebilir');
      await expectFitsPhones(page, 'yeniden-iste-sonuc');
      const url = await waitForLatestActivationUrl(customer.email);
      expect(activationMails(customer.email)).toBe(1);

      await typeContactOnForm(visitor, category, customer);
      await page.getByTestId('identity-activate-cta').click();
      const notice = page.getByTestId('identity-activation-sent');
      await expect(notice).toBeVisible();
      await expect(notice).not.toContainText('gönderdik');
      await expect(notice).toContainText('yenisi gönderilmeyebilir');
      await expectFitsPhones(page, 'form-bildirimi');

      // Asking again inside the cooldown: the same sentence, and still one mail.
      const again = page.waitForResponse((response) => response.url().endsWith('/request-identity-check/activate'));
      await page.getByTestId('identity-activate-again').click();
      expect((await again).status()).toBe(202);
      await expect(notice).toBeVisible();
      expect(activationMails(customer.email)).toBe(1);
      await describeDraftOf(customer.id);

      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await activateWithPassword(page);
      await expectOnForm(page, category);
      await expectDescriptionRestored(page);
    } finally {
      await visitor.close();
    }
  });

  test('e-posta gönderimi başarısız olduysa yeniden istemek hemen yeni bağlantı üretir', async ({ browser }, testInfo) => {
    const category = await createCategory(3, { namePrefix: 'E2E Aktivasyon Hata' });
    const customer = await createClaimableCustomer('E2E Gönderim Hatası');
    const visitor = await openVisitor(browser, testInfo);
    const { page } = visitor;

    try {
      await typeContactOnForm(visitor, category, customer);
      await page.getByTestId('identity-activate-cta').click();
      await expect(page.getByTestId('identity-activation-sent')).toBeVisible();
      const first = await waitForLatestActivationUrl(customer.email);

      // The suite's transport cannot fail, so the outcome is written where a
      // refused send records it. The failing send itself is the API spec's.
      const marked = await prisma().notificationLog.updateMany({
        where: { userId: customer.id, template: 'customer-activation' },
        data: { status: 'FAILED' },
      });
      expect(marked.count).toBe(1);

      await page.getByTestId('identity-activate-again').click();
      await expect.poll(() => activationMails(customer.email)).toBe(2);
      const second = await waitForLatestActivationUrl(customer.email);
      expect(second).not.toBe(first);

      await page.goto(first, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Bu bağlantının yerine yenisi oluşturuldu' })).toBeVisible();
      await page.goto(second, { waitUntil: 'domcontentloaded' });
      await activateWithPassword(page);
      await expectOnForm(page, category);
    } finally {
      await visitor.close();
    }
  });

  test('girişten sonra yalnız taslağın sahibi forma döner', async ({ browser }, testInfo) => {
    const category = await createCategory(3, { namePrefix: 'E2E Aktivasyon Dönüş' });
    const owner = await createCustomer('E2E Taslak Sahibi');
    const other = await createCustomer('E2E Başka Hesap');
    const visitor = await openVisitor(browser, testInfo);
    const { page } = visitor;

    try {
      await typeContactOnForm(visitor, category, owner);
      await page.getByTestId('identity-login-cta').click();
      await expect(page).toHaveURL(/\/login\?/);
      await describeDraftOf(owner.id);

      // Somebody else on the same browser, through the plain sign-in page: no hint of the draft.
      await visitor.loginToWeb(other.email, other.password);
      await expect(page).toHaveURL(/\/requests\/my$/);

      // Their session gone, the draft's cookie kept — the owner signs in the same way.
      await visitor.context.clearCookies({ name: 'taktic_session' });
      expect((await visitor.context.cookies()).some((cookie) => cookie.name === DRAFT_COOKIE)).toBe(true);
      await visitor.loginToWeb(owner.email, owner.password);
      await expectOnForm(page, category);
      await expectDescriptionRestored(page);

      // Another browser of the owner's holds no draft cookie, and gets no draft.
      const elsewhere = await openVisitor(browser, testInfo);
      try {
        await elsewhere.loginToWeb(owner.email, owner.password);
        await expect(elsewhere.page).toHaveURL(/\/requests\/my$/);
      } finally {
        await elsewhere.close();
      }
    } finally {
      await visitor.close();
    }
  });

  test('yöneticinin yeniden oluşturduğu bağlantı öncekinin yerine geçer; kullanılan bağlantı girişe götürür', async ({
    browser,
  }, testInfo) => {
    const customer = await createClaimableCustomer('E2E Yönetici Bağlantısı');
    const operator = await createAdmin();
    const admin = await Actor.open(browser, 'admin', primaryRuntime);
    const visitor = await openVisitor(browser, testInfo);
    const { page } = visitor;

    try {
      await requestLinkByEmail(page, customer.email);
      const mailed = await waitForLatestActivationUrl(customer.email);

      await admin.loginToAdmin(operator.email, operator.password);
      await admin.gotoAdmin(`/customers/${customer.id}`);
      const issue = admin.page.getByTestId('customer-activation-issue');
      await expectHydrated(issue);
      await issue.click();
      // A live link exists, so the API refuses the plain issue and the form asks first.
      await expect(admin.page.getByTestId('customer-activation-error')).toBeVisible();
      await confirmThrough(issue, 'Evet, yeni bağlantı oluştur');
      const shown = admin.page.getByTestId('customer-activation-url');
      await expect(shown).toContainText('token=');
      const handedOver = (await shown.textContent())!.trim();
      expect(activationMails(customer.email), 'the operator’s link is not mailed').toBe(1);

      await page.goto(mailed, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Bu bağlantının yerine yenisi oluşturuldu' })).toBeVisible();
      await expect(page.getByTestId('activation-link-refusal')).not.toContainText(customer.email);
      await expect(page.getByRole('link', { name: 'Yeni bağlantı iste' })).toHaveAttribute('href', '/login/aktivasyon');
      await expectFitsPhones(page, 'yenisi-olusturuldu');

      await page.goto(handedOver, { waitUntil: 'domcontentloaded' });
      await expectFitsPhones(page, 'sifre-belirle');
      await activateWithPassword(page);

      await page.goto(handedOver, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Bağlantı zaten kullanılmış' })).toBeVisible();
      await expectFitsPhones(page, 'kullanilmis');
      await page.goto(mailed, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Hesabınız zaten etkin' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Giriş yap' })).toHaveAttribute('href', '/login');
    } finally {
      await Promise.all([admin.close(), visitor.close()]);
    }
  });

  test('süresi dolan bağlantının sayfasından yenisi istenir ve çalışır; bilinmeyen bağlantı da yol gösterir', async ({
    browser,
  }, testInfo) => {
    const customer = await createClaimableCustomer('E2E Süresi Dolan');
    const visitor = await openVisitor(browser, testInfo);
    const { page } = visitor;

    try {
      await visitor.gotoWeb('/activate-customer?token=boyle-bir-baglanti-yok&errorMessage=ENJEKTE');
      await expect(page.getByRole('heading', { name: 'Bağlantı geçersiz' })).toBeVisible();
      await expect(page.locator('body')).not.toContainText('ENJEKTE');
      await expect(page.getByRole('link', { name: 'Yeni bağlantı iste' })).toBeVisible();
      await expectFitsPhones(page, 'gecersiz');

      await requestLinkByEmail(page, customer.email);
      const expired = await waitForLatestActivationUrl(customer.email);
      await prisma().customerActivationToken.updateMany({
        where: { customerId: customer.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await page.goto(expired, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Bağlantının süresi dolmuş' })).toBeVisible();
      await expectFitsPhones(page, 'suresi-dolmus');

      await page.getByRole('link', { name: 'Yeni bağlantı iste' }).click();
      await expect(page).toHaveURL(/\/login\/aktivasyon$/);
      await submitResendForm(page, customer.email);
      await expect.poll(() => activationMails(customer.email)).toBe(2);
      await page.goto(await waitForLatestActivationUrl(customer.email), { waitUntil: 'domcontentloaded' });
      await activateWithPassword(page);
      await expect(page).toHaveURL(/\/requests\/my$/);
    } finally {
      await visitor.close();
    }
  });

  test('marka, büyük harfli etiketlerin içinde de TakTick yazılır', async ({ browser }, testInfo) => {
    const visitor = await openVisitor(browser, testInfo);
    const { page } = visitor;

    try {
      for (const path of [
        '/',
        '/login',
        '/login/aktivasyon',
        '/login/aktivasyon?sent=1',
        '/register',
        '/register/customer',
        '/register/customer?notice=activation-sent',
        '/register/provider',
        '/sifre-unuttum',
        '/providers/register',
        '/vitrin',
        '/categories',
      ]) {
        await visitor.gotoWeb(path);
        await assertNoErrorScreen(page);
        // innerText is what is on the screen: text-transform included.
        const text = await page.locator('body').innerText();
        expect(text, path).not.toMatch(/TAKT[Iİ]CK/);
      }
      await visitor.gotoWeb('/login');
      expect(await page.locator('.kicker').first().innerText()).toBe('TakTick HESABI');
      await expectFitsPhones(page, 'giris');
      await visitor.gotoWeb('/register/customer?notice=activation-sent');
      await expect(page.locator('body')).not.toContainText('gönderdik');
      await expectFitsPhones(page, 'kayit-bildirimi');
    } finally {
      await visitor.close();
    }
  });
});
