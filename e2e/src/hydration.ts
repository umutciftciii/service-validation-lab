import { expect, type Locator, type Page, type Route } from '@playwright/test';

/**
 * Holds every Next script request until the returned `release` is called
 * (FORM-HYDRATION-001).
 *
 * While held, the page is only the server's markup: what a visitor on a slow
 * connection sees and types into before the JavaScript arrives. Nothing is
 * timed — the gate opens when the test says so — so a scenario can put input
 * exactly before, during or after hydration.
 *
 * The route stays in place after the release: an open gate passes every later
 * request straight through, and unrouting while held requests are still
 * finishing races them ("Route is already handled").
 */
export async function holdNextScripts(page: Page): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/_next\/static\/.+\.js(\?.*)?$/, async (route: Route) => {
    await gate;
    await route.continue().catch(() => undefined);
  });
  return release;
}

/** Whether React has attached its props to the element, i.e. owns it. */
export function isHydrated(locator: Locator): Promise<boolean> {
  return locator.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactProps')));
}

/** Asserts the element is still the server's markup — the scenario would prove nothing otherwise. */
export async function expectNotHydrated(locator: Locator): Promise<void> {
  expect(await isHydrated(locator), 'the page hydrated before the scenario could act').toBe(false);
}

/** Waits until React owns the element. */
export async function expectHydrated(locator: Locator): Promise<void> {
  await expect.poll(() => isHydrated(locator)).toBe(true);
}

/** Counts the identity pre-check POSTs a page sends from now on. */
export function countIdentityChecks(page: Page): { readonly count: number } {
  const counter = { count: 0 };
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/api\/auth\/request-identity-check$/.test(new URL(request.url()).pathname)
    ) {
      counter.count += 1;
    }
  });
  return counter;
}
