import { expect, test, type Page } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { createCategory, createCustomer, createProvider, prisma, uniqueLocation, uniqueSuffix } from '../src/fixtures';
import { chooseNeighborhood } from '../src/journeys';
import { expectHydrated, expectNotHydrated, holdNextScripts } from '../src/hydration';
import { primaryRuntime } from '../src/runtime';
import { retireShowcasePlacements, seedApprovedShowcaseCard, seedLiveShowcasePlacement } from '../src/showcase-fixtures';

/**
 * FORM-NATIVE-SUBMIT-001 — the vitrin lead form before its JavaScript arrives.
 *
 * The form is submitted by a React handler. Until that handler exists the
 * browser owns the form, and a form without `method` is a GET to the page's own
 * address: everything typed would land in the query string — browser history,
 * access logs, the Referer of the next request. A signed-in customer whose
 * number is already proven is the one visitor the server renders an enabled
 * submit button for, so that is the scenario held here.
 *
 * The fix (FORM-NATIVE-SUBMIT-001): the submit button is disabled until React
 * owns the form — which also stops Enter — and the form says `method="post"`,
 * so a native submission that still happens carries nothing in its URL.
 *
 * Every value is synthetic and carries one marker, so a leak anywhere in a URL
 * is found by a substring search.
 */

const MARKER = 'FNS001SENTETIK';

type Delivery = 'ON_SITE' | 'REMOTE';

/** Every run this file put on the air, retired after each test so the home shelf stays other specs'. */
const placementsOnAir: string[] = [];

test.afterEach(async () => {
  await retireShowcasePlacements(placementsOnAir.splice(0));
});

async function verifiedCustomerAndCard(deliveryModel: Delivery) {
  const location = uniqueLocation();
  const category = await createCategory(3, { namePrefix: 'E2E Native Gönderim', deliveryModel });
  const owner = await createProvider({ categoryId: category.id, location, credits: 0 });
  const { card, version } = await seedApprovedShowcaseCard({
    providerId: owner.id,
    categoryId: category.id,
    city: location.city,
    district: location.district,
    title: `E2E Native Gönderim ${uniqueSuffix()}`,
  });
  const { placement } = await seedLiveShowcasePlacement({
    providerId: owner.id,
    cardId: card.id,
    versionId: version.id,
    categoryId: category.id,
    city: location.city,
    district: location.district,
  });
  placementsOnAir.push(placement.id);
  const customer = await createCustomer('E2E Native Gönderim');
  await prisma().user.update({ where: { id: customer.id }, data: { phoneVerifiedAt: new Date() } });
  return { card, customer, location };
}

/** Every top-level navigation the page asks for, with its method and full URL. */
function recordNavigations(page: Page): Array<{ method: string; url: string }> {
  const seen: Array<{ method: string; url: string }> = [];
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      seen.push({ method: request.method(), url: request.url() });
    }
  });
  return seen;
}

async function leadRequests(cardId: string) {
  return prisma().showcaseLead.count({ where: { cardId } });
}

/**
 * Fills every control the browser would still refuse, the way a determined
 * visitor or an autofill does, without any of the page's own code: text gets
 * the marker, a select its first real option, a radio or checkbox is ticked.
 * Answers which controls could not be satisfied without JavaScript.
 */
async function fillEverythingNatively(page: Page): Promise<string[]> {
  return page.evaluate((marker) => {
    const form = document.querySelector<HTMLFormElement>('form[data-testid="showcase-lead-form"]');
    if (!form) return ['<no form>'];
    for (let round = 0; round < 5; round += 1) {
      const invalid = Array.from(form.elements).filter(
        (element): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
          'checkValidity' in element && !(element as HTMLInputElement).checkValidity(),
      );
      if (invalid.length === 0) return [];
      for (const element of invalid) {
        if (element instanceof HTMLSelectElement) {
          const option = Array.from(element.options).find((candidate) => candidate.value);
          if (option) element.value = option.value;
        } else if (element instanceof HTMLInputElement && (element.type === 'radio' || element.type === 'checkbox')) {
          element.checked = true;
        } else if (element instanceof HTMLInputElement && element.type === 'number') {
          element.value = element.min || '1';
        } else if (element instanceof HTMLInputElement && element.type === 'date') {
          element.value = element.min || '2030-01-01';
        } else {
          element.value = `${marker} ${element.name}`;
        }
      }
    }
    return Array.from(form.elements)
      .filter((element) => 'checkValidity' in element && !(element as HTMLInputElement).checkValidity())
      .map((element) => `${(element as HTMLInputElement).name}:${(element as HTMLInputElement).validationMessage}`);
  }, MARKER);
}

/** Every URL the scenario saw: navigations and where the page ended up. */
function expectNothingInAnyUrl(navigations: Array<{ method: string; url: string }>, page: Page) {
  expect(navigations.filter((entry) => entry.url.includes(MARKER))).toEqual([]);
  expect(page.url()).not.toContain(MARKER);
}

async function openHeldForm(delivery: Delivery) {
  return { ...(await verifiedCustomerAndCard(delivery)), delivery };
}

for (const delivery of ['ON_SITE', 'REMOTE'] as const) {
  for (const how of ['enter', 'click'] as const) {
    test(`vitrin lead before hydration (${delivery}): ${how} sends nothing; after hydration the lead is sent`, async ({
      browser,
    }) => {
      const { card, customer, location } = await openHeldForm(delivery);
      const actor = await Actor.open(browser, 'web', primaryRuntime);
      try {
        await actor.loginToWeb(customer.email, customer.password);
        const navigations = recordNavigations(actor.page);
        const release = await holdNextScripts(actor.page);
        // The location prefill the card's own "Devam et" link carries.
        const query = new URLSearchParams({ step: 'form', city: location.city, district: location.district });
        await actor.page.goto(actor.webUrl(`/vitrin/${card.id}?${query}`), { waitUntil: 'commit' });

        const form = actor.page.getByTestId('showcase-lead-form');
        const description = actor.page.getByLabel('Açıklama *');
        const submit = actor.page.getByTestId('showcase-lead-submit');
        await description.waitFor();
        await expectNotHydrated(description);
        await expect(form).toHaveAttribute('method', 'post');
        // The one visitor the button would otherwise be live for: signed in, number proven.
        await expect(submit).toBeDisabled();

        await description.fill(`${MARKER} açıklama`);
        await actor.page.getByTestId('showcase-lead-address-note').fill(`${MARKER} adres notu`);
        const unfillable = await fillEverythingNatively(actor.page);
        // REMOTE has nothing left that the browser would refuse: only the
        // disabled button stands between the visitor and a native submission.
        if (delivery === 'REMOTE') expect(unfillable).toEqual([]);
        await expectNotHydrated(description);
        const before = navigations.length;

        if (how === 'enter') {
          await form.locator('input:is([type="text"], [type="number"], :not([type]))').first().press('Enter');
        } else {
          await submit.click({ force: true, timeout: 2_000 }).catch(() => undefined);
        }
        // Give a native submission the time to leave, if it were going to.
        await actor.page.waitForTimeout(1_000);
        expect(navigations.slice(before)).toEqual([]);
        await expectNotHydrated(description);

        // The scripts arrive: what was typed is still there, and the lead goes
        // out through the handler exactly as before.
        release();
        await expectHydrated(description);
        await expect(description).toHaveValue(`${MARKER} açıklama`);
        if (delivery === 'ON_SITE') await chooseNeighborhood(form);
        await expect(submit).toBeEnabled();
        await submit.click();
        await assertNoErrorScreen(actor.page);
        await expect(actor.page.getByTestId('showcase-lead-sent')).toBeVisible();
        expect(await leadRequests(card.id)).toBe(1);
        expectNothingInAnyUrl(navigations, actor.page);
      } finally {
        await actor.close();
      }
    });
  }
}

test('vitrin lead: a native submission forced before hydration is a POST with nothing in its URL', async ({
  browser,
}) => {
  const { card, customer, location } = await openHeldForm('REMOTE');
  const actor = await Actor.open(browser, 'web', primaryRuntime);
  try {
    await actor.loginToWeb(customer.email, customer.password);
    const navigations = recordNavigations(actor.page);
    await holdNextScripts(actor.page);
    const query = new URLSearchParams({ step: 'form', city: location.city, district: location.district });
    await actor.page.goto(actor.webUrl(`/vitrin/${card.id}?${query}`), { waitUntil: 'commit' });
    const description = actor.page.getByLabel('Açıklama *');
    await description.waitFor();
    await expectNotHydrated(description);
    await description.fill(`${MARKER} açıklama`);
    expect(await fillEverythingNatively(actor.page)).toEqual([]);
    const before = navigations.length;

    // The defence behind the disabled button: whatever submits the form
    // natively (here `requestSubmit`, which ignores a disabled submitter's
    // absence) still cannot write the answers into an address.
    const posted = actor.page.waitForRequest((request) => request.isNavigationRequest() && request.method() === 'POST');
    await actor.page.evaluate(() =>
      document.querySelector<HTMLFormElement>('form[data-testid="showcase-lead-form"]')!.requestSubmit(),
    );
    const request = await posted;
    expect(request.postData() ?? '').toContain(MARKER);
    expect(navigations.slice(before).map((entry) => entry.method)).toEqual(['POST']);
    await actor.page.waitForLoadState('domcontentloaded');
    expectNothingInAnyUrl(navigations, actor.page);
    expect(await leadRequests(card.id)).toBe(0);
  } finally {
    await actor.close();
  }
});

test('marketplace form: before hydration Enter sends nothing, and a forced native submission is a POST', async ({
  browser,
}) => {
  const category = await createCategory(3, { namePrefix: 'E2E Native Pazar' });
  const actor = await Actor.open(browser, 'web', primaryRuntime);
  try {
    const navigations = recordNavigations(actor.page);
    await holdNextScripts(actor.page);
    await actor.page.goto(actor.webUrl(`/categories/${category.slug}`), { waitUntil: 'commit' });
    const form = actor.page.locator('form.form-card');
    const name = form.locator('input[name="customerName"]');
    await name.waitFor();
    await expectNotHydrated(name);
    await expect(form).toHaveAttribute('method', 'post');

    await name.fill(`${MARKER} ad`);
    await form.locator('input[name="customerPhone"]').fill('0555 000 00 00');
    await form.locator('input[name="customerEmail"]').fill(`fns001-${uniqueSuffix()}@example.test`);
    await form.locator('textarea[name="description"]').fill(`${MARKER} açıklama`, { force: true }).catch(() => undefined);
    const before = navigations.length;
    await name.press('Enter');
    await actor.page.waitForTimeout(1_000);
    expect(navigations.slice(before)).toEqual([]);

    const posted = actor.page.waitForRequest((request) => request.isNavigationRequest() && request.method() === 'POST');
    // `submit()` skips constraint validation: the worst case a native submission can be.
    await actor.page.evaluate(() => document.querySelector<HTMLFormElement>('form.form-card')!.submit());
    await posted;
    await actor.page.waitForLoadState('domcontentloaded');
    expect(navigations.slice(before).map((entry) => entry.method)).toEqual(['POST']);
    expectNothingInAnyUrl(navigations, actor.page);
  } finally {
    await actor.close();
  }
});
