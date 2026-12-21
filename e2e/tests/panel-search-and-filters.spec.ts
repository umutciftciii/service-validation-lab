import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { createCategory, createCustomer, createOfferPackage, createProvider, prisma, uniqueLocation } from '../src/fixtures';
import { seedOffer } from '../src/offer-fixtures';
import { seedCustomerRequest } from '../src/request-fixtures';
import { primaryRuntime } from '../src/runtime';

/** U-11: what used to be disabled — the panel search, the purchase filters and the download — really answers. */

test('the customer search finds an own request and the business that offered, and nobody else', async ({ browser }) => {
  const location = uniqueLocation();
  const category = await createCategory(2, { namePrefix: 'E2E Çatı Işıklığı' });
  const account = await createCustomer();
  const stranger = await createCustomer();
  const business = await createProvider({ categoryId: category.id, location, credits: 10 });
  const own = await seedCustomerRequest({ customerId: account.id, categoryId: category.id, location, content: 'full' });
  await seedOffer({ requestId: own.id, providerId: business.id, refund: 'pending' });
  const foreign = await seedCustomerRequest({
    customerId: stranger.id,
    categoryId: category.id,
    location,
    content: 'full',
  });
  const customer = await Actor.open(browser, 'panel-arama', primaryRuntime);

  try {
    const { page } = customer;
    await customer.loginToWeb(account.email, account.password);
    await page.getByRole('searchbox', { name: 'Panelde ara' }).fill('cati isikligi');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/requests\/ara\?q=/);
    await expect(page.getByTestId('panel-search-requests').getByRole('link')).toHaveCount(1);
    await expect(page.getByTestId('panel-search-offers').getByRole('link', { name: business.businessName })).toBeVisible();

    await customer.gotoWeb(`/requests/ara?q=${encodeURIComponent(business.businessName)}`);
    await page.getByTestId('panel-search-offers').getByRole('link').click();
    await expect(page.getByTestId('offer-status')).toBeVisible();

    await customer.gotoWeb(`/requests/ara?q=${foreign.requestNumber}`);
    await expect(page.getByTestId('panel-search-count')).toHaveText('0 sonuç');
    await assertNoErrorScreen(page);
  } finally {
    await customer.close();
  }
});

test('the provider search covers open requests and sent offers; on a phone it opens from the bar', async ({ browser }) => {
  const location = uniqueLocation();
  const category = await createCategory(2);
  const account = await createCustomer();
  const business = await createProvider({ categoryId: category.id, location, credits: 10 });
  const open = await seedCustomerRequest({ customerId: account.id, categoryId: category.id, location, content: 'full' });
  const offered = await seedCustomerRequest({ customerId: account.id, categoryId: category.id, location, content: 'full' });
  await seedOffer({ requestId: offered.id, providerId: business.id, refund: 'pending' });
  const provider = await Actor.open(browser, 'panel-arama-hv', primaryRuntime, { viewport: { width: 375, height: 780 } });

  try {
    const { page } = provider;
    await provider.loginToWeb(business.email, business.password);
    await provider.gotoWeb(`/providers/${business.id}/offers`);
    await page.getByRole('link', { name: 'Panelde ara' }).click();
    await page.getByLabel('Aranacak kelime veya numara').fill(category.name);
    await page.getByRole('search', { name: 'Arama' }).getByRole('button', { name: 'Ara' }).click();
    await expect(page.getByTestId('panel-search-requests').getByRole('link')).toHaveAttribute(
      'href',
      `/providers/${business.id}/requests/${open.id}`,
    );
    await expect(page.getByTestId('panel-search-offers').getByRole('link')).toHaveCount(1);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    await provider.gotoWeb(`/providers/${business.id}/ara?q=${offered.requestNumber}`);
    await expect(page.getByTestId('panel-search-count')).toHaveText('1 sonuç');

    // The number somebody read out loud finds a request that has no offer yet,
    // and is on the screen it opens.
    await provider.gotoWeb(`/providers/${business.id}/ara?q=${open.requestNumber}`);
    await page.getByTestId('panel-search-requests').getByRole('link').click();
    await expect(page.getByTestId('request-number')).toContainText(open.requestNumber!);
  } finally {
    await provider.close();
  }
});

test('the package history filters by status and day, and downloads exactly what it shows', async ({ browser }) => {
  const location = uniqueLocation();
  const category = await createCategory(2);
  const business = await createProvider({ categoryId: category.id, location, credits: 0 });
  const outsider = await createProvider({ categoryId: category.id, location, credits: 0 });
  const creditPackage = await createOfferPackage({ type: 'ONE_TIME_CREDITS' });
  for (const [status, createdAt, name] of [
    ['FAILED', new Date('2026-09-30T20:59:00.000Z'), 'Eylül paketi'],
    ['FAILED', new Date('2026-09-30T21:01:00.000Z'), '=Ekim paketi'],
    ['CANCELLED', new Date('2026-10-05T09:00:00.000Z'), 'İptal paketi'],
  ] as const) {
    await prisma().packagePurchase.create({
      data: {
        providerId: business.id,
        packageId: creditPackage.id,
        status,
        createdAt,
        creditAmountSnapshot: 10,
        priceAmountSnapshot: 50_000,
        currencySnapshot: 'TRY',
        packageNameSnapshot: name,
        ...(status === 'FAILED' ? { failedAt: createdAt } : { cancelledAt: createdAt }),
      },
    });
  }
  const provider = await Actor.open(browser, 'paket-gecmisi', primaryRuntime);

  try {
    const { page } = provider;
    await provider.loginToWeb(business.email, business.password);
    await provider.gotoWeb(`/providers/${business.id}/package-purchases`);
    const rows = page.locator('.pdash-table tbody tr');
    await expect(rows).toHaveCount(3);

    await page.getByLabel('Durum').selectOption('FAILED');
    await page.getByLabel('Başlangıç').fill('2026-10-01');
    await page.getByRole('button', { name: 'Filtrele' }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('=Ekim paketi');

    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('purchases-export').click()]);
    expect(download.suggestedFilename()).toMatch(/^taktic-paket-gecmisi-\d{4}-\d{2}-\d{2}\.csv$/);
    const csv = readFileSync((await download.path())!, 'utf8');
    expect(csv.trim().split('\r\n')).toHaveLength(2);
    expect(csv).toContain(`"'=Ekim paketi"`);
    expect(csv).toContain('"500,00"');

    const foreign = await page.request.get(
      provider.webUrl(`/providers/${outsider.id}/package-purchases/disa-aktar`),
    );
    expect(foreign.status()).toBe(404);
    await expect(page.getByText(/Fatura/)).toHaveCount(0);
  } finally {
    await provider.close();
  }
});

test('the catalogue narrows to services that can be taken remotely', async ({ browser }) => {
  const remote = await createCategory(2, { namePrefix: 'E2E Uzaktan', deliveryModel: 'REMOTE' });
  const onSite = await createCategory(2, { namePrefix: 'E2E Yerinde' });
  const visitor = await Actor.open(browser, 'kategori-filtresi', primaryRuntime);

  try {
    await visitor.gotoWeb('/categories');
    await visitor.page.getByTestId('delivery-filter').getByRole('link', { name: 'Uzaktan' }).click();
    await expect(visitor.page).toHaveURL(/sekil=uzaktan/);
    await expect(visitor.page.locator(`a[href="/categories/${remote.slug}"]`)).toBeVisible();
    await expect(visitor.page.locator(`a[href="/categories/${onSite.slug}"]`)).toHaveCount(0);
  } finally {
    await visitor.close();
  }
});
