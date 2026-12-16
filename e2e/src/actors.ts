import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { recordRouterTraffic } from './action-redirect';
import { e2ePrisma } from './database';
import type { Runtime } from './runtime';

/**
 * One browser context per actor.
 *
 * Cookies ignore ports, so the web app and the admin app — both on 127.0.0.1 —
 * share a cookie jar inside a single context. Logging the admin in would
 * silently replace the customer's session and the next customer assertion would
 * fail for a reason that has nothing to do with the feature. A context per
 * actor is also what makes "customer B cannot see customer A's request" a real
 * test rather than a same-session illusion.
 */
export class Actor {
  private constructor(
    readonly name: string,
    readonly context: BrowserContext,
    readonly page: Page,
    readonly runtime: Runtime,
  ) {}

  /**
   * `options` exists for one case: emulating a visitor's time zone.
   *
   * The application servers in this suite run in the host's zone (UTC in CI),
   * and a browser that reports a different one is exactly the arrangement that
   * used to make server-rendered HTML and the first client render disagree.
   * Being able to say so explicitly is what makes the hydration check a test
   * rather than a coincidence.
   */
  static async open(
    browser: Browser,
    name: string,
    runtime: Runtime,
    options: Parameters<Browser['newContext']>[0] = {},
  ): Promise<Actor> {
    const context = await browser.newContext(options);
    // What settleActionRedirect reads; it only observes (see action-redirect.ts).
    await recordRouterTraffic(context);
    const page = await context.newPage();
    return new Actor(name, context, page, runtime);
  }

  async close() {
    await this.context.close();
  }

  webUrl(path: string): string {
    return `${this.runtime.webUrl}${path}`;
  }

  adminUrl(path: string): string {
    return `${this.runtime.adminUrl}${path}`;
  }

  async gotoWeb(path: string) {
    await this.page.goto(this.webUrl(path), { waitUntil: 'domcontentloaded' });
  }

  async gotoAdmin(path: string) {
    await this.page.goto(this.adminUrl(path), { waitUntil: 'domcontentloaded' });
  }

  /**
   * Signs in through the real form, so the session cookie under test is the one
   * the sign-in route actually set — the single most common way a change
   * to cookie flags or redirect handling breaks the product silently.
   */
  async loginToWeb(email: string, password: string, redirectTo?: string) {
    const query = redirectTo ? `?redirectTo=${encodeURIComponent(redirectTo)}` : '';
    await this.gotoWeb(`/login${query}`);
    await this.page.locator('input[name="email"]').fill(email);
    await this.page.locator('input[name="password"]').fill(password);
    await this.page.getByRole('button', { name: 'Giriş Yap' }).click();

    // The action redirects on success and back to /login?error=1 on failure, so
    // landing anywhere else than /login is the signal that the session exists.
    await expect(this.page).not.toHaveURL(/\/login/);
    await assertNoErrorScreen(this.page);
  }

  async loginToAdmin(email: string, password: string) {
    await this.gotoAdmin('/login');
    await this.page.locator('input[name="email"]').fill(email);
    await this.page.locator('input[name="password"]').fill(password);
    await this.page.getByRole('button', { name: 'Giriş Yap' }).click();

    await this.provideSecondFactor();
    await expect(this.page).not.toHaveURL(/\/login/);
    await assertNoErrorScreen(this.page);
  }

  /**
   * Past the authenticator step after a staff password (ADMIN-MFA-001).
   *
   * The proof is written to the session rather than typed: every other spec is
   * about something else, and a code is accepted only once per half minute.
   * admin-authenticator.spec.ts is the one that walks through the step itself.
   */
  async provideSecondFactor() {
    await expect(this.page).toHaveURL(/\/login\/dogrulama$/);
    const session = (await this.context.cookies()).find((cookie) => cookie.name === 'taktic_session');
    const { count } = await e2ePrisma().session.updateMany({
      where: { id: session?.value ?? '', mfaVerifiedAt: null },
      data: { mfaVerifiedAt: new Date() },
    });
    expect(count, 'the sign-in must have left one waiting session').toBe(1);
    await this.gotoAdmin('/');
  }
}

/**
 * Fails on the generic error boundary of either app.
 *
 * A server action that throws — a bad cookie, an unhandled API status, a
 * serialization mismatch — renders this screen instead of the page, and every
 * subsequent locator would then fail with a confusing "not found". Checking for
 * it explicitly turns that class of regression into a clear failure, and it is
 * why the suite asserts it after every navigation that follows a mutation.
 */
export async function assertNoErrorScreen(page: Page) {
  await expect(page.getByText('Bir şeyler ters gitti')).toHaveCount(0);
  await expect(page.getByText('Application error')).toHaveCount(0);
}

/** The shared 404 experience: present, and free of raw API detail. */
export async function expectNotFoundScreen(page: Page) {
  await expect(page.getByRole('heading', { name: 'Sayfa bulunamadı' })).toBeVisible();
  await assertNoErrorScreen(page);

  const body = (await page.locator('body').innerText()).toLowerCase();
  for (const leak of ['not found', 'forbidden', 'statuscode', 'nestjs', 'prisma']) {
    expect(body, `the 404 page must not surface raw API text ("${leak}")`).not.toContain(leak);
  }
}
