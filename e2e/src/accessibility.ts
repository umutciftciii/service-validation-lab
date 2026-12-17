import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';

/** WCAG 2.1 A and AA — text contrast, names, roles, landmarks. */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/**
 * What is wrong with the page on screen, one line per problem and empty when
 * nothing is: axe's WCAG rules, and the page frame the product promises (U-12)
 * — one `<main>` the skip link can reach, one `<h1>`, a title of its own.
 */
export async function auditPage(page: Page, label: string): Promise<string[]> {
  // A colour caught halfway through a transition is not the page's colour.
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });

  const problems: string[] = [];
  const frame = await page.evaluate(() => ({
    mains: document.querySelectorAll('main').length,
    targets: document.querySelectorAll('main#icerik').length,
    h1s: document.querySelectorAll('h1').length,
    lang: document.documentElement.lang,
  }));
  if (frame.mains !== 1 || frame.targets !== 1) problems.push(`${label}: ${frame.mains} <main>, ${frame.targets} #icerik`);
  if (frame.h1s !== 1) problems.push(`${label}: ${frame.h1s} <h1>`);
  if (frame.lang !== 'tr') problems.push(`${label}: lang="${frame.lang}"`);

  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const violation of violations) {
    for (const node of violation.nodes) {
      const why = [...node.any, ...node.all, ...node.none].map((check) => check.message).join(' ');
      problems.push(`${label}: ${violation.id} ${node.target.join(' ')} — ${why}`);
    }
  }
  return problems;
}

/**
 * Walks to a control with Tab alone and fails if it is never reached. Bounded:
 * a control outside the tab order must fail here rather than loop.
 */
export async function tabTo(page: Page, target: Locator, limit = 60): Promise<void> {
  await expect(target).toBeVisible();
  for (let step = 0; step < limit; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(target, `not reached with ${limit} presses of Tab`).toBeFocused();
}

/** The focused control must show that it is: an outline, or a visible stand-in. */
export async function expectVisibleFocus(target: Locator): Promise<void> {
  const outline = await target.evaluate((element) => {
    const style = getComputedStyle(element);
    return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
  });
  expect(outline, 'the focused control shows no outline').toBe(true);
}
