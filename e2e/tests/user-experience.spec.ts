import { expect, test, type Page } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import {
  createCategory,
  createCustomer,
  createProvider,
  createRouterRule,
  createSelectQuestion,
  generateFixturePassword,
  prisma,
  uniqueLocation,
} from '../src/fixtures';
import { primaryRuntime } from '../src/runtime';

/**
 * Gap analysis package 10, through real screens: a closed account (U-13), the
 * request tabs (M-07), the verification link (M-08), a routing step that leads
 * nowhere (M-09) and a provider's own password change (H-10). Read receipts and
 * message history (M-04, M-05) are in messaging.spec.ts, where a match exists.
 */

async function expectNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label}: ${overflow}px wider than the viewport`).toBeLessThanOrEqual(0);
}

test('a closed account is told so only after its own password', async ({ browser }) => {
  const account = await createCustomer();
  await prisma().user.update({ where: { id: account.id }, data: { isActive: false } });
  const visitor = await Actor.open(browser, 'kapali-hesap', primaryRuntime);
  const signIn = async (password: string) => {
    await visitor.gotoWeb('/login');
    await visitor.page.locator('input[name="email"]').fill(account.email);
    await visitor.page.locator('input[name="password"]').fill(password);
    await visitor.page.getByRole('button', { name: 'Giriş Yap' }).click();
  };

  try {
    await signIn(generateFixturePassword());
    await expect(visitor.page.getByTestId('login-error')).toContainText('E-posta veya şifre hatalı');
    await expect(visitor.page.getByTestId('login-inactive-contact')).toHaveCount(0);

    await signIn(account.password);
    await expect(visitor.page.getByTestId('login-error')).toContainText('Hesabınız kapatılmış');
    await expect(visitor.page.getByTestId('login-activation-hint')).toHaveCount(0);
    await visitor.page.getByTestId('login-inactive-contact').click();
    await expect(visitor.page).toHaveURL(/\/iletisim$/);
  } finally {
    await visitor.close();
  }
});

test('the verification link can be asked for again, and not twice in a row', async ({ browser }) => {
  const account = await createCustomer();
  await prisma().user.update({ where: { id: account.id }, data: { emailVerifiedAt: null } });
  const customer = await Actor.open(browser, 'eposta-dogrulama', primaryRuntime, {
    viewport: { width: 360, height: 740 },
  });

  try {
    await customer.loginToWeb(account.email, account.password);
    await customer.gotoWeb('/account/profile');
    const button = customer.page.getByTestId('email-verification-resend');
    await expect(button).toBeEnabled();
    await button.click();

    await expect(customer.page.getByTestId('email-verification-message')).toContainText('gönderildi');
    await expect(button).toBeDisabled();
    await expect(customer.page.getByTestId('email-verification-wait')).toContainText(/[45] dk/);
    await expectNoHorizontalOverflow(customer.page, 'profile');
    expect(await prisma().emailVerificationToken.count({ where: { userId: account.id } })).toBe(1);

    // Proven, the card has nothing left to offer.
    await prisma().user.update({ where: { id: account.id }, data: { emailVerifiedAt: new Date() } });
    await customer.gotoWeb('/account/profile');
    await expect(customer.page.getByTestId('email-verification-card')).toHaveCount(0);
  } finally {
    await customer.close();
  }
});

test('a routing answer that leads to a closed service comes back with a reason', async ({ browser }) => {
  const open = await createCategory(2, { namePrefix: 'E2E Açık Hizmet' });
  const closing = await createCategory(2, { namePrefix: 'E2E Kapanan Hizmet' });
  const router = await createCategory(1, { kind: 'ROUTER', namePrefix: 'E2E Yönlendiren' });
  const question = await createSelectQuestion({
    categoryId: router.id,
    key: 'secim',
    label: 'Hangisi?',
    sortOrder: 10,
    isRequired: true,
    isRouter: true,
    options: [
      { key: 'acik', label: 'Açık' },
      { key: 'kapanan', label: 'Kapanan' },
    ],
  });
  await createRouterRule({ questionId: question.id, optionKey: 'acik', targetCategoryId: open.id });
  await createRouterRule({ questionId: question.id, optionKey: 'kapanan', targetCategoryId: closing.id });
  const visitor = await Actor.open(browser, 'yonlendirme', primaryRuntime);

  try {
    await visitor.gotoWeb(`/categories/${router.slug}`);
    await expect(visitor.page.getByTestId('router-step')).toBeVisible();
    await prisma().serviceCategory.update({
      where: { id: closing.id },
      data: { status: 'INACTIVE', isActive: false },
    });

    await visitor.page.getByTestId('router-option').selectOption('kapanan');
    await visitor.page.getByRole('button', { name: 'Devam et' }).click();
    await expect(visitor.page.getByTestId('router-step-error')).toContainText('şu anda talep almıyor');
    await assertNoErrorScreen(visitor.page);

    await visitor.page.getByTestId('router-option').selectOption('acik');
    await visitor.page.getByRole('button', { name: 'Devam et' }).click();
    await expect(visitor.page).toHaveURL(new RegExp(`/categories/${open.slug}\\?`));
  } finally {
    await visitor.close();
  }
});

test('a provider changes their password from the panel and their other session closes', async ({ browser }) => {
  const category = await createCategory(2);
  const account = await createProvider({ categoryId: category.id, location: uniqueLocation(), credits: 0 });
  const next = generateFixturePassword();
  const here = await Actor.open(browser, 'veren', primaryRuntime);
  const elsewhere = await Actor.open(browser, 'veren-diger', primaryRuntime);

  try {
    await here.loginToWeb(account.email, account.password);
    await elsewhere.loginToWeb(account.email, account.password);

    await here.gotoWeb(`/providers/${account.id}`);
    await here.page.getByTestId('provider-change-password').click();
    await expect(here.page).toHaveURL(/\/account\/password$/);
    await here.page.locator('input[name="currentPassword"]').fill(account.password);
    await here.page.locator('input[name="password"]').fill(next);
    await here.page.locator('input[name="passwordConfirm"]').fill(next);
    await here.page.getByRole('button', { name: 'Şifreyi güncelle' }).click();
    await expect(here.page.getByTestId('account-password-success')).toBeVisible();

    await here.page.getByRole('link', { name: 'Panele dön' }).click();
    await expect(here.page).toHaveURL(/\/providers\/me$/);
    await elsewhere.gotoWeb(`/providers/${account.id}`);
    await expect(elsewhere.page).toHaveURL(/\/login/);
    await elsewhere.loginToWeb(account.email, next);
  } finally {
    await Promise.all([here.close(), elsewhere.close()]);
  }
});

test('a public profile says its request button opens a general request', async ({ browser }) => {
  const category = await createCategory(2);
  const provider = await createProvider({ categoryId: category.id, location: uniqueLocation(), credits: 0 });
  const visitor = await Actor.open(browser, 'profil-ziyaret', primaryRuntime, { viewport: { width: 360, height: 740 } });
  try {
    await visitor.gotoWeb(`/isletme/${provider.id}`);
    await expect(visitor.page.getByTestId('profile-general-request')).toHaveText('Genel talep oluştur');
    await expect(visitor.page.locator('main')).toContainText('yalnız bu işletmeye gitmez');
    await expectNoHorizontalOverflow(visitor.page, 'profile');
  } finally {
    await visitor.close();
  }
});
