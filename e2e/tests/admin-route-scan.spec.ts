import { expect, test } from '@playwright/test';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Actor, assertNoErrorScreen } from '../src/actors';
import {
  createAdmin,
  createCategory,
  createCustomer,
  createOfferPackage,
  createProvider,
  createStaffAdmin,
  createSupportTicket,
  prisma,
  uniqueLocation,
} from '../src/fixtures';
import { seedCustomerRequest } from '../src/request-fixtures';
import { seedReview } from '../src/review-fixtures';
import {
  retireShowcasePlacements,
  seedApprovedShowcaseCard,
  seedLiveShowcasePlacement,
} from '../src/showcase-fixtures';
import { primaryRuntime, repoRoot } from '../src/runtime';

/**
 * ADMIN-DESIGN-001 / Faz 1: every signed-in screen still renders inside the new
 * shell.
 *
 * The redesign changed the stylesheet every one of the 67 screens reads and
 * the frame every one of them sits in, while converting none of their content.
 * So each one is opened once, as a super admin, at 1440px and at 390px — and
 * every screen a Faz 2/3 slice converted (CONVERTED_ROUTES) at 320px as well —
 * and two separate rules are enforced:
 *
 * 1. Shell overflow is a hard failure, on every route, with no allowlist:
 *    html, body, the shell, the sidebar, the top bar, the main column and the
 *    content column all sit inside the window.
 * 2. Content overflow — the page as a whole wider than the window because of
 *    something inside a screen — fails everywhere except the (route, width)
 *    pairs in KNOWN_CONTENT_OVERFLOW below, which is empty since Faz 2.
 *
 * The route list is read from every page.tsx under apps/admin/app at run time, so a new screen
 * cannot slip past the scan: it fails until it is given a target here.
 *
 * Detail screens need a record. The ones this spec can make cheaply are made
 * here; the rest use whatever the suite has already created in this database,
 * and are listed as skipped (with the reason attached to the report) when a run
 * reaches this file before anything made one — a scan that pretended to open a
 * screen it did not is worse than one that says so.
 */

type Target = { route: string; path: string | null; why?: string };

/**
 * Content overflow that is still tolerated, per route and width — nothing else
 * is.
 *
 * Faz 1 recorded fourteen pairs here: thirteen screens at 390px and
 * /finance/providers at 1440px, each one a table without a scroll container,
 * a filter <select> as wide as its longest option or a stat card holding one
 * unbreakable word. Faz 2 fixed all three causes where they start
 * (apps/admin/app/globals.css, "Content overflow, fixed where it starts"), so
 * the list is empty and every screen is held to the same rule as the shell:
 * the page is never wider than the window.
 *
 * Should a pair ever have to come back, `observed` is the largest overflow seen
 * on CI (Linux fonts, full-suite data) and the ceiling is observed × 1.25 +
 * 40px — a guard against growth, not a licence. Raising a ceiling to make this
 * pass is not a fix.
 */
const KNOWN_CONTENT_OVERFLOW: Record<string, { width: number; observed: number }[]> = {};

function contentCeiling(route: string, width: number): number | null {
  const known = KNOWN_CONTENT_OVERFLOW[route]?.find((entry) => entry.width === width);
  return known ? Math.ceil(known.observed * 1.25) + 40 : null;
}

/** Reached without a session, or the refusal itself: outside the shell. */
const OUTSIDE_THE_SHELL = ['/login', '/login/dogrulama', '/admin-invite', '/sifre-unuttum', '/sifre-sifirla', '/yetkisiz'];

/**
 * Every page.tsx under apps/admin/app, as a route pattern. A route group's
 * folder — `(overview)` — is not part of the URL, as Next.js reads it.
 */
function routesOnDisk(dir = resolve(repoRoot, 'apps/admin/app'), prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const group = /^\(.+\)$/.test(entry.name);
      found.push(...routesOnDisk(resolve(dir, entry.name), group ? prefix : `${prefix}/${entry.name}`));
    } else if (entry.name === 'page.tsx') {
      found.push(prefix === '' ? '/' : prefix);
    }
  }
  return found;
}

type Measurement = {
  /** Shell boxes outside the window: hard failures, no allowlist. */
  shell: string[];
  /** How much wider than the window the document is. */
  overflow: number;
  /** The content elements sticking out, outside any scroll container. */
  culprits: string[];
};


/** Screens a Faz 2/3 slice has converted; each is scanned at 320px as well. */
const CONVERTED_ROUTES = [
  '/',
  '/notifications',
  '/requests',
  '/requests/[id]',
  '/requests/reports',
  // G-10 PR-B: the unanswered queue.
  '/requests/unanswered',
  '/offers',
  '/offers/[id]',
  '/refund-scan',
  '/customers',
  '/customers/[id]',
  '/support',
  // U-09: the public contact page's inbox.
  '/support/contact',
  '/support/[id]',
  '/providers',
  '/providers/[id]',
  '/providers/[id]/credits',
  '/providers/[id]/edit',
  '/provider-reviews/reports',
  '/provider-reviews/[reviewId]',
  '/showcase/reviews',
  '/showcase/reviews/[versionId]',
  '/showcase/cards',
  '/showcase/leads',
  '/showcase/packages',
  '/showcase/price-terms',
  '/showcase/placements',
  '/showcase/placements/[placementId]',
  '/finance',
  '/finance/credit-ledger',
  '/finance/manual-adjustments',
  '/finance/providers',
  // SHOWCASE-ALLOWANCE-002: the free vitrin offer report.
  '/finance/offer-allowances',
  '/package-purchases',
  '/package-purchases/[id]',
  '/package-refunds',
  '/package-refunds/[id]',
  '/campaigns',
  '/campaigns/new',
  '/campaigns/[id]',
  '/promotion-eligibility',
  '/promotion-eligibility/[eventId]',
  '/operations-settings',
  '/system-health',
  // OBS-ALERT-002 PR-B: Bildirim ayarları (alert e-mail recipients).
  '/system-health/notification-settings',
  '/categories',
  '/categories/new',
  '/categories/[slug]',
  '/credit-packages',
  '/credit-packages/new',
  '/credit-packages/[id]',
  // Faz 3F.1: the vitrin package's own screen (was a window over the list).
  '/showcase/packages/[id]',
  // Faz 3G: sistem ve yönetim.
  '/company-settings',
  '/notifications/[id]',
  '/users/new',
  '/users/[id]',
  '/roles',
  '/roles/[id]',
  // Faz 4: the staff account list, the one list Faz 3G left on the old toolbar.
  '/users',
  // SEO-004 PR B: SEO ve adresler.
  '/seo',
  '/seo/indexing',
  '/seo/slugs',
  '/seo/redirects',
  // REL-002 Faz 4: service incidents and provider reliability.
  '/service-incidents',
  '/service-incidents/[id]',
  '/provider-reliability',
];

const STATIC_ROUTES = [
  '/',
  '/requests',
  '/requests/reports',
  '/requests/unanswered',
  '/offers',
  '/providers',
  '/customers',
  '/support',
  // U-09: the public contact page's inbox.
  '/support/contact',
  '/finance',
  '/finance/credit-ledger',
  '/finance/manual-adjustments',
  '/finance/providers',
  // SHOWCASE-ALLOWANCE-002: the free vitrin offer report.
  '/finance/offer-allowances',
  '/package-purchases',
  '/package-refunds',
  '/refund-scan',
  '/showcase/reviews',
  '/showcase/placements',
  '/showcase/leads',
  '/showcase/cards',
  '/showcase/price-terms',
  '/showcase/packages',
  '/provider-reviews/reports',
  '/categories',
  '/categories/new',
  '/credit-packages',
  '/credit-packages/new',
  '/operations-settings',
  '/system-health',
  // OBS-ALERT-002 PR-B: Bildirim ayarları (alert e-mail recipients).
  '/system-health/notification-settings',
  '/campaigns',
  '/campaigns/new',
  '/promotion-eligibility',
  '/notifications',
  '/users',
  '/users/new',
  '/hesap-guvenligi',
  '/roles',
  '/company-settings',
  '/seo',
  '/seo/indexing',
  '/seo/slugs',
  '/seo/redirects',
  '/service-incidents',
  '/provider-reliability',
];

async function detailTargets(): Promise<Target[]> {
  const db = prisma();
  const category = await createCategory(3);
  // Faz 4: a name as long as a real one can get, with one unbreakable word in
  // it, so the list, the detail header and the request screens are measured
  // with text that has to wrap rather than with a short fixture name.
  const customer = await createCustomer(
    'E2E Tarama Müşteri Adı Soyadı Çok Uzun Bir Kayıt Mühendislikhizmetlerisanayiticaretlimitedşirketi',
  );
  const providerLocation = uniqueLocation();
  const provider = await createProvider({ categoryId: category.id, location: providerLocation, credits: 5 });
  const request = await seedCustomerRequest({
    customerId: customer.id,
    categoryId: category.id,
    location: uniqueLocation(),
    content: 'full',
  });
  const ticket = await createSupportTicket({ requesterId: customer.id, status: 'OPEN' });
  const creditPackage = await createOfferPackage({ type: 'ONE_TIME_CREDITS' });
  // Off the provider's catalogue straight away: the admin detail opens an
  // inactive package just the same, and a live one would sit in every later
  // spec's package list (lemon-checkout expects exactly its own).
  await db.offerCreditPackage.update({ where: { id: creditPackage.id }, data: { isActive: false } });
  // Off sale from the start, for the same reason as the credit package: the
  // admin screen opens it just the same, and no provider's shop lists it.
  const showcasePackage = await db.showcasePackage.create({
    data: {
      name: 'E2E Tarama Vitrin Paketi',
      slug: `vitrin-e2e-tarama-${Date.now()}`,
      priceAmount: 49_900,
      currency: 'TRY',
      durationDays: 30,
      isActive: false,
    },
  });
  const staff = await createStaffAdmin(['DASHBOARD_READ']);

  // Faz 4: three detail screens used to be skipped whenever this file ran
  // before the vitrin and review specs had made a record. Each is cheap to
  // make here, and none is left where another spec would see it: the card's
  // run is retired at once (its screen opens an ended run just the same) and
  // its package taken off sale, and the review is on this file's own provider.
  const showcase = await seedApprovedShowcaseCard({
    providerId: provider.id,
    categoryId: category.id,
    city: providerLocation.city,
    district: providerLocation.district,
    title: 'E2E Tarama Vitrin Kartı',
  });
  const run = await seedLiveShowcasePlacement({
    providerId: provider.id,
    cardId: showcase.card.id,
    versionId: showcase.version.id,
    categoryId: category.id,
    city: providerLocation.city,
    district: providerLocation.district,
  });
  await retireShowcasePlacements([run.placement.id]);
  await db.showcasePackage.update({ where: { id: run.pkg.id }, data: { isActive: false } });
  const review = await seedReview({
    providerId: provider.id,
    categoryId: category.id,
    customerId: customer.id,
    location: providerLocation,
    rating: 4,
    comment: 'E2E tarama: zamanında geldiler, iş temiz bitti.',
  });
  const assignment = await db.adminRoleAssignment.findFirst({ where: { userId: staff.id }, select: { roleId: true } });

  // Whatever this database already holds, newest first where the table has a
  // creation time.
  const [offer, purchase, refund, campaign, hold, notification, incident] = await Promise.all([
    db.offer.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true } }),
    db.packagePurchase.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true } }),
    db.packageRefundRequest.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true } }),
    db.campaign.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true } }),
    db.promotionEligibilityHold.findFirst({ select: { triggerEventId: true } }),
    db.notificationLog.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true } }),
    db.providerServiceIncident.findFirst({ orderBy: { reportedAt: 'desc' }, select: { id: true } }),
  ]);

  const existing = (route: string, id: string | undefined | null): Target =>
    id
      ? { route, path: route.replace(/\[[^\]]+\]/, id) }
      : { route, path: null, why: 'no such record in this database yet' };

  return [
    { route: '/requests/[id]', path: `/requests/${request.id}` },
    { route: '/providers/[id]', path: `/providers/${provider.id}` },
    { route: '/providers/[id]/credits', path: `/providers/${provider.id}/credits` },
    { route: '/providers/[id]/edit', path: `/providers/${provider.id}/edit` },
    { route: '/customers/[id]', path: `/customers/${customer.id}` },
    { route: '/support/[id]', path: `/support/${ticket.id}` },
    { route: '/categories/[slug]', path: `/categories/${category.slug}` },
    { route: '/credit-packages/[id]', path: `/credit-packages/${creditPackage.id}` },
    { route: '/showcase/packages/[id]', path: `/showcase/packages/${showcasePackage.id}` },
    { route: '/users/[id]', path: `/users/${staff.id}` },
    existing('/roles/[id]', assignment?.roleId),
    existing('/offers/[id]', offer?.id),
    existing('/package-purchases/[id]', purchase?.id),
    existing('/package-refunds/[id]', refund?.id),
    { route: '/showcase/reviews/[versionId]', path: `/showcase/reviews/${showcase.version.id}` },
    { route: '/showcase/placements/[placementId]', path: `/showcase/placements/${run.placement.id}` },
    { route: '/provider-reviews/[reviewId]', path: `/provider-reviews/${review.reviewId}` },
    existing('/campaigns/[id]', campaign?.id),
    existing('/promotion-eligibility/[eventId]', hold?.triggerEventId),
    existing('/service-incidents/[id]', incident?.id),
    // A log row is only ever written by a send; on a fresh database this file
    // runs before anything has sent, so it writes a sent one of its own.
    {
      route: '/notifications/[id]',
      path: `/notifications/${
        notification?.id ??
        (
          await db.notificationLog.create({
            data: {
              channel: 'EMAIL',
              template: 'e2e-route-scan',
              maskedRecipient: 'e***@example.test',
              status: 'SENT',
            },
            select: { id: true },
          })
        ).id
      }`,
    },
  ];
}

test.describe('admin route scan (ADMIN-DESIGN-001)', () => {
  test('all 67 signed-in screens render inside the shell at 1440, 1024, 768 and 390px (and the converted screens at 320px)', async ({ browser }, testInfo) => {
    test.setTimeout(1_200_000);
    const account = await createAdmin();
    const targets: Target[] = [...STATIC_ROUTES.map((route) => ({ route, path: route })), ...(await detailTargets())];
    expect(targets).toHaveLength(67);
    // A new screen fails here until it has a target — and so is scanned.
    const onDisk = routesOnDisk().filter((route) => !OUTSIDE_THE_SHELL.includes(route)).sort();
    expect(onDisk, 'signed-in routes on disk vs. routes this scan opens').toEqual(
      targets.map((target) => target.route).sort(),
    );

    const skipped = targets.filter((target) => !target.path);
    console.log(`[admin-route-scan] opening ${targets.length - skipped.length}/67; skipped: ${skipped.map((target) => target.route).join(', ') || 'none'}`);
    if (skipped.length > 0) {
      testInfo.annotations.push({
        type: 'skipped-routes',
        description: skipped.map((target) => `${target.route} (${target.why})`).join(', '),
      });
    }

    const results: Array<{ route: string; width: number } & Measurement> = [];

    // Every screen at the two widths Faz 1 set, and each screen a later slice
    // converted — the Faz 2 reference list, the six Faz 3A screens — at the
    // narrowest phone the panel supports.
    //
    // Faz 4 (the cross-screen audit) adds the two widths in between — a
    // tablet in portrait and a small laptop — for every screen, because that
    // is where the drawer gives way to the fixed sidebar and a two-column
    // detail layout first has to fit next to it.
    const passes: Array<{ viewport: { width: number; height: number }; only?: string[] }> = [
      { viewport: { width: 1440, height: 900 } },
      { viewport: { width: 1024, height: 768 } },
      { viewport: { width: 768, height: 1024 } },
      { viewport: { width: 390, height: 844 } },
      { viewport: { width: 320, height: 740 }, only: CONVERTED_ROUTES },
    ];

    for (const { viewport, only } of passes) {
      const admin = await Actor.open(browser, `scan-${viewport.width}`, primaryRuntime, { viewport });
      try {
        await admin.loginToAdmin(account.email, account.password);
        for (const target of targets) {
          if (!target.path) continue;
          if (only && !only.includes(target.route)) continue;
          await admin.gotoAdmin(target.path);
          const label = `${target.route} @${viewport.width}`;
          await expect(admin.page, label).not.toHaveURL(/\/(yetkisiz|login)(\?|$)/);
          await assertNoErrorScreen(admin.page);
          await expect(admin.page.locator('.admin-shell'), label).toBeVisible();
          await expect(admin.page.locator('.admin-topbar'), label).toBeVisible();
          await expect(admin.page.getByRole('heading', { name: 'Kayıt bulunamadı' }), label).toHaveCount(0);

          const measured = await admin.page.evaluate((): Measurement => {
            const limit = window.innerWidth;
            const shell: string[] = [];
            const boxes: Array<[string, Element | null]> = [
              ['html', document.documentElement],
              ['body', document.body],
              ['.admin-shell', document.querySelector('.admin-shell')],
              ['#admin-sidebar', document.getElementById('admin-sidebar')],
              ['.admin-topbar', document.querySelector('.admin-topbar')],
              ['.admin-main', document.querySelector('.admin-main')],
              ['.admin-content', document.querySelector('.admin-content')],
            ];
            for (const [name, element] of boxes) {
              if (!element) {
                shell.push(`${name} missing`);
                continue;
              }
              const box = element.getBoundingClientRect();
              // A closed phone drawer is parked off-screen to the left on purpose.
              // Same 1px tolerance as the rule below: at 320px the drawer is
              // 86vw (275.2px) wide and WebKit parks its right edge a fraction
              // of a pixel past 0.
              if (name === '#admin-sidebar' && box.right <= 1) continue;
              if (box.left < -1 || box.right > limit + 1) {
                shell.push(`${name} [${Math.round(box.left)}, ${Math.round(box.right)}]`);
              }
            }

            const shellElements = new Set(boxes.map(([, element]) => element));
            const culprits: string[] = [];
            for (const element of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
              if (shellElements.has(element)) continue;
              const box = element.getBoundingClientRect();
              if (box.width === 0 || box.right <= limit + 1) continue;
              // Anything inside its own horizontal scroll container is contained.
              let contained = false;
              for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
                if (shellElements.has(parent)) break;
                if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(parent).overflowX)) {
                  contained = true;
                  break;
                }
              }
              if (contained) continue;
              const cls = typeof element.className === 'string' ? element.className.trim().split(/\s+/).join('.') : '';
              culprits.push(`${element.tagName.toLowerCase()}${cls ? `.${cls}` : ''} r=${Math.round(box.right)}`);
              if (culprits.length >= 4) break;
            }

            return { shell, overflow: document.documentElement.scrollWidth - limit, culprits };
          });

          // Rule 1: the shell never sticks out. Every route, both widths, no allowlist.
          expect(measured.shell, `${label}: shell outside the window`).toEqual([]);
          results.push({ route: target.route, width: viewport.width, ...measured });
        }
      } finally {
        await admin.close();
      }
    }

    await testInfo.attach('route-scan.json', {
      body: JSON.stringify(results, null, 2),
      contentType: 'application/json',
    });

    // Rule 2: content overflow — only on a known (route, width), and only up to
    // its ceiling.
    const wide = results.filter((result) => result.overflow > 0);
    const describe = (result: (typeof results)[number]) =>
      `${result.route}@${result.width} +${result.overflow}px [${result.culprits.join(' ; ')}]`;
    const unknown = wide.filter((result) => contentCeiling(result.route, result.width) === null);
    const grown = wide.filter((result) => {
      const ceiling = contentCeiling(result.route, result.width);
      return ceiling !== null && result.overflow > ceiling;
    });
    const tolerated = wide.filter((result) => !unknown.includes(result) && !grown.includes(result));

    const summary = tolerated.map(
      (result) => `${describe(result)} ≤ ${contentCeiling(result.route, result.width)}`,
    );
    console.log(`[admin-route-scan] tolerated content overflow: ${summary.join(' | ') || 'none'}`);
    testInfo.annotations.push({ type: 'tolerated content overflow', description: summary.join(' | ') || 'none' });

    expect.soft(unknown.map(describe), 'content overflow on a route/width not in KNOWN_CONTENT_OVERFLOW').toEqual([]);
    expect.soft(
      grown.map((result) => `${describe(result)} > ceiling ${contentCeiling(result.route, result.width)}`),
      'known content overflow grew past its ceiling',
    ).toEqual([]);
  });
});
