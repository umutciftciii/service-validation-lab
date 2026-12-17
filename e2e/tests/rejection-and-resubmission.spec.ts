import { expect, test } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { confirmThrough, waitForHydration } from '../src/confirm-dialog';
import {
  createAdmin,
  createCategory,
  createCustomer,
  createProvider,
  prisma,
  uniqueLocation,
  uniquePhone,
  uniqueSuffix,
} from '../src/fixtures';
import { seedCustomerRequest } from '../src/request-fixtures';
import { primaryRuntime } from '../src/runtime';

/**
 * A refused form, a refused application and a refused request, each on the
 * screen of the person it happened to (H-03, H-04, M-02, D3).
 */

const NOTE = 'GIZLI-NOT e2e operatör notu';

test('a refused application form keeps everything and names the field', async ({ browser }) => {
  const category = await createCategory(3);
  const location = uniqueLocation();
  const businessName = `E2E Korunan Form ${uniqueSuffix()}`;
  const applicant = await Actor.open(browser, 'applicant', primaryRuntime);

  try {
    await applicant.gotoWeb('/providers/register');
    const form = applicant.page.locator('form.provider-apply-form');
    const submit = form.getByRole('button', { name: 'Başvuruyu Gönder' });
    await waitForHydration(submit);
    await form.locator('input[name="businessName"]').fill(businessName);
    await form.locator('input[name="contactName"]').fill('E2E Yetkili');
    await form.locator('select[name="businessRegistrationType"]').selectOption('NONE_DECLARED');
    await form.locator('textarea[name="description"]').fill('Klima ve kombi bakımı yapıyoruz.');
    // The browser accepts any text here; the API does not.
    await form.locator('input[name="phone"]').fill('12');
    await form.locator('select[name="city"]').selectOption(location.city);
    await form.locator('select[name="district"]').selectOption(location.district);
    await form.locator('textarea[name="addressNote"]').fill('Arka sokak');
    await form.locator(`input[name="categoryIds"][value="${category.id}"]`).check();
    await form.getByTestId('service-area-city').selectOption(location.city);
    await form.getByTestId('service-area-add').click();
    await submit.click();

    const phone = form.locator('input[name="phone"]');
    await expect(form.locator('[data-field-error="phone"]')).toContainText('Telefon numarası geçerli görünmüyor');
    await expect(form.locator('[data-field-error]')).toHaveCount(1);
    await expect(form.getByTestId('application-form-error')).toContainText('Girdikleriniz duruyor');
    await expect(phone).toHaveAttribute('aria-invalid', 'true');
    await expect(phone).toBeFocused();

    // Every kind of control: text, textarea, select, dependent select,
    // checkbox and the added area — and the refused value itself.
    const expectKept = async () => {
      await expect(form.locator('input[name="businessName"]')).toHaveValue(businessName);
      await expect(form.locator('input[name="contactName"]')).toHaveValue('E2E Yetkili');
      await expect(form.locator('select[name="businessRegistrationType"]')).toHaveValue('NONE_DECLARED');
      await expect(form.locator('textarea[name="description"]')).toHaveValue('Klima ve kombi bakımı yapıyoruz.');
      await expect(form.locator('select[name="city"]')).toHaveValue(location.city);
      await expect(form.locator('select[name="district"]')).toHaveValue(location.district);
      await expect(form.locator('textarea[name="addressNote"]')).toHaveValue('Arka sokak');
      await expect(form.locator(`input[name="categoryIds"][value="${category.id}"]`)).toBeChecked();
      await expect(form.getByTestId('service-area-list').locator('.service-areas-chip')).toHaveCount(1);
    };
    await expectKept();
    await expect(phone).toHaveValue('12');

    // Another field, after the first is fixed: the old sentence is gone.
    await phone.fill(uniquePhone());
    await form.locator(`input[name="categoryIds"][value="${category.id}"]`).uncheck();
    await submit.click();
    await expect(form.locator('[data-field-error="categoryIds"]')).toBeVisible();
    await expect(form.locator('[data-field-error="phone"]')).toHaveCount(0);
    await expect(phone).not.toHaveAttribute('aria-invalid', 'true');
    expect(await prisma().providerProfile.count({ where: { businessName } })).toBe(0);

    await form.locator(`input[name="categoryIds"][value="${category.id}"]`).check();
    await expectKept();
    await submit.click();
    await expect(applicant.page).toHaveURL(/\/providers\/success$/);
    expect(await prisma().providerProfile.count({ where: { businessName } })).toBe(1);
  } finally {
    await applicant.close();
  }
});

test('a refused application: the reason on the panel, corrected, sent back, and in the queue again', async ({ browser }) => {
  const category = await createCategory(3);
  const provider = await createProvider({ categoryId: category.id, location: uniqueLocation(), credits: 0 });
  await prisma().providerProfile.update({ where: { id: provider.id }, data: { status: 'PENDING_REVIEW', approvedAt: null } });
  const adminAccount = await createAdmin();
  const admin = await Actor.open(browser, 'admin', primaryRuntime);
  const applicant = await Actor.open(browser, 'applicant', primaryRuntime);

  try {
    await admin.loginToAdmin(adminAccount.email, adminAccount.password);
    await admin.gotoAdmin(`/providers/${provider.id}`);
    const select = admin.page.locator('#provider-status-select');
    await waitForHydration(select);
    await select.selectOption('REJECTED');
    await admin.page.locator('#provider-rejection-reason').selectOption('CONTACT_UNREACHABLE');
    // The operator sees the words the applicant will read.
    await expect(admin.page.locator('#provider-rejection-reason-hint')).toContainText('Verilen iletişim bilgileriyle ulaşılamadı');
    await admin.page.locator('#provider-moderation-note').fill(NOTE);
    await confirmThrough(admin.page.getByTestId('provider-status-save'), 'Evet, reddet');
    await expect(admin.page.getByTestId('provider-status')).toHaveText('Reddedildi');

    await applicant.loginToWeb(provider.email, provider.password);
    await applicant.gotoWeb('/providers/me');
    const notice = applicant.page.getByTestId('provider-status-notice');
    await expect(notice).toContainText('Verilen iletişim bilgileriyle ulaşılamadı');
    await expect(notice).toContainText('Telefon numaranızı ve e-posta adresinizi kontrol edin.');
    expect(await applicant.page.content()).not.toContain(NOTE);

    await notice.getByRole('link', { name: 'Başvurunuzu düzeltip yeniden gönderebilirsiniz' }).click();
    await expect(applicant.page).toHaveURL(new RegExp(`/providers/${provider.id}/edit$`));
    const submit = applicant.page.getByRole('button', { name: 'Kaydet ve yeniden gönder' });
    await waitForHydration(submit);
    const phone = applicant.page.locator('input[name="phone"]');

    // A refused correction neither loses the form nor sends the application.
    await phone.fill('12');
    await submit.click();
    await expect(applicant.page.locator('[data-field-error="phone"]')).toBeVisible();
    expect((await prisma().providerProfile.findUniqueOrThrow({ where: { id: provider.id } })).status).toBe('REJECTED');

    await phone.fill(uniquePhone());
    await submit.click();
    await expect(applicant.page).toHaveURL(/\/providers\/me\?application=resubmitted$/);
    await expect(applicant.page.getByTestId('application-resubmitted')).toBeVisible();
    await assertNoErrorScreen(applicant.page);

    const row = await prisma().providerProfile.findUniqueOrThrow({ where: { id: provider.id } });
    expect(row).toMatchObject({ status: 'PENDING_REVIEW', rejectionCode: null });

    await admin.gotoAdmin('/providers?status=PENDING_REVIEW');
    await expect(admin.page.locator(`a[href*="/providers/${provider.id}"]`).first()).toBeVisible();
    // The refusal is still in the history, beside the applicant's own move.
    const history = await prisma().providerStatusChange.findMany({ where: { providerId: provider.id }, orderBy: { createdAt: 'asc' } });
    expect(history.map((change) => [change.toStatus, change.rejectionCode, change.actorId])).toEqual([
      ['REJECTED', 'CONTACT_UNREACHABLE', adminAccount.id],
      ['PENDING_REVIEW', null, provider.userId],
    ]);
  } finally {
    await applicant.close();
    await admin.close();
  }
});

test('a refused request: the customer reads the standard reason and the next step, never the note', async ({ browser }) => {
  const category = await createCategory(3);
  const customerAccount = await createCustomer();
  const request = await seedCustomerRequest({
    customerId: customerAccount.id,
    categoryId: category.id,
    location: uniqueLocation(),
    content: 'full',
  });
  const adminAccount = await createAdmin();
  const admin = await Actor.open(browser, 'admin', primaryRuntime);
  const customer = await Actor.open(browser, 'customer', primaryRuntime);

  try {
    await admin.loginToAdmin(adminAccount.email, adminAccount.password);
    await admin.gotoAdmin(`/requests/${request.id}`);
    await waitForHydration(admin.page.getByTestId('status-reject'));
    await admin.page.locator('details.status-reject-block > summary').click();
    await admin.page.locator('#request-rejection-reason').selectOption('WRONG_CATEGORY');
    await admin.page.locator('details.status-reject-block textarea[name="moderationNote"]').fill(NOTE);
    await confirmThrough(admin.page.getByTestId('status-reject'), 'Evet, reddet');
    await expect(admin.page.getByTestId('request-status')).toHaveText('Reddedildi');

    await customer.loginToWeb(customerAccount.email, customerAccount.password);
    await customer.gotoWeb(`/requests/${request.id}/offers`);
    const body = customer.page.getByTestId('request-summary-body');
    await expect(body).toContainText('Gerekçe: Talep seçilen hizmet kategorisine uygun değil.');
    await expect(body).toContainText('Doğru hizmeti seçerek yeni bir talep oluşturabilirsiniz.');
    await expect(customer.page.getByTestId('request-rejected-actions').getByRole('link', { name: 'Yeni talep oluştur' })).toBeVisible();
    expect(await customer.page.content()).not.toContain(NOTE);
  } finally {
    await customer.close();
    await admin.close();
  }
});
