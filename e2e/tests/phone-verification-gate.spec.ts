import { expect, test } from '@playwright/test';
import { Actor, assertNoErrorScreen, expectNotFoundScreen } from '../src/actors';
import type { Page } from '@playwright/test';
import {
  createAdmin,
  createCategory,
  createCustomer,
  createProvider,
  isAutoPublishEnabled,
  prisma,
  requestFormValues,
  setAutoPublish,
  uniqueLocation,
} from '../src/fixtures';
import {
  approveRequest,
  chooseNeighborhood,
  createRequest,
  expectApprovalBlockedByPhoneGate,
  expectPublishedSuccess,
  matchingRequestIds,
  openRequestFormContactStep,
  submitOffer,
} from '../src/journeys';
import {
  retireShowcasePlacements,
  seedApprovedShowcaseCard,
  seedLiveShowcasePlacement,
} from '../src/showcase-fixtures';
import { uniquePhone, uniqueSuffix, type SeededCategory } from '../src/fixtures';
import { waitForLatestSmsCode } from '../src/outbox';
import { artifactsDir, phoneGateRuntime, primaryRuntime } from '../src/runtime';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Where the verify-state screenshots land, one per width the brief names. */
const SHOTS = resolve(artifactsDir, 'req-ux-010');

/**
 * Scenario 2 — REQUIRE_PHONE_VERIFICATION, both ways.
 *
 * The flag is read per call from the API's environment, so the two sides cannot
 * coexist in one process. The suite therefore runs a second full stack with the
 * gate on (see src/runtime.ts) and drives the same journey through it, then
 * repeats the decisive step against the shipped default to show the difference
 * is the flag and not the fixture.
 *
 * The one-time code is read from the API's test SMS transport. It is never
 * returned over HTTP and only a bcrypt hash reaches the database, so there is no
 * other honest way for a browser test to complete the verification screen.
 */

const CATEGORY_COST = 3;
const STARTING_CREDITS = 8;

/**
 * A request on the account's own contact — the default path of a signed-in
 * customer, with the alternate-contact box left unticked — through the three
 * steps and out to the success page. Returns the new request id.
 */
async function submitAccountRequest(
  customer: Actor,
  category: SeededCategory,
  location: { city: string; district: string },
): Promise<string> {
  await openRequestFormContactStep(customer, category);
  await expect(customer.page.getByTestId('account-contact-phone')).toBeVisible();
  const disclosure = customer.page.getByTestId('contact-disclosure-accept');
  if ((await disclosure.count()) > 0) {
    await disclosure.check();
  }
  const form = customer.page.locator('form.form-card');
  const nextStep = customer.page.getByRole('button', { name: 'Devam et' });
  await nextStep.click();
  await expect(customer.page.locator('#request-step-detail')).toBeVisible();
  await form.locator('textarea[name="description"]').fill('Salon klimasının montajı gerekiyor.');
  await nextStep.click();
  await expect(customer.page.locator('#request-step-place')).toBeVisible();
  await form.locator('select[name="city"]').selectOption(location.city);
  await form.locator('select[name="district"]').selectOption(location.district);
  await chooseNeighborhood(form);
  await customer.page.getByRole('button', { name: 'Talebi Gönder' }).click();
  await expect(customer.page).toHaveURL(/\/requests\/success\?id=/);
  await assertNoErrorScreen(customer.page);
  return new URL(customer.page.url()).searchParams.get('id') as string;
}

/** Nothing may make the document wider than the window it is in. */
async function expectNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, `${label}: the page is ${overflow}px wider than the viewport`).toBeLessThanOrEqual(0);
}

/** The element is inside the viewport on both sides — not merely clipped by an ancestor. */
async function expectWithinViewport(page: Page, selector: string, label: string) {
  const box = await page.locator(selector).first().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width) };
  });
  const limit = page.viewportSize()?.width ?? 0;
  expect(box.width, `${label}: "${selector}" has no width`).toBeGreaterThan(0);
  expect(box.left, `${label}: "${selector}" starts off the left edge`).toBeGreaterThanOrEqual(-1);
  expect(box.right, `${label}: "${selector}" ends ${box.right - limit}px past the right edge`).toBeLessThanOrEqual(
    limit + 1,
  );
}

/** No button inside the container has its label cut off by its own box. */
async function expectNoClippedButtons(page: Page, selector: string, label: string) {
  const clipped = await page.locator(selector).first().evaluate((element) =>
    Array.from(element.querySelectorAll('button'))
      .filter((button) => button.scrollWidth > button.clientWidth + 1)
      .map((button) => button.textContent?.trim() ?? ''),
  );
  expect(clipped, `${label}: clipped button labels`).toEqual([]);
}

test.describe('phone verification gate', () => {
  test.afterEach(async () => {
    await setAutoPublish(false);
  });

  test('gate on: an unverified request is invisible until the customer verifies', async ({
    browser,
  }) => {
    const location = uniqueLocation();
    const category = await createCategory(CATEGORY_COST);
    const customerAccount = await createCustomer();
    const adminAccount = await createAdmin();
    const providerAccount = await createProvider({
      categoryId: category.id,
      location,
      credits: STARTING_CREDITS,
    });

    const customer = await Actor.open(browser, 'customer', phoneGateRuntime);
    const admin = await Actor.open(browser, 'admin', phoneGateRuntime);
    const provider = await Actor.open(browser, 'provider', phoneGateRuntime);

    try {
      await customer.loginToWeb(customerAccount.email, customerAccount.password);
      const values = requestFormValues(location, customerAccount.name);
      const requestId = await createRequest(customer, category, values);

      // A fresh request carries no verification.
      expect(
        (await prisma().serviceRequest.findUniqueOrThrow({ where: { id: requestId } }))
          .phoneVerifiedAt,
      ).toBeNull();

      // ---- the gate refuses approval ------------------------------------
      await admin.loginToAdmin(adminAccount.email, adminAccount.password);
      await expectApprovalBlockedByPhoneGate(admin, requestId);

      // ---- and the provider cannot reach it at all ----------------------
      await provider.loginToWeb(providerAccount.email, providerAccount.password);
      expect(await matchingRequestIds(provider, providerAccount.id)).toEqual([]);

      // Not even with the URL in hand: the API answers with the same 404 it
      // gives for a request that does not exist, so nothing is disclosed.
      await provider.gotoWeb(`/providers/${providerAccount.id}/requests/${requestId}`);
      await expectNotFoundScreen(provider.page);
      // With no request screen there is no offer form, and no offer exists.
      await expect(provider.page.getByRole('button', { name: 'Teklifi Gönder' })).toHaveCount(0);
      expect(await prisma().offer.count({ where: { requestId } })).toBe(0);

      // ---- the customer verifies ----------------------------------------
      await customer.gotoWeb(`/requests/${requestId}/offers`);
      await customer.page.getByRole('button', { name: 'Doğrulama kodu gönder' }).click();
      await expect(customer.page).toHaveURL(/verification=ok/);

      const code = await waitForLatestSmsCode(values.customerPhone);
      await customer.page.locator('input[name="code"]').fill(code);
      // Exact: "Doğrulama kodu gönder" also contains "Doğrula".
      await customer.page.getByRole('button', { name: 'Doğrula', exact: true }).click();
      // Both the send-code and the verify actions redirect to the same
      // `?verification=ok` shape, so the URL from the send-code step above
      // already satisfies this assertion before the verify round-trip lands —
      // asserting on it here would pass instantly instead of waiting for the
      // server action to finish. Poll the write the verify call performs
      // instead: once it is set, the round trip genuinely completed.
      await expect
        .poll(
          async () =>
            (await prisma().serviceRequest.findUniqueOrThrow({ where: { id: requestId } }))
              .phoneVerifiedAt,
          {
            message: 'phoneVerifiedAt should be set once the verify action completes',
            timeout: 15_000,
          },
        )
        .not.toBeNull();
      await assertNoErrorScreen(customer.page);

      // The verification card is gone once the number is proven.
      await customer.gotoWeb(`/requests/${requestId}/offers`);
      await expect(customer.page.getByText('Telefon Doğrulama')).toHaveCount(0);
      expect(
        (await prisma().serviceRequest.findUniqueOrThrow({ where: { id: requestId } }))
          .phoneVerifiedAt,
      ).not.toBeNull();

      // ---- now the same admin action succeeds ---------------------------
      await approveRequest(admin, requestId);

      // ---- and the provider can find it and offer on it -----------------
      expect(await matchingRequestIds(provider, providerAccount.id)).toEqual([requestId]);
      await submitOffer(provider, {
        providerId: providerAccount.id,
        requestId,
        expectedCreditCost: CATEGORY_COST,
        priceAmount: '2100,00',
        message: 'Doğrulanmış talep için teklifimiz.',
      });

      expect(await prisma().offer.count({ where: { requestId } })).toBe(1);
    } finally {
      await Promise.all([customer.close(), admin.close(), provider.close()]);
    }
  });

  test('gate on + instant publish: the receipt asks for the phone, and verifying publishes with no operator', async ({
    browser,
  }, testInfo) => {
    // The switch is one row shared by every runtime; every other spec depends
    // on it being OFF, and the `afterEach` below puts it back.
    expect(await isAutoPublishEnabled()).toBe(false);
    await setAutoPublish(true);

    const location = uniqueLocation();
    const category = await createCategory(CATEGORY_COST);
    const customerAccount = await createCustomer();
    const providerAccount = await createProvider({
      categoryId: category.id,
      location,
      credits: STARTING_CREDITS,
    });

    // Two browsers: the customer who must verify, and the provider who must
    // not see anything until they do. No admin actor at all — nobody
    // approves this request.
    //
    // The customer carries an address of their own: the one-time code they
    // ask for is counted per client address (ten an hour), and every browser
    // that sends no header is 127.0.0.1 to the API — a bucket the rest of the
    // run already spends close to the limit. Same arrangement as the
    // identity-gate and Turnstile specs (see the TRUST_PROXY note in the
    // Playwright config).
    const clientAddress = `10.66.${testInfo.retry}.1`;
    const customer = await Actor.open(browser, 'customer', phoneGateRuntime, {
      extraHTTPHeaders: { 'x-forwarded-for': clientAddress },
    });
    const provider = await Actor.open(browser, 'provider', phoneGateRuntime);

    try {
      await customer.loginToWeb(customerAccount.email, customerAccount.password);
      const values = requestFormValues(location, customerAccount.name);
      const requestId = await createRequest(customer, category, values);

      // ---- the receipt: verify, not "in review", not "published" ---------
      const receipt = customer.page.getByTestId('request-success');
      await expect(receipt).toHaveAttribute('data-variant', 'verify');
      await expect(customer.page.getByTestId('request-success-title')).toHaveText(
        'Telefonunuzu doğrulayın',
      );
      const receiptText = (await receipt.innerText()).toLowerCase();
      expect(receiptText, 'the verify receipt must not promise a review').not.toContain('ön incele');
      expect(receiptText, 'the verify receipt must not claim publication').not.toContain('yayınlandı');
      // G-10 / PR-A: what verifying leads to, with no promise of who receives it.
      expect(receiptText).toContain('doğrulama tamamlandığında talebiniz yayına alınır');
      expect(receiptText).not.toContain('iletilir');
      // The CTA carries the request id and an anchor — no code, no token.
      await expect(customer.page.getByTestId('request-success-verify-cta')).toHaveAttribute(
        'href',
        `/requests/${requestId}/offers#telefon-dogrulama`,
      );

      const stored = await prisma().serviceRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect(stored.status).toBe('SUBMITTED');
      expect(stored.phoneVerifiedAt).toBeNull();
      expect(stored.approvedAt).toBeNull();

      await customer.page.screenshot({ path: resolve(SHOTS, 'success-verify-1280.png'), fullPage: true });

      // ---- the request page: the card is required, the rail says so ------
      await customer.page.getByTestId('request-success-verify-cta').click();
      await expect(customer.page).toHaveURL(new RegExp(`/requests/${requestId}/offers`));
      await expect(customer.page.getByTestId('request-status')).toHaveText('Gönderildi');
      const card = customer.page.getByTestId('phone-verification-card');
      await expect(card).toHaveAttribute('data-required', 'true');
      await expect(card.getByRole('heading', { name: 'Telefonunuzu doğrulayın' })).toBeVisible();
      await expect(customer.page.getByTestId('request-summary-body')).toContainText(
        'henüz hizmet verenlere iletilmedi',
      );
      const timeline = customer.page.getByTestId('request-timeline');
      await expect(timeline).toContainText('Telefon doğrulama');
      await expect(timeline).not.toContainText('Ön inceleme');
      // The empty offers box must not claim the request reached anybody.
      await expect(customer.page.getByTestId('offers-empty')).not.toContainText('ulaştı');
      await expect(customer.page.getByTestId('offers-empty')).toContainText('doğrula');

      // ---- the card and the rail fit every width the brief names ----------
      await mkdir(SHOTS, { recursive: true });
      for (const width of [320, 768, 1440]) {
        await customer.page.setViewportSize({ width, height: 780 });
        await customer.gotoWeb(`/requests/${requestId}/offers`);
        await customer.page.screenshot({ path: resolve(SHOTS, `request-verify-${width}.png`), fullPage: true });
        await expectNoHorizontalOverflow(customer.page, `${width}px`);
        await expectWithinViewport(customer.page, '[data-testid="phone-verification-card"]', `${width}px`);
        await expectWithinViewport(customer.page, '[data-testid="request-timeline"]', `${width}px`);
        await expectNoClippedButtons(customer.page, '[data-testid="phone-verification-card"]', `${width}px`);
      }
      await customer.page.setViewportSize({ width: 1280, height: 780 });

      // ---- the provider cannot find it -----------------------------------
      await provider.loginToWeb(providerAccount.email, providerAccount.password);
      expect(await matchingRequestIds(provider, providerAccount.id)).toEqual([]);

      // ---- the customer verifies through the existing card ---------------
      await customer.gotoWeb(`/requests/${requestId}/offers`);
      await customer.page.getByRole('button', { name: 'Doğrulama kodu gönder' }).click();
      await expect(customer.page).toHaveURL(/verification=ok/);

      // The send reached the API as this customer, not as the web server:
      // the per-address budget is theirs alone, which is what keeps one
      // customer's codes from spending everybody's.
      const issued = await prisma().phoneVerification.findFirstOrThrow({
        where: { requestId },
        orderBy: { createdAt: 'desc' },
        select: { ipAddress: true },
      });
      expect(issued.ipAddress).toBe(clientAddress);

      const code = await waitForLatestSmsCode(values.customerPhone);
      await customer.page.locator('input[name="code"]').fill(code);
      await customer.page.getByRole('button', { name: 'Doğrula', exact: true }).click();
      // Both actions redirect to the same `?verification=ok`; wait on the
      // write the verify performs, not on the URL.
      await expect
        .poll(
          async () =>
            (await prisma().serviceRequest.findUniqueOrThrow({ where: { id: requestId } })).status,
          { message: 'verifying should publish the request', timeout: 15_000 },
        )
        .toBe('APPROVED');
      await assertNoErrorScreen(customer.page);

      const published = await prisma().serviceRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect(published.phoneVerifiedAt).not.toBeNull();
      // Published by the verification itself: the same instant, and no
      // operator's hand on it.
      expect(published.approvedAt).toEqual(published.phoneVerifiedAt);
      expect(published.moderatedAt).toBeNull();

      // ---- now the page says so, and the card is gone --------------------
      await customer.gotoWeb(`/requests/${requestId}/offers`);
      await expect(customer.page.getByTestId('request-status')).toHaveText('Onaylandı');
      await expect(customer.page.getByTestId('phone-verification-card')).toHaveCount(0);
      // G-10 / PR-A: live, worded by its real reach. A matching business
      // exists, so it is either "can see it" or "a notification was sent"
      // depending on how far the background sweep got — never a delivery claim.
      await expect(customer.page.getByTestId('request-summary-body')).toContainText('Talebiniz yayında');
      await expect(customer.page.getByTestId('request-summary-body')).not.toContainText('iletildi');
      await expect(customer.page.getByTestId('request-summary-body')).not.toContainText('bulunmuyor');
      await expect(customer.page.getByTestId('request-timeline')).not.toContainText('Telefon doğrulama');
      await expect(customer.page.getByTestId('offers-empty')).not.toContainText('ulaştı');

      // ---- and the provider finds it, without anyone approving it --------
      expect(await matchingRequestIds(provider, providerAccount.id)).toEqual([requestId]);

      // ---- one publication, one fan-out ----------------------------------
      // The verification booked exactly one message per recipient; the
      // delivery sweep runs in the background, so poll until it has run.
      await expect
        .poll(
          () =>
            prisma().notificationLog.count({
              where: { requestId, template: { in: ['request-available', 'request-published'] }, status: 'SENT' },
            }),
          { message: 'the fan-out should be delivered once', timeout: 15_000 },
        )
        .toBe(2);
      expect(
        await prisma().notificationLog.count({
          where: { requestId, template: { in: ['request-available', 'request-published'] } },
        }),
      ).toBe(2);
    } finally {
      await Promise.all([customer.close(), provider.close()]);
    }
  });

  test('account proof: the first request asks for a code once, the second never, and a changed number asks again', async ({
    browser,
  }, testInfo) => {
    expect(await isAutoPublishEnabled()).toBe(false);
    await setAutoPublish(true);

    const location = uniqueLocation();
    const category = await createCategory(CATEGORY_COST);
    const customerAccount = await createCustomer();
    const providerAccount = await createProvider({
      categoryId: category.id,
      location,
      credits: STARTING_CREDITS,
    });
    // A vitrin card of that provider, for the customer to write to once the
    // account holds the proof — with no code asked for on that form either.
    const { card, version } = await seedApprovedShowcaseCard({
      providerId: providerAccount.id,
      categoryId: category.id,
      city: location.city,
      district: location.district,
      title: `E2E Kanıt ${uniqueSuffix()}`,
    });
    const { placement } = await seedLiveShowcasePlacement({
      providerId: providerAccount.id,
      cardId: card.id,
      versionId: version.id,
      categoryId: category.id,
      city: location.city,
      district: location.district,
    });

    const clientAddress = `10.67.${testInfo.retry}.1`;
    const customer = await Actor.open(browser, 'customer', phoneGateRuntime, {
      extraHTTPHeaders: { 'x-forwarded-for': clientAddress },
    });

    try {
      await customer.loginToWeb(customerAccount.email, customerAccount.password);

      // ---- first request: the account has proven nothing yet -------------
      const first = await submitAccountRequest(customer, category, location);
      await expect(customer.page.getByTestId('request-success')).toHaveAttribute('data-variant', 'verify');
      expect(
        (await prisma().user.findUniqueOrThrow({ where: { id: customerAccount.id } })).phoneVerifiedAt,
      ).toBeNull();

      // The list says so, in a badge and a way to the card, at every width.
      for (const width of [320, 768, 1440]) {
        await customer.page.setViewportSize({ width, height: 780 });
        await customer.gotoWeb('/requests/my');
        await mkdir(SHOTS, { recursive: true });
        await customer.page.screenshot({ path: resolve(SHOTS, `list-pending-${width}.png`), fullPage: true });
        const rowOf = customer.page.locator(`[data-testid="request-card"][data-request-id="${first}"]`);
        await expect(rowOf.getByTestId('request-phone-pending')).toHaveText('Telefon doğrulaması bekliyor');
        await expect(rowOf.getByTestId('request-phone-pending-cta')).toHaveAttribute(
          'href',
          `/requests/${first}/offers#telefon-dogrulama`,
        );
        await expectNoHorizontalOverflow(customer.page, `list ${width}px`);
        await expectWithinViewport(customer.page, `[data-request-id="${first}"] [data-testid="request-phone-pending"]`, `list ${width}px`);
        await expectWithinViewport(customer.page, `[data-request-id="${first}"] [data-testid="request-phone-pending-cta"]`, `list ${width}px`);
      }
      await customer.page.setViewportSize({ width: 1280, height: 780 });

      // ---- the customer verifies once, on the request's own card ---------
      await customer.gotoWeb('/requests/my');
      await customer.page
        .locator(`[data-testid="request-card"][data-request-id="${first}"]`)
        .getByTestId('request-phone-pending-cta')
        .click();
      await expect(customer.page.getByTestId('phone-verification-card')).toHaveAttribute('data-required', 'true');
      await customer.page.getByRole('button', { name: 'Doğrulama kodu gönder' }).click();
      await expect(customer.page).toHaveURL(/verification=ok/);
      const code = await waitForLatestSmsCode(customerAccount.phone);
      await customer.page.locator('input[name="code"]').fill(code);
      await customer.page.getByRole('button', { name: 'Doğrula', exact: true }).click();
      await expect
        .poll(
          async () =>
            (await prisma().serviceRequest.findUniqueOrThrow({ where: { id: first } })).status,
          { message: 'verifying should publish the first request', timeout: 15_000 },
        )
        .toBe('APPROVED');
      // The account earned the proof with it.
      expect(
        (await prisma().user.findUniqueOrThrow({ where: { id: customerAccount.id } })).phoneVerifiedAt,
      ).not.toBeNull();

      // ---- second request: born live, no card, no review on the rail -----
      const second = await submitAccountRequest(customer, category, location);
      await expectPublishedSuccess(customer);
      await customer.gotoWeb(`/requests/${second}/offers`);
      await expect(customer.page.getByTestId('request-status')).toHaveText('Onaylandı');
      await expect(customer.page.getByTestId('phone-verification-card')).toHaveCount(0);
      const rail = customer.page.getByTestId('request-timeline');
      await expect(rail).toContainText('Yayına alındı');
      await expect(rail).not.toContainText('Ön inceleme');
      await expect(rail).not.toContainText('Telefon doğrulama');
      const secondRow = await prisma().serviceRequest.findUniqueOrThrow({ where: { id: second } });
      expect(secondRow.phoneVerifiedAt).toEqual(secondRow.submittedAt);
      expect(secondRow.moderatedAt).toBeNull();
      expect(await prisma().phoneVerification.count({ where: { requestId: second } })).toBe(0);
      await customer.gotoWeb('/requests/my');
      await expect(
        customer.page.locator(`[data-request-id="${second}"] [data-testid="request-phone-pending"]`),
      ).toHaveCount(0);

      // ---- the vitrin form asks for no code on the proven number ---------
      await customer.gotoWeb(`/vitrin/${card.id}?step=form`);
      await expect(customer.page.getByTestId('showcase-lead-form')).toBeVisible();
      await expect(customer.page.getByTestId('showcase-lead-phone-account-proven')).toBeVisible();
      await expect(customer.page.getByTestId('showcase-lead-phone-send')).toHaveCount(0);
      await customer.page.getByLabel('Açıklama *').fill('Salon kliması bakım istiyorum, iki gündür soğutmuyor.');
      await customer.page.getByTestId('request-city').selectOption(location.city);
      await customer.page.getByTestId('request-district').selectOption(location.district);
      await chooseNeighborhood(customer.page);
      await customer.page.getByTestId('showcase-lead-urgency').selectOption('THIS_WEEK');
      await customer.page.getByTestId('showcase-urgency-urgent').check();
      const leadDisclosure = customer.page.getByTestId('contact-disclosure-accept');
      if ((await leadDisclosure.count()) > 0) {
        await leadDisclosure.check();
      }
      await customer.page.getByTestId('showcase-lead-submit').click();
      await assertNoErrorScreen(customer.page);
      await expect(customer.page.getByTestId('showcase-lead-sent')).toBeVisible();
      const lead = await prisma().showcaseLead.findFirstOrThrow({ where: { cardId: card.id }, include: { request: true } });
      expect(lead.request.customerId).toBe(customerAccount.id);
      expect(lead.request.phoneVerifiedAt).not.toBeNull();
      expect(await prisma().phoneVerification.count({ where: { requestId: lead.requestId } })).toBe(0);

      // ---- a new number: the proof went with the old one -----------------
      await customer.gotoWeb('/account/profile');
      await customer.page.locator('input[name="phone"]').fill(uniquePhone());
      await customer.page.getByRole('button', { name: 'Bilgileri kaydet' }).click();
      await expect(customer.page.getByTestId('account-profile-saved')).toBeVisible();
      expect(
        (await prisma().user.findUniqueOrThrow({ where: { id: customerAccount.id } })).phoneVerifiedAt,
      ).toBeNull();

      const third = await submitAccountRequest(customer, category, location);
      await expect(customer.page.getByTestId('request-success')).toHaveAttribute('data-variant', 'verify');
      await customer.gotoWeb(`/requests/${third}/offers`);
      await expect(customer.page.getByTestId('phone-verification-card')).toHaveAttribute('data-required', 'true');
      expect(
        (await prisma().serviceRequest.findUniqueOrThrow({ where: { id: third } })).status,
      ).toBe('SUBMITTED');
    } finally {
      await retireShowcasePlacements([placement.id]);
      await customer.close();
    }
  });

  test('gate off: the same unverified request stays visible and offerable', async ({
    browser,
  }) => {
    const location = uniqueLocation();
    const category = await createCategory(CATEGORY_COST);
    const customerAccount = await createCustomer();
    const adminAccount = await createAdmin();
    const providerAccount = await createProvider({
      categoryId: category.id,
      location,
      credits: STARTING_CREDITS,
    });

    // Same fixtures, same steps — only the runtime differs.
    const customer = await Actor.open(browser, 'customer', primaryRuntime);
    const admin = await Actor.open(browser, 'admin', primaryRuntime);
    const provider = await Actor.open(browser, 'provider', primaryRuntime);

    try {
      await customer.loginToWeb(customerAccount.email, customerAccount.password);
      const values = requestFormValues(location, customerAccount.name);
      const requestId = await createRequest(customer, category, values);

      await admin.loginToAdmin(adminAccount.email, adminAccount.password);
      // No refusal here: with the gate off, approval never consults the phone.
      await approveRequest(admin, requestId);

      const stored = await prisma().serviceRequest.findUniqueOrThrow({
        where: { id: requestId },
      });
      expect(stored.phoneVerifiedAt).toBeNull();
      expect(stored.status).toBe('APPROVED');

      await provider.loginToWeb(providerAccount.email, providerAccount.password);
      expect(await matchingRequestIds(provider, providerAccount.id)).toEqual([requestId]);

      await submitOffer(provider, {
        providerId: providerAccount.id,
        requestId,
        expectedCreditCost: CATEGORY_COST,
        priceAmount: '1250,00',
        message: 'Doğrulama zorunlu değilken de teklif verebiliriz.',
      });

      expect(await prisma().offer.count({ where: { requestId } })).toBe(1);

      // The customer is still invited to verify — offered, never demanded.
      await customer.gotoWeb(`/requests/${requestId}/offers`);
      await expect(customer.page.getByText('Telefon Doğrulama')).toBeVisible();
      await assertNoErrorScreen(customer.page);
    } finally {
      await Promise.all([customer.close(), admin.close(), provider.close()]);
    }
  });
});
