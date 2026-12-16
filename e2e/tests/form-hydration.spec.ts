import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import {
  createAdmin,
  createCategory,
  createCustomer,
  createProvider,
  uniqueLocation,
  uniquePhone,
  uniqueSuffix,
} from '../src/fixtures';
import {
  countIdentityChecks,
  expectHydrated,
  expectNotHydrated,
  holdNextScripts,
} from '../src/hydration';
import { primaryRuntime } from '../src/runtime';
import { retireShowcasePlacements, seedApprovedShowcaseCard, seedLiveShowcasePlacement } from '../src/showcase-fixtures';

/**
 * FORM-HYDRATION-001 — what a visitor types before the JavaScript arrives.
 *
 * On a slow connection the server's markup is on screen, and editable, for as
 * long as the scripts take. Browser autofill and password managers fill it in
 * that window too. Every scenario here holds the scripts back, acts on the bare
 * markup, then lets them through — no timer decides the order.
 *
 * The contact fields are controlled inputs: React hydrates with the DOM value
 * left as the visitor typed it but its own state empty, and the next commit
 * would write the empty state back. The sign-in style forms post natively until
 * React attaches the handler that fetches the Turnstile token, so a click there
 * used to post without one.
 */

/** Every run this file put on the air, retired after each test so the home shelf stays other specs'. */
const placementsOnAir: string[] = [];

test.afterEach(async () => {
  await retireShowcasePlacements(placementsOnAir.splice(0));
});

const NAME = 'Ahmet Yılmaz';
const contactEmail = (label: string) => `e2e-hydration-${label}-${uniqueSuffix()}@example.test`;

async function liveCard() {
  const location = uniqueLocation();
  const category = await createCategory(3, { namePrefix: 'E2E Hidrasyon Vitrin' });
  const owner = await createProvider({ categoryId: category.id, location, credits: 0 });
  const { card, version } = await seedApprovedShowcaseCard({
    providerId: owner.id,
    categoryId: category.id,
    city: location.city,
    district: location.district,
    title: 'E2E Hidrasyon Kartı',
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
  return card;
}

function guestFields(page: Page) {
  return {
    name: page.locator('input[name="customerName"]'),
    phone: page.locator('input[name="customerPhone"]'),
    email: page.locator('input[name="customerEmail"]'),
  };
}

test.describe('form hydration: guest contact fields keep what was typed before hydration', () => {
  test('vitrin lead: all three typed and left before hydration → kept, checked once, code can be sent', async ({
    browser,
  }) => {
    const card = await liveCard();
    const visitor = await Actor.open(browser, 'web', primaryRuntime);
    try {
      const checks = countIdentityChecks(visitor.page);
      const release = await holdNextScripts(visitor.page);
      await visitor.page.goto(visitor.webUrl(`/vitrin/${card.id}?step=form`), { waitUntil: 'commit' });
      const fields = guestFields(visitor.page);
      await fields.name.waitFor();
      await expectNotHydrated(fields.name);

      const phone = uniquePhone();
      const email = contactEmail('lead-all');
      await fields.name.fill(NAME);
      await fields.email.fill(email);
      await fields.phone.fill(phone);
      // The visitor has already left the fields: the blur happened before any
      // handler existed, so nothing else will start the check.
      await fields.phone.blur();

      release();
      await expectHydrated(fields.name);

      await expect(fields.name).toHaveValue(NAME);
      await expect(fields.phone).toHaveValue(phone);
      await expect(fields.email).toHaveValue(email);
      await expect(visitor.page.getByRole('button', { name: 'Kod gönder' })).toBeEnabled();
      await assertNoErrorScreen(visitor.page);
      expect(checks.count).toBe(1);
    } finally {
      await visitor.close();
    }
  });

  test('vitrin lead: name and e-mail before hydration, number after → neither is erased', async ({ browser }) => {
    const card = await liveCard();
    const visitor = await Actor.open(browser, 'web', primaryRuntime);
    try {
      const checks = countIdentityChecks(visitor.page);
      const release = await holdNextScripts(visitor.page);
      await visitor.page.goto(visitor.webUrl(`/vitrin/${card.id}?step=form`), { waitUntil: 'commit' });
      const fields = guestFields(visitor.page);
      await fields.name.waitFor();
      await expectNotHydrated(fields.name);

      const email = contactEmail('lead-split');
      await fields.name.fill(NAME);
      await fields.email.fill(email);

      release();
      await expectHydrated(fields.name);

      const phone = uniquePhone();
      await fields.phone.fill(phone);
      await expect(fields.name).toHaveValue(NAME);
      await expect(fields.email).toHaveValue(email);

      const answered = visitor.page.waitForResponse((response) =>
        /\/api\/auth\/request-identity-check$/.test(new URL(response.url()).pathname),
      );
      await fields.phone.blur();
      await answered;
      await expect(visitor.page.getByRole('button', { name: 'Kod gönder' })).toBeEnabled();
      await expect(fields.name).toHaveValue(NAME);
      expect(checks.count).toBe(1);
    } finally {
      await visitor.close();
    }
  });

  test('request form: all three typed before hydration → kept, and the step is left through one check', async ({
    browser,
  }) => {
    const category = await createCategory(3, { namePrefix: 'E2E Hidrasyon Talep' });
    const visitor = await Actor.open(browser, 'web', primaryRuntime);
    try {
      const checks = countIdentityChecks(visitor.page);
      const release = await holdNextScripts(visitor.page);
      await visitor.page.goto(visitor.webUrl(`/categories/${category.slug}`), { waitUntil: 'commit' });
      const fields = guestFields(visitor.page);
      await fields.name.waitFor();
      await expectNotHydrated(fields.name);

      const phone = uniquePhone();
      const email = contactEmail('request-all');
      await fields.name.fill(NAME);
      await fields.phone.fill(phone);
      await fields.email.fill(email);
      // Focus is still in the e-mail field: the visitor has not left it, so
      // nothing may be checked on their behalf yet.

      release();
      await expectHydrated(fields.name);
      await expect(fields.name).toHaveValue(NAME);
      await expect(fields.phone).toHaveValue(phone);
      await expect(fields.email).toHaveValue(email);
      expect(checks.count).toBe(0);

      const answered = visitor.page.waitForResponse((response) =>
        /\/api\/auth\/request-identity-check$/.test(new URL(response.url()).pathname),
      );
      await fields.email.blur();
      await answered;

      await visitor.page.getByRole('button', { name: 'Devam et' }).click();
      await expect(visitor.page.locator('#request-step-detail')).toBeVisible();
      await assertNoErrorScreen(visitor.page);
      expect(checks.count).toBe(1);
    } finally {
      await visitor.close();
    }
  });

  test('request form: a name begun before hydration and finished after it is one name', async ({ browser }) => {
    const category = await createCategory(3, { namePrefix: 'E2E Hidrasyon Ad' });
    const visitor = await Actor.open(browser, 'web', primaryRuntime);
    try {
      const release = await holdNextScripts(visitor.page);
      await visitor.page.goto(visitor.webUrl(`/categories/${category.slug}`), { waitUntil: 'commit' });
      const fields = guestFields(visitor.page);
      await fields.name.waitFor();
      await expectNotHydrated(fields.name);

      await fields.name.fill('Ahmet');
      release();
      await expectHydrated(fields.name);
      await expect(fields.name).toHaveValue('Ahmet');

      await fields.name.press('End');
      await fields.name.pressSequentially(' Yılmaz');
      await fields.phone.fill(uniquePhone());
      await fields.email.fill(contactEmail('request-split'));
      await expect(fields.name).toHaveValue(NAME);

      const answered = visitor.page.waitForResponse((response) =>
        /\/api\/auth\/request-identity-check$/.test(new URL(response.url()).pathname),
      );
      await fields.email.blur();
      await answered;
      await visitor.page.getByRole('button', { name: 'Devam et' }).click();
      await expect(visitor.page.locator('#request-step-detail')).toBeVisible();
      await expect(fields.name).toHaveValue(NAME);
    } finally {
      await visitor.close();
    }
  });

  test('request form: an ordinary visitor after hydration is checked once, as before', async ({ browser }) => {
    const category = await createCategory(3, { namePrefix: 'E2E Hidrasyon Normal' });
    const visitor = await Actor.open(browser, 'web', primaryRuntime);
    try {
      const checks = countIdentityChecks(visitor.page);
      await visitor.gotoWeb(`/categories/${category.slug}`);
      const fields = guestFields(visitor.page);
      await expectHydrated(fields.name);
      await fields.name.fill(NAME);
      await fields.phone.fill(uniquePhone());
      await fields.email.fill(contactEmail('request-normal'));
      const answered = visitor.page.waitForResponse((response) =>
        /\/api\/auth\/request-identity-check$/.test(new URL(response.url()).pathname),
      );
      await fields.email.blur();
      await answered;
      await visitor.page.getByRole('button', { name: 'Devam et' }).click();
      await expect(visitor.page.locator('#request-step-detail')).toBeVisible();
      expect(checks.count).toBe(1);
    } finally {
      await visitor.close();
    }
  });
});

test.describe('form hydration: Turnstile forms cannot be submitted before hydration', () => {
  for (const app of ['web', 'admin'] as const) {
    test(`${app} sign-in: early click and Enter post nothing, the values stay, and sign-in works once hydrated`, async ({
      browser,
    }) => {
      const account = app === 'web' ? await createCustomer() : await createAdmin();
      const actor = await Actor.open(browser, app, primaryRuntime);
      try {
        const posts: string[] = [];
        actor.page.on('request', (request) => {
          if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/login/submit')) {
            posts.push(request.postData() ?? '');
          }
        });
        const release = await holdNextScripts(actor.page);
        const url = app === 'web' ? actor.webUrl('/login') : actor.adminUrl('/login');
        await actor.page.goto(url, { waitUntil: 'commit' });
        const email = actor.page.locator('input[name="email"]');
        const password = actor.page.locator('input[name="password"]');
        const submit = actor.page.getByRole('button', { name: 'Giriş Yap' });
        await email.waitFor();
        await expectNotHydrated(email);

        await email.fill(account.email);
        await password.fill(account.password);
        await expect(submit).toBeDisabled();
        // The click a visitor makes: forced, because Playwright would otherwise
        // wait for the button to enable — which is the behaviour under test.
        await submit.click({ force: true, noWaitAfter: true });
        // Enter is the form's implicit submission; a disabled default button
        // blocks it as surely as it blocks the click.
        await password.press('Enter');

        release();
        await expectHydrated(email);
        await expect(email).toHaveValue(account.email);
        await expect(password).toHaveValue(account.password);
        expect(posts).toHaveLength(0);

        await submit.click();
        await expect(actor.page).not.toHaveURL(/\/login/);
        await assertNoErrorScreen(actor.page);
        expect(posts).toHaveLength(1);
        expect(posts[0]).toMatch(/turnstileToken=turnstile-test%3A/);
      } finally {
        await actor.close();
      }
    });
  }

  for (const [app, path] of [
    ['web', '/register/customer'],
    ['web', '/register/provider'],
    ['web', '/sifre-unuttum'],
    ['admin', '/sifre-unuttum'],
  ] as const) {
    test(`${app} ${path}: the submit button waits for hydration`, async ({ browser }) => {
      const visitor = await Actor.open(browser, app, primaryRuntime);
      try {
        const release = await holdNextScripts(visitor.page);
        await visitor.page.goto(app === 'web' ? visitor.webUrl(path) : visitor.adminUrl(path), {
          waitUntil: 'commit',
        });
        const form = visitor.page.locator('form[data-turnstile-action]');
        const submit = form.locator('button[type="submit"]');
        await submit.waitFor();
        await expectNotHydrated(submit);
        await expect(submit).toBeDisabled();
        release();
        await expectHydrated(submit);
        await expect(submit).toBeEnabled();
      } finally {
        await visitor.close();
      }
    });
  }

  test('web sign-in with JavaScript off: nothing can be posted, and the page says why', async ({ browser }) => {
    const account = await createCustomer();
    const context = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page = await context.newPage();
      const posts: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST') posts.push(request.url());
      });
      await page.goto(`${primaryRuntime.webUrl}/login`);
      await expect(page.getByRole('button', { name: 'Giriş Yap' })).toBeDisabled();
      await expect(page.getByTestId('turnstile-noscript')).toBeVisible();
      await page.locator('input[name="email"]').fill(account.email);
      await page.locator('input[name="password"]').fill(account.password);
      await page.locator('input[name="password"]').press('Enter');
      await expect(page.locator('input[name="email"]')).toHaveValue(account.email);
      expect(new URL(page.url()).pathname).toBe('/login');
      expect(posts).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
});

/**
 * FORM-HYDRATION-002 — a script that arrives late must not cost the visitor
 * what they typed.
 *
 * When React reaches an element whose child's script is not there yet, and the
 * script arrives at that very moment, React renders the element a second time.
 * The React inside Next 15.5 then looks for the element *after* the one it had
 * already claimed, finds nothing, reports a mismatch (#418) on markup that
 * matches and redraws the whole page in the browser: every field starts empty.
 * `patches/next@15.5.18.patch` carries the fix React 19.3 has.
 *
 * On the real pages that moment was a matter of luck (about one visit in seven
 * with a late script), so it is built here on purpose — one element, one child
 * that is ready a moment after it is asked for — on the very React Next sends
 * to the browser. Without the patch this fails every time.
 */
test('a script that arrives while React hydrates: React keeps the element and the text typed into it', async ({ page }) => {
  const nextPackage = createRequire(resolve(__dirname, '../../apps/web/package.json')).resolve('next/package.json');
  const compiled = resolve(nextPackage, '../dist/compiled');
  const modules = Object.entries({
    scheduler: 'scheduler/cjs/scheduler.production.js',
    react: 'react/cjs/react.production.js',
    'react-dom': 'react-dom/cjs/react-dom.production.js',
    'react-dom/client': 'react-dom/cjs/react-dom-client.production.js',
  }).map(([name, file]) => {
    const source = readFileSync(resolve(compiled, file), 'utf8');
    return `${JSON.stringify(`next/dist/compiled/${name}`)}: function (module, exports, require) {\n${source}\n}`;
  });

  await page.setContent('<div id="root"><div class="app-shell"><textarea></textarea></div></div>');
  await page.addScriptTag({
    content: `(() => {
      const sources = {${modules.join(',\n')}};
      const loaded = {};
      const load = (name) => {
        if (!loaded[name]) {
          loaded[name] = { exports: {} };
          sources[name](loaded[name], loaded[name].exports, load);
        }
        return loaded[name].exports;
      };
      window.nextReact = { React: load('next/dist/compiled/react'), client: load('next/dist/compiled/react-dom/client') };
    })();`,
  });
  await page.locator('textarea').fill('hidrasyondan önce yazıldı');

  const outcome = await page.evaluate(async () => {
    const { React, client } = (window as unknown as { nextReact: any }).nextReact;
    const field = document.querySelector('textarea')!;
    const errors: string[] = [];
    // Not there when React asks for it, there a moment later. Next's pieces of
    // a page carry their state on the promise; React resumes only with those.
    const arrival: Promise<unknown> & { status?: string } = Promise.resolve({
      default: React.createElement('textarea'),
    });
    arrival.status = 'pending';
    void arrival.then(() => (arrival.status = 'fulfilled'));
    const late = React.lazy(() => arrival);
    // In a transition, the way Next hydrates a page.
    React.startTransition(() => {
      client.hydrateRoot(
        document.getElementById('root'),
        React.createElement('div', { className: 'app-shell' }, late),
        { onRecoverableError: (error: Error) => errors.push(error.message) },
      );
    });
    await new Promise((done) => setTimeout(done, 100));
    const now = document.querySelector('textarea')!;
    return { errors, sameElement: now === field, owned: Object.keys(now).some((key) => key.startsWith('__reactProps')) };
  });

  expect(outcome).toEqual({ errors: [], sameElement: true, owned: true });
  await expect(page.locator('textarea')).toHaveValue('hidrasyondan önce yazıldı');
});
