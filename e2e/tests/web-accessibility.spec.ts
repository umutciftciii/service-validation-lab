import { expect, test } from '@playwright/test';
import { auditPage, expectVisibleFocus, tabTo } from '../src/accessibility';
import { Actor, assertNoErrorScreen } from '../src/actors';
import {
  createCategory,
  createCustomer,
  createEntitlement,
  createOfferPackage,
  createProvider,
  creditBalance,
  prisma,
  requestFormValues,
  uniqueLocation,
} from '../src/fixtures';
import { istanbulDay } from '../src/journeys';
import { seedOffer } from '../src/offer-fixtures';
import { seedCustomerRequest } from '../src/request-fixtures';
import { primaryRuntime } from '../src/runtime';

/**
 * U-12 and T-05 for the web application: every screen against WCAG's automated
 * rules and the page frame, and the two journeys the product exists for — a
 * request and an offer — walked with the keyboard alone.
 *
 * admin-accessibility.spec.ts is the same idea for the admin panel.
 */

const PUBLIC_SCREENS = [
  '/',
  '/categories',
  '/categories?q=olmayan-hizmet',
  '/vitrin',
  '/login',
  '/login?error=1',
  '/login/aktivasyon',
  '/sifre-unuttum',
  '/register/customer',
  '/register/provider',
  '/providers/register',
  '/providers/success',
  '/iletisim',
  '/yardim',
  '/yardim/musteri',
  '/yardim/hizmet-veren',
  '/sozlesmeler/iletisim-paylasimi',
  '/boyle-bir-sayfa-yok',
];

const PHONE = { width: 390, height: 844 };

async function auditAll(actor: Actor, paths: string[]): Promise<{ problems: string[]; titles: Map<string, string> }> {
  const problems: string[] = [];
  const titles = new Map<string, string>();
  for (const path of paths) {
    await actor.gotoWeb(path);
    await assertNoErrorScreen(actor.page);
    problems.push(...(await auditPage(actor.page, path)));
    // Keyed by where it ended up: a screen may send the person to another one.
    titles.set(new URL(actor.page.url()).pathname, await actor.page.title());
  }
  return { problems, titles };
}

/** No two screens share a title; a query string does not make another screen. */
function expectOwnTitles(titles: Map<string, string>) {
  const byTitle = new Map<string, Set<string>>();
  for (const [path, title] of titles) {
    byTitle.set(title, (byTitle.get(title) ?? new Set()).add(path));
  }
  expect([...byTitle].filter(([, routes]) => routes.size > 1).map(([title, routes]) => `${title}: ${[...routes].join(', ')}`)).toEqual([]);
}

test.describe('web accessibility (U-12, T-05)', () => {
  for (const [name, viewport] of [
    ['desktop', { width: 1280, height: 900 }],
    ['phone', PHONE],
  ] as const) {
    test(`public screens on a ${name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const category = await createCategory(2);
      const visitor = await Actor.open(browser, `a11y-public-${name}`, primaryRuntime, { viewport });
      try {
        const { problems, titles } = await auditAll(visitor, [...PUBLIC_SCREENS, `/categories/${category.slug}`]);

        // The category search with its suggestions open: typed, arrowed to, chosen.
        // The browser's own call goes to the address baked into the bundle, which
        // in this suite is not the test API; the answer still comes from it.
        await visitor.page.route(/\/categories\?q=[^&]*&limit=8$/, async (route) => {
          const url = new URL(route.request().url());
          const answer = await fetch(`${primaryRuntime.apiUrl}${url.pathname}${url.search}`);
          await route.fulfill({
            status: answer.status,
            contentType: 'application/json',
            headers: {
              'access-control-allow-origin': route.request().headers().origin ?? primaryRuntime.webUrl,
              'access-control-allow-credentials': 'true',
            },
            body: await answer.text(),
          });
        });
        await visitor.gotoWeb('/categories');
        const search = visitor.page.getByRole('combobox', { name: 'Hizmet kategorisi ara' });
        await expect(async () => {
          await search.fill(category.name);
          await expect(visitor.page.getByRole('option', { name: category.name })).toBeVisible({ timeout: 2_000 });
        }).toPass({ timeout: 20_000 });
        problems.push(...(await auditPage(visitor.page, '/categories (öneriler açık)')));
        await expect(search).toHaveAttribute('aria-activedescendant', /-0$/);
        await search.press('Enter');
        await expect(visitor.page).toHaveURL(new RegExp(`/categories/${category.slug}$`));

        expect(problems).toEqual([]);
        expectOwnTitles(titles);
      } finally {
        await visitor.close();
      }
    });

    test(`customer panel on a ${name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const location = uniqueLocation();
      const category = await createCategory(2);
      const account = await createCustomer();
      const provider = await createProvider({ categoryId: category.id, location, credits: 10 });
      const request = await seedCustomerRequest({
        customerId: account.id,
        categoryId: category.id,
        location,
        content: 'full',
      });
      const offer = await seedOffer({ requestId: request.id, providerId: provider.id, refund: 'pending' });
      const customer = await Actor.open(browser, `a11y-customer-${name}`, primaryRuntime, { viewport });
      try {
        await customer.loginToWeb(account.email, account.password);
        const { problems, titles } = await auditAll(customer, [
          '/requests/my',
          '/requests/offers',
          '/requests/matches',
          `/requests/ara?q=${encodeURIComponent(category.name)}`,
          `/requests/${request.id}/offers`,
          `/requests/${request.id}/offers/${offer.id}`,
          '/mesajlar',
          '/destek',
          '/destek/yeni',
          '/account/profile',
          '/account/password',
        ]);
        expect(problems).toEqual([]);
        expectOwnTitles(titles);
      } finally {
        await customer.close();
      }
    });

    test(`provider panel on a ${name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const location = uniqueLocation();
      const category = await createCategory(2);
      const customer = await createCustomer();
      const account = await createProvider({ categoryId: category.id, location, credits: 10 });
      const [open, offered] = await Promise.all(
        [0, 1].map(() =>
          seedCustomerRequest({ customerId: customer.id, categoryId: category.id, location, content: 'full' }),
        ),
      );
      const offer = await seedOffer({ requestId: offered!.id, providerId: account.id, refund: 'pending' });
      // The package cards exist only when something is on sale, one of them marked as the best price.
      await createOfferPackage({ type: 'ONE_TIME_CREDITS', creditAmount: 10 });
      await createOfferPackage({ type: 'ONE_TIME_CREDITS', creditAmount: 40 });
      const quota = await createOfferPackage({ type: 'MONTHLY_QUOTA' });
      await createEntitlement({ providerId: account.id, packageId: quota.id, packageName: quota.name, type: 'MONTHLY_QUOTA' });
      const provider = await Actor.open(browser, `a11y-provider-${name}`, primaryRuntime, { viewport });
      try {
        await provider.loginToWeb(account.email, account.password);
        const base = `/providers/${account.id}`;
        const { problems, titles } = await auditAll(provider, [
          '/providers/me',
          base,
          `${base}/edit`,
          `${base}/requests`,
          `${base}/requests/${open!.id}`,
          `${base}/offers`,
          `${base}/offers/${offer.id}`,
          `${base}/ara?q=${encodeURIComponent(category.name)}`,
          `${base}/credits`,
          `${base}/subscriptions`,
          `${base}/package-purchases`,
          `${base}/degerlendirmeler`,
          `${base}/aksakliklar`,
          `${base}/vitrin`,
          `${base}/vitrin/yeni`,
          `${base}/vitrin/paketler`,
          `${base}/vitrin/talepler`,
        ]);
        expect(problems).toEqual([]);
        expectOwnTitles(titles);
      } finally {
        await provider.close();
      }
    });
  }

  test('"Ana içeriğe geç" is the first stop and moves into the content', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'WebKit, like Safari, leaves links out of the Tab order by default.');
    const visitor = await Actor.open(browser, 'a11y-skip', primaryRuntime);
    try {
      for (const path of ['/', '/categories', '/providers/register']) {
        await visitor.gotoWeb(path);
        const skip = visitor.page.getByRole('link', { name: 'Ana içeriğe geç' });
        await visitor.page.keyboard.press('Tab');
        await expect(skip).toBeFocused();
        await expectInsideWindow(skip);
        await visitor.page.keyboard.press('Enter');
        // The next stop is in the content, not back in the header.
        await visitor.page.keyboard.press('Tab');
        await expect
          .poll(() => visitor.page.evaluate(() => Boolean(document.activeElement?.closest('main#icerik'))))
          .toBe(true);
      }
    } finally {
      await visitor.close();
    }
  });

  test('a customer sends a request with the keyboard alone', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'Tab order of buttons and links is a system setting in WebKit.');
    test.setTimeout(120_000);
    const location = uniqueLocation();
    const category = await createCategory(2);
    const account = await createCustomer();
    const customer = await Actor.open(browser, 'a11y-request', primaryRuntime);
    const { page } = customer;
    const values = requestFormValues(location, account.name);

    try {
      await customer.gotoWeb(`/login?redirectTo=${encodeURIComponent(`/categories/${category.slug}`)}`);
      await tabTo(page, page.locator('input[name="email"]'));
      await page.keyboard.type(account.email);
      await tabTo(page, page.locator('input[name="password"]'));
      await page.keyboard.type(account.password);
      await page.keyboard.press('Enter');
      await expect(page.locator('#request-step-contact')).toBeVisible();

      const next = page.getByRole('button', { name: 'Devam et' });
      const disclosure = page.getByTestId('contact-disclosure-accept');
      if ((await disclosure.count()) > 0) {
        await tabTo(page, disclosure);
        await page.keyboard.press('Space');
      }
      await tabTo(page, next);
      await expectVisibleFocus(next);
      await page.keyboard.press('Enter');
      await expect(page.locator('#request-step-detail')).toBeVisible();

      await tabTo(page, page.locator('textarea[name="description"]'));
      await page.keyboard.type(values.description);
      await tabTo(page, next);
      await page.keyboard.press('Enter');
      await expect(page.locator('#request-step-place')).toBeVisible();

      // Reached with Tab; the choice itself is the browser's own select, whose
      // keys differ by operating system, so it is made through the element.
      for (const [field, value] of [
        ['city', location.city],
        ['district', location.district],
      ] as const) {
        const select = page.locator(`select[name="${field}"]`);
        await tabTo(page, select);
        await select.selectOption(value);
      }
      const neighborhood = page.getByTestId('request-neighborhood');
      await expect(neighborhood.locator('option').nth(1)).toBeAttached();
      await tabTo(page, neighborhood);
      await neighborhood.selectOption({ index: 1 });

      const send = page.getByRole('button', { name: 'Talebi Gönder' });
      await tabTo(page, send);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/\/requests\/success\?id=[^&]+$/);
      expect(await prisma().serviceRequest.count({ where: { customerId: account.id } })).toBe(1);
    } finally {
      await customer.close();
    }
  });

  test('a business sends an offer and the customer opens it, with the keyboard alone', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'Tab order of buttons and links is a system setting in WebKit.');
    test.setTimeout(120_000);
    const location = uniqueLocation();
    const category = await createCategory(2);
    const customerAccount = await createCustomer();
    const account = await createProvider({ categoryId: category.id, location, credits: 10 });
    const request = await seedCustomerRequest({
      customerId: customerAccount.id,
      categoryId: category.id,
      location,
      content: 'full',
    });
    const provider = await Actor.open(browser, 'a11y-offer', primaryRuntime);
    const customer = await Actor.open(browser, 'a11y-offer-customer', primaryRuntime);

    try {
      const { page } = provider;
      await provider.loginToWeb(account.email, account.password);
      await provider.gotoWeb(`/providers/${account.id}/requests/${request.id}`);
      const form = page.locator('form.pdash-form');
      await tabTo(page, form.locator('input[name="priceAmount"]'));
      await page.keyboard.type('1500,00');
      for (const [name, value] of [
        ['estimatedStartDate', istanbulDay(3)],
        ['estimatedCompletionDate', istanbulDay(10)],
      ] as const) {
        // A date field's typing order follows the browser's language.
        await tabTo(page, form.locator(`input[name="${name}"]`));
        await form.locator(`input[name="${name}"]`).fill(value);
      }
      await tabTo(page, form.locator('textarea[name="message"]'));
      await page.keyboard.type('Aynı gün gelebilirim, işçilik dahil.');
      const send = page.getByRole('button', { name: 'Teklifi Gönder' });
      await tabTo(page, send);
      await expectVisibleFocus(send);
      await page.keyboard.press('Enter');
      await expect(page.getByText('Bu talebe daha önce teklif gönderdiniz')).toBeVisible();
      expect(await creditBalance(account.id)).toBe(8);

      // The customer: the bell says an offer arrived, and leads to it.
      await customer.loginToWeb(customerAccount.email, customerAccount.password);
      const bell = customer.page.getByTestId('panel-bell').locator('summary');
      await expect(bell).toHaveAccessibleName('Bildirimler, 1 bekleyen');
      await tabTo(customer.page, bell);
      await customer.page.keyboard.press('Enter');
      const alert = customer.page.getByRole('link', { name: `${category.name} talebiniz 1 teklif aldı` });
      await expect(alert).toBeVisible();
      await customer.page.keyboard.press('Escape');
      await expect(alert).toBeHidden();
      await expect(bell).toBeFocused();
      await customer.page.keyboard.press('Enter');
      await tabTo(customer.page, alert);
      await customer.page.keyboard.press('Enter');
      await expect(customer.page).toHaveURL(new RegExp(`/requests/${request.id}/offers$`));
      await expect(alert).toBeHidden();
      const open = customer.page.getByRole('link', { name: 'Teklifi İncele' });
      await tabTo(customer.page, open);
      await customer.page.keyboard.press('Enter');
      await expect(customer.page.getByTestId('offer-status')).toBeVisible();
    } finally {
      await Promise.all([provider.close(), customer.close()]);
    }
  });
});

async function expectInsideWindow(locator: import('@playwright/test').Locator) {
  const box = await locator.boundingBox();
  expect(box && box.width > 20 && box.x >= 0 && box.y >= 0).toBe(true);
}
