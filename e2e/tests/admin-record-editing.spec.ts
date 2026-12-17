import { expect, test } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { waitForHydration } from '../src/confirm-dialog';
import {
  createCategory,
  createCustomer,
  createProvider,
  createSelectQuestion,
  createStaffAdmin,
  prisma,
  uniqueLocation,
  uniquePhone,
  uniqueSuffix,
} from '../src/fixtures';
import { approveRequest } from '../src/journeys';
import { seedCustomerRequest } from '../src/request-fixtures';
import { primaryRuntime } from '../src/runtime';

/**
 * Gap analysis package 11, as staff drive it: a question's options are lines
 * and a wrong one keeps the form (A-05), a provider's details are corrected
 * and the change is signed (A-07, A-02), and a request names who approved it.
 */

type Browser = Parameters<typeof Actor.open>[0];

async function openAs(browser: Browser, permissions: string[]) {
  const account = await createStaffAdmin(permissions);
  const actor = await Actor.open(browser, 'staff', primaryRuntime, { viewport: { width: 1280, height: 900 } });
  await actor.loginToAdmin(account.email, account.password);
  return { actor, page: actor.page, name: account.name };
}

test.describe('gap analysis package 11 — admin records', () => {
  test('question options are written line by line and a refused form keeps its input', async ({ browser }) => {
    const category = await createCategory(3);
    const question = await createSelectQuestion({
      categoryId: category.id,
      key: 'islem',
      label: 'Ne yapılacak?',
      options: [{ key: 'montaj', label: 'Montaj' }],
    });
    const { actor, page, name } = await openAs(browser, ['CATALOG_READ', 'QUESTIONS_READ', 'QUESTIONS_WRITE']);
    try {
      await actor.gotoAdmin(`/categories/${category.slug}?tab=sorular`);
      const row = page.locator('details.question-row').filter({ hasText: 'Ne yapılacak?' });
      await row.locator('summary').click();
      const form = row.getByTestId('question-edit-form');
      const options = form.locator('textarea[name="options"]');
      await expect(options).toHaveValue(/^Montaj/);

      const save = form.getByRole('button', { name: 'Soruyu kaydet' });
      await waitForHydration(save);
      await form.locator('input[name="label"]').fill('Hangi işlem yapılacak?');
      await options.fill('Montaj\nArıza onarımı\nmontaj');
      await save.click();
      await expect(form.getByTestId('field-refusal-options')).toContainText('1. ve 3. satırlar');
      await expect(options).toHaveValue('Montaj\nArıza onarımı\nmontaj');
      await expect(form.locator('input[name="label"]')).toHaveValue('Hangi işlem yapılacak?');

      await options.fill('Montaj\nArıza onarımı');
      await save.click();
      await expect
        .poll(async () => (await prisma().serviceRequestQuestion.findUniqueOrThrow({ where: { id: question.id } })).options)
        .toEqual([
          { key: 'montaj', label: 'Montaj' },
          { key: 'ariza-onarimi', label: 'Arıza onarımı' },
        ]);
      await assertNoErrorScreen(page);

      await actor.gotoAdmin(`/categories/${category.slug}?tab=gecmis`);
      const entry = page.getByTestId('audit-row').filter({ hasText: 'Soru: güncellendi' });
      await expect(entry).toContainText('Arıza onarımı');
      await expect(entry.getByTestId('audit-actor')).toContainText(name);
    } finally {
      await actor.close();
    }
  });

  test('a provider’s details are corrected by permitted staff only, and the change is signed', async ({ browser }) => {
    const category = await createCategory(3);
    const provider = await createProvider({ categoryId: category.id, location: uniqueLocation(), credits: 0 });
    // An application nobody has claimed and that came without an address.
    await prisma().providerProfile.update({ where: { id: provider.id }, data: { userId: null, claimedAt: null, email: null } });
    const reader = await openAs(browser, ['PROVIDERS_READ', 'PROVIDERS_READ_DETAIL']);
    const editor = await openAs(browser, ['PROVIDERS_READ', 'PROVIDERS_READ_DETAIL', 'PROVIDERS_WRITE']);
    try {
      await reader.actor.gotoAdmin(`/providers/${provider.id}`);
      await expect(reader.page.getByTestId('provider-header')).toBeVisible();
      await expect(reader.page.getByTestId('provider-edit-link')).toHaveCount(0);
      await reader.actor.gotoAdmin(`/providers/${provider.id}/edit`);
      await expect(reader.page).toHaveURL(/\/yetkisiz/);

      const { actor, page, name } = editor;
      await actor.gotoAdmin(`/providers/${provider.id}`);
      await page.getByTestId('provider-edit-link').click();
      await expect(page).toHaveURL(new RegExp(`/providers/${provider.id}/edit$`));
      const form = page.getByTestId('provider-edit-form');
      const save = form.getByRole('button', { name: 'Bilgileri kaydet' });
      await waitForHydration(save);

      const businessName = `E2E Düzeltilmiş ${uniqueSuffix()}`;
      await form.locator('input[name="businessName"]').fill(businessName);
      await form.locator('input[name="phone"]').fill('12');
      await save.click();
      await expect(page.getByTestId('provider-edit-form-error')).toContainText('Telefon numarası geçerli görünmüyor');
      await expect(form.locator('input[name="businessName"]')).toHaveValue(businessName);

      const email = `e2e-duzeltme-${uniqueSuffix()}@example.test`;
      await form.locator('input[name="phone"]').fill(uniquePhone());
      await form.locator('input[name="email"]').fill(email);
      await form.locator('select[name="city"]').selectOption('Ankara');
      await expect(form.locator('select[name="district"]')).toHaveValue('');
      await form.locator('select[name="district"]').selectOption('Çankaya');
      await save.click();
      await expect(page.getByTestId('provider-details-saved')).toBeVisible();
      await expect(page.getByTestId('provider-header')).toContainText(businessName);

      const stored = await prisma().providerProfile.findUniqueOrThrow({
        where: { id: provider.id },
        include: { serviceCategories: true, serviceAreas: true },
      });
      expect(stored).toMatchObject({ businessName, email, city: 'Ankara', district: 'Çankaya', status: 'APPROVED' });
      // What the form does not show, it does not touch.
      expect(stored.serviceCategories).toHaveLength(1);
      expect(stored.serviceAreas).toHaveLength(1);

      await actor.gotoAdmin(`/providers/${provider.id}?tab=gecmis`);
      const entry = page.getByTestId('audit-row').filter({ hasText: 'İşletme bilgileri düzeltildi' });
      await expect(entry).toContainText(businessName);
      await expect(entry.getByTestId('audit-actor')).toContainText(name);
      await assertNoErrorScreen(page);
    } finally {
      await reader.actor.close();
      await editor.actor.close();
    }
  });

  test('a request’s history names who approved it', async ({ browser }) => {
    const location = uniqueLocation();
    const category = await createCategory(3);
    const customer = await createCustomer('E2E Geçmiş Müşterisi');
    const request = await seedCustomerRequest({ customerId: customer.id, categoryId: category.id, location, content: 'full' });
    await prisma().serviceRequest.update({ where: { id: request.id }, data: { status: 'IN_REVIEW', approvedAt: null } });
    const { actor, page, name } = await openAs(browser, ['REQUESTS_READ', 'REQUESTS_STATUS']);
    try {
      await approveRequest(actor, request.id);
      await actor.gotoAdmin(`/requests/${request.id}?tab=gecmis`);
      const entry = page.getByTestId('request-status-history').getByTestId('audit-row');
      await expect(entry).toHaveCount(1);
      await expect(entry).toContainText('Onaylandı');
      await expect(entry.getByTestId('audit-actor')).toContainText(name);
      await assertNoErrorScreen(page);
    } finally {
      await actor.close();
    }
  });
});
