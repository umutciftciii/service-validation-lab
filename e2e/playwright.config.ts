import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';
import { describeDatabase, requireE2eDatabaseUrl } from './src/database-url';
import {
  E2E_BYPASS_CODE,
  E2E_BYPASS_EXPIRES_AT,
  E2E_BYPASS_PHONE_E164,
  E2E_LEMON_API_KEY,
  E2E_LEMON_PACKAGE_SLUG,
  E2E_LEMON_STORE_ID,
  E2E_LEMON_VARIANT_ID,
  E2E_LEMON_WEBHOOK_SECRET,
  E2E_OPS_ALERT_EMAIL,
  artifactsDir,
  contactSharingRuntime,
  lemonSqueezyRuntime,
  lemonStubPort,
  lemonStubUrl,
  outboxDir,
  phoneGateRuntime,
  primaryRuntime,
  providerClaimRuntime,
  purchaseTermsRuntime,
  repoRoot,
  SEO_PRODUCTION_ORIGIN,
  seoProductionWebRuntime,
  turnstileClosedWebRuntime,
  type Runtime,
} from './src/runtime';

/**
 * Resolved at module scope, which is the earliest possible moment: Playwright
 * evaluates this file before it launches a single server. An unsafe database
 * URL therefore aborts the run before any application process exists, rather
 * than after six of them have already connected.
 */
const databaseUrl = requireE2eDatabaseUrl();
const isCI = Boolean(process.env.CI);

console.log(`[e2e] database: ${describeDatabase(databaseUrl)}`);

const apiDir = resolve(repoRoot, 'apps/api');
const webDir = resolve(repoRoot, 'apps/web');
const adminDir = resolve(repoRoot, 'apps/admin');

/**
 * Environment shared by every application process in the suite.
 *
 * NODE_ENV stays "test": it is what the outbox transport refuses to run
 * without, and it is what keeps the API's session cookie non-secure over plain
 * HTTP — the API reads it at runtime, so a `Secure` cookie no browser on
 * http:// may keep is never issued in the first place.
 *
 * It does not do that for the Next apps, and used not to. `next build` folds
 * `process.env.NODE_ENV` away at compile time, so setting it here could not
 * reach them: they re-issued the API's cookie with `Secure` regardless, and a
 * WebKit browser dropped it. Chromium accepts a `Secure` cookie on loopback,
 * which is why this suite could not see that until the webkit project existed.
 * The apps now copy the flag from the API instead of guessing it, so what this
 * variable is doing here is setting the API's answer — for both of them.
 */
const sharedEnv = {
  NODE_ENV: 'test',
  // The servers run in UTC, as a container does, whatever zone the developer's
  // machine is in. Without this the suite only reproduces the server/browser
  // zone split on a CI box that happens to be in UTC — and the hydration check
  // in offer-detail-hydration.spec.ts would quietly prove nothing on a laptop
  // in Istanbul.
  TZ: 'UTC',
  DATABASE_URL: databaseUrl,
  AUTH_COOKIE_NAME: 'taktic_session',
  // No cron may fire during the run.
  //
  // Whether a job acts is a database setting a super admin owns now, and the
  // scheduler spec really does switch jobs on through the admin panel — so
  // "the flags are false" is no longer what keeps a worker away from a fixture.
  // What does is the half that stayed deployment configuration: every schedule
  // is pinned to one minute a year, so no timer these API processes register
  // can reach a running test.
  ENTITLEMENT_RENEWAL_CRON: '0 0 1 1 *',
  UNVIEWED_OFFER_REFUND_CRON: '0 0 1 1 *',
  REQUEST_EXPIRY_SCHEDULER_CRON: '0 0 1 1 *',
  REQUEST_REMINDER_SCHEDULER_CRON: '0 0 1 1 *',
  SEO_NOT_FOUND_RETENTION_CRON: '0 0 1 1 *',
  // G11-A: the stuck-notification recovery settles rows a spec may have seeded PENDING.
  NOTIFICATION_STUCK_RECOVERY_CRON: '0 0 1 1 *',
  NOTIFICATION_DELIVERY_CRON: '0 0 1 1 *',
  OPEN_REQUEST_NOTICE_CRON: '0 0 1 1 *',
  // OBS-ALERT-001: the alert evaluator, pinned like the jobs it watches.
  OPS_ALERT_CRON: '0 0 1 1 *',
  // OBS-ALERT-002: the env address the recipients screen imports and reverts
  // to (runtime.ts). Same on every runtime: they share one database, and with
  // it the routing mode.
  OPS_ALERT_EMAIL: E2E_OPS_ALERT_EMAIL,
  // The credential throttle keys on the client IP, and every actor in the suite
  // is 127.0.0.1 — at the shipped budget of 10 per minute the run would only be
  // measuring how many people it signed in. The limit itself is a configurable
  // deployment value and has its own integration test (auth-rate-limit.spec.ts);
  // raising it here changes no rule these scenarios are about.
  AUTH_RATE_LIMIT_MAX: '1000',
  AUTH_RATE_LIMIT_WINDOW_SECONDS: '60',
  // Same reasoning, for `POST /service-requests`: it keys on the client IP
  // too, and every scenario submits from 127.0.0.1, so the shipped budget of
  // 5 per 10 minutes would only be measuring how many requests the suite
  // itself opened. Its own integration test
  // (service-request-rate-limit.spec.ts) covers the shipped value.
  SERVICE_REQUEST_RATE_LIMIT_MAX: '1000',
};

/**
 * The trusted-proxy contract, switched on for the whole suite.
 *
 * The request-draft budget is five saves per client IP per ten minutes, and it
 * is not a deployment value: unlike the credential throttle above it cannot be
 * raised from the environment. Every browser in this suite reaches the web
 * server from 127.0.0.1, and the web server reaches the API from 127.0.0.1, so
 * without these two flags the entire run — every "Giriş yap" and every
 * activation link the identity-gate spec clicks — shares a single bucket of
 * five and fails from the sixth save onwards.
 *
 * Instead of raising a limit the product does not let anybody raise, the suite
 * uses the production topology as it is: a trusted edge writes the client's
 * address into X-Forwarded-For, the web server forwards the header it received
 * verbatim (WEB_TRUST_PROXY), and the API's `trust proxy` hop count picks the
 * rightmost address out of it (TRUST_PROXY=1 — one hop, the web server). Here
 * the browser plays the edge: a test that needs its own draft budget opens its
 * context with an `x-forwarded-for` header of its own, and the API keys the
 * throttle on that address. A context that sends no header is still 127.0.0.1
 * to the API, exactly as before, so no other spec changes behaviour — and the
 * forwarding path itself (`forwardedForHeaders`, `clientForwardingHeaders`) is
 * exercised by real requests rather than only by its unit test.
 *
 * Same value on every runtime, so the five stacks stay one configuration.
 */
const trustedProxyApiEnv = { TRUST_PROXY: '1' };
const trustedProxyWebEnv = { WEB_TRUST_PROXY: 'true' };

/**
 * Turnstile in its deterministic test adapter, on every stack — by default,
 * not by request.
 *
 * Nothing here names a mode. The API resolves an unset TURNSTILE_MODE from
 * the environment it runs in (NODE_ENV=test here, APP_ENVIRONMENT=local on a
 * developer's compose stack) and the web from APP_ENVIRONMENT alone, so this
 * suite exercises the exact default the local docker-compose stack boots
 * with: no secret, no site key, no byte to Cloudflare. The web app's adapter
 * mints a token of the shape the API's test verifier accepts, carries it as
 * it would carry a real one — server action argument, one request header —
 * and the API's guard, replay cache and error mapping run for real. A token
 * that never reaches the API fails the scenario the way a bot would fail it,
 * which is the point of the adapter rather than switching the gate off.
 *
 * The API's runtimes already run under NODE_ENV=test (sharedEnv); the web is
 * told it is a local stack, which is not a secret and cannot reach a real
 * widget (see turnstile.config.ts and lib/turnstile.ts for the two gates).
 */
const turnstileWebEnv = { APP_ENVIRONMENT: 'local' };

function apiServer(runtime: Runtime) {
  return {
    // The compiled entry point, so the suite exercises the same artefact CI
    // builds. `pnpm build` is chained in front of the e2e script.
    command: 'node dist/main.js',
    cwd: apiDir,
    url: `${runtime.apiUrl}/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe' as const,
    stderr: 'pipe' as const,
    env: {
      ...sharedEnv,
      ...trustedProxyApiEnv,
      API_PORT: String(runtime.ports.api),
      REQUIRE_PHONE_VERIFICATION: String(runtime.requirePhoneVerification),
      // No deployment is declared, stated rather than inherited: Playwright
      // passes the runner's own environment through, and an exported
      // APP_ENVIRONMENT would quietly change what the API allows (the
      // last-recipient guard of OBS-ALERT-002 treats "undeclared" as
      // production; admin-ops-alert-recipients.spec.ts relies on that). The
      // phone-gate runtime below declares "local" over it.
      APP_ENVIRONMENT: '',
      // The phone-verification test bypass, and only on the runtime whose
      // subject is phone verification. Every clause of its contract is set
      // here — a declared local environment, the flag, one listed number, the
      // code and a future expiry — and none of them on any other runtime, so
      // the same number and code are refused everywhere else in the suite.
      ...(runtime.requirePhoneVerification
        ? {
            APP_ENVIRONMENT: 'local',
            PHONE_VERIFICATION_TEST_BYPASS_ENABLED: 'true',
            PHONE_VERIFICATION_TEST_BYPASS_PHONES: E2E_BYPASS_PHONE_E164,
            PHONE_VERIFICATION_TEST_BYPASS_CODE: E2E_BYPASS_CODE,
            PHONE_VERIFICATION_TEST_BYPASS_EXPIRES_AT: E2E_BYPASS_EXPIRES_AT,
          }
        : {}),
      // Off for every runtime but the contact-sharing one. The API refuses to
      // boot with the flag on and no https URL and version, so a stack that
      // asks for the feature has to supply both here.
      CONTACT_SHARING_ENABLED: String(runtime.contactSharing.enabled),
      // Off for every runtime but the claim one. The API refuses to boot with
      // the flag on in production without a delivering e-mail transport; here
      // NODE_ENV is "test", so the file outbox below is what carries the link.
      PROVIDER_CLAIM_ENABLED: String(runtime.providerClaim),
      ...(runtime.contactSharing.enabled
        ? {
            CONTACT_DISCLOSURE_URL: runtime.contactSharing.disclosureUrl,
            CONTACT_DISCLOSURE_VERSION: runtime.contactSharing.disclosureVersion,
          }
        : {}),
      // Swaps the console transports for ones that record what they sent, so
      // the phone-verification test can read the code it was supposed to
      // receive and the claim test can follow the link it was supposed to get,
      // instead of scraping a log line.
      NOTIFICATION_OUTBOX_DIR: outboxDir,
      // Stated explicitly rather than inferred from the directory above: the
      // suite must never be one stray environment variable away from handing a
      // real provider a live claim link.
      EMAIL_TRANSPORT: 'file-outbox',
      WEB_ORIGIN: runtime.webUrl,
      ADMIN_ORIGIN: runtime.adminUrl,
      API_PUBLIC_URL: runtime.apiUrl,
      // ADMIN-SYSTEM-HEALTH-001: the system health screen probes this
      // runtime's own web and admin servers, as compose points it at its own.
      WEB_INTERNAL_URL: runtime.webUrl,
      ADMIN_INTERNAL_URL: runtime.adminUrl,
      // Mock for every runtime but the payments one. The sandbox provider
      // additionally needs its store, variant mapping and secrets — all
      // placeholders that only mean anything to the loopback stub — and the
      // API base url that points the adapter at it. The reader refuses that
      // override outside loopback, and refuses the sandbox provider entirely
      // under NODE_ENV=production, so no configuration here can reach Lemon
      // Squeezy.
      // Closed on every runtime but the purchase-terms one (CMP-006 PR-A),
      // which runs the TEST document set (PR-B.1). Stated rather than left
      // unset, so a developer's exported value cannot open it on a stack
      // whose specs expect the unchanged checkout.
      PURCHASE_TERMS_GATE: runtime.purchaseTermsGate,
      PAYMENT_PROVIDER: runtime.paymentProvider,
      ...(runtime.paymentProvider === 'lemon-squeezy-test'
        ? {
            LEMON_SQUEEZY_API_KEY: E2E_LEMON_API_KEY,
            LEMON_SQUEEZY_STORE_ID: E2E_LEMON_STORE_ID,
            LEMON_SQUEEZY_WEBHOOK_SECRET: E2E_LEMON_WEBHOOK_SECRET,
            LEMON_SQUEEZY_VARIANT_MAP: `${E2E_LEMON_PACKAGE_SLUG}:${E2E_LEMON_VARIANT_ID}`,
            LEMON_SQUEEZY_API_BASE_URL: lemonStubUrl,
          }
        : {}),
    },
  };
}

/**
 * The stand-in sandbox API. Started like any other server in the suite so
 * Playwright waits for its health endpoint before the first navigation.
 */
function lemonSqueezyStubServer() {
  return {
    command: 'pnpm exec tsx src/lemon-stub.ts',
    cwd: resolve(repoRoot, 'e2e'),
    url: `${lemonStubUrl}/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe' as const,
    stderr: 'pipe' as const,
    env: { ...process.env, LEMON_STUB_PORT: String(lemonStubPort) },
  };
}

/**
 * The web server that cannot run Turnstile: a staging declaration and no
 * site key, in front of the primary API. See turnstileClosedWebRuntime.
 */
function turnstileClosedWebServer() {
  const base = nextServer(turnstileClosedWebRuntime, 'web');
  return {
    ...base,
    env: {
      ...base.env,
      APP_ENVIRONMENT: 'staging',
      TURNSTILE_MODE: '',
      TURNSTILE_SITE_KEY: '',
    },
  };
}

/**
 * The web server that may be indexed: a production declaration and a public
 * origin, in front of the primary API. See seoProductionWebRuntime.
 */
function seoProductionWebServer() {
  const base = nextServer(seoProductionWebRuntime, 'web');
  return {
    ...base,
    env: {
      ...base.env,
      APP_ENVIRONMENT: 'production',
      WEB_APP_URL: SEO_PRODUCTION_ORIGIN,
      TURNSTILE_MODE: '',
      TURNSTILE_SITE_KEY: '',
    },
  };
}

function nextServer(runtime: Runtime, app: 'web' | 'admin') {
  const port = app === 'web' ? runtime.ports.web : runtime.ports.admin;

  return {
    command: `pnpm exec next start --port ${port} --hostname 127.0.0.1`,
    cwd: app === 'web' ? webDir : adminDir,
    url: app === 'web' ? runtime.webUrl : runtime.adminUrl,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe' as const,
    stderr: 'pipe' as const,
    env: {
      ...sharedEnv,
      // Server-side calls resolve API_INTERNAL_URL first, so each Next instance
      // talks to its own runtime's API even though both apps were built once.
      API_INTERNAL_URL: runtime.apiUrl,
      NEXT_PUBLIC_API_URL: runtime.apiUrl,
      // The web app reads the same flag to decide what its forms and its
      // confirmation screen say, so it has to agree with its own API.
      PROVIDER_CLAIM_ENABLED: String(runtime.providerClaim),
      // Both apps forward a client address to the API and render the
      // Turnstile test adapter: since SEC-AUTH-ABUSE-001 the admin panel's
      // sign-in and password-reset cards carry a token exactly like the web's.
      ...trustedProxyWebEnv,
      ...turnstileWebEnv,
    },
  };
}

/**
 * The WebKit project, when it has been asked for.
 *
 * Opt-in rather than always-on, and deliberately narrow. Most of this suite is
 * about server actions, pricing rules and database state — none of which differ
 * by browser engine — so running all of it twice would double the cost of every
 * pull request to re-test the same API.
 *
 * What is here instead is every flow that hands the browser a cookie, because
 * that is the one thing an engine really does decide. Chromium accepts a
 * `Secure` cookie on loopback; WebKit refuses it, and refusing it is what made
 * signing in, registering, activating a guest account and claiming a guest
 * application all appear to work and leave the person signed out on Safari. A
 * Chromium-only pass answers a different question.
 *
 *   login-screen         the sign-in screens and where they land
 *   auth-session-cookie  the cookie each auth flow leaves the browser holding
 *   provider-claim       the claim, which needs two cookies to survive at once
 *
 * And now two more, for the same reason in a different layer:
 *
 *   responsive-shell           the panel shells at phone widths
 *   account-menu-reachability  the account menu and the drawer toggle, as
 *                              controls a pointer and a keyboard can hit
 *
 * Layout is the other thing an engine really decides. The defect that spec was
 * written for was reported from an iPhone screen recording, and flexbox min-size
 * and viewport units are exactly where Chromium and WebKit have historically
 * disagreed — so a Chromium-only pass would be answering a different question
 * about the browser the report came from.
 *
 * The second one is here for a narrower reason: both account menus are a native
 * `<details>` whose `<summary>` is laid out as a flex box, and how much room
 * that summary takes — the whole subject of that spec — is a decision the engine
 * makes rather than the stylesheet. Its keyboard half is engine business too.
 *
 * And the vitrin, for the first reason rather than the second:
 *
 *   showcase-*  the public shelf and card, the provider's hub, shop, forms
 *               and card screen, and the operator's review — every vitrin spec
 *
 * The report dialog and the request form's refusal, for the overlay reason:
 *
 *   request-auto-publish   the success page a live request lands on, and the
 *                          operator's `role="switch"` behind it
 *   request-report-flow    a native `<dialog>` the provider reports from, and
 *                          the operator's `<details open>` removal form
 *   request-contact-filter a refusal that sends the form back a step, with a
 *                          `role="alert"` under the field — the construction
 *                          where WebKit's route announcer once collided
 *
 * The review flow, for both reasons at once:
 *
 *   provider-review-flow   a native `<dialog>` the provider reports from, a
 *                          radio group the customer rates with (arrow keys
 *                          are the engine's), the operator's decision forms,
 *                          and a redirect off a server action that lands the
 *                          customer on a new screen — on 320px too
 *
 * And the Turnstile gate, for the overlay reason and the cookie reason at
 * once:
 *
 *   turnstile-protection   a widget slot that draws in place on whichever
 *                          step is showing, a refusal under the field with
 *                          `role="alert"`, and the same forms as the identity
 *                          gate — driven by a page-level override the engine
 *                          has to run before the app's own script does
 *
 * And the identity gate, for the first reason again:
 *
 *   request-identity-gate  the pre-check on both request forms and the draft
 *                          that carries a form across sign-in and activation —
 *                          a flow that leaves the browser holding a draft
 *                          cookie *and* a session cookie at once, and comes
 *                          back through a full navigation to read both
 *
 * The vitrin shelf and the provider's hub are one `.vitrin-grid` of card faces
 * and the card's own page is a form inside another grid — the exact
 * construction where a track minimum quietly makes a document wider than a
 * phone — and the card screen carries a native `<details>` menu and a
 * `<dialog>`, two overlays whose sizing is the engine's. These are pages a
 * visitor meets before they have any relationship with this platform and pages
 * a provider pays to reach. A Chromium-only pass would be answering a different
 * question about them than the one an iPhone asks.
 *
 * And the purchase-terms consent, for the form reason:
 *
 *   purchase-terms-checkout  a native checkbox that unlocks a server-action
 *                            submit button, `<details>` holding the full terms
 *                            text, and an evidence row that records the user
 *                            agent the engine itself sent
 *   package-refund-request   radios hidden inside their labels, a card picker
 *                            with disabled options, and server-action forms on
 *                            both the provider's and the operator's side
 *   provider-business-registration  a select that mounts and unmounts the
 *                            number field, a useActionState reveal, and the
 *                            eligibility decision form
 *
 * And the shared admin list, for the layout and keyboard reasons at once:
 *
 *   admin-notifications-list  the Faz 2 reference list — an ⓘ disclosure
 *                             closed by Esc and by a click outside, link tabs,
 *                             a GET filter form, and a table that must scroll
 *                             in its own box on a 320px phone
 *   admin-requests-offers     the Faz 3A screens — URL tabs followed by the
 *                             browser's Back and Forward, ConfirmDialog in front
 *                             of real server actions and of the refund scan's
 *                             client call, and six screens at 320px
 *   admin-form-components     ConfirmDialog (a native modal <dialog>, Esc,
 *                             requestSubmit with a submitter) and
 *                             StickyActionBar (beforeunload, popstate before
 *                             the router, React's form reset)
 *   admin-accessibility       the Faz 4 audit: skip link, the drawer's inert
 *                             page, arrow keys in the in-page tablists, and a
 *                             URL window's focus hand-back — all engine business
 *   admin-destructive-confirmation  ADMIN-DESTRUCTIVE-CONFIRMATION-001: the R4
 *                             dialogs on a real session, a disabled status
 *                             select whose value travels in a hidden field,
 *                             and the API refusing what the screen hides
 *   admin-showcase-review-screens  the vitrin review and placement screens,
 *                             for the placement-cancel reason the browser's
 *                             own `required` check guards before the dialog
 *
 * And the helper every WebKit spec above leans on after a server action:
 *
 *   action-redirect  settleActionRedirect against the real router — a held,
 *                    an aborted and a never-answered RSC fetch, stray prefetch
 *                    and history traffic, a submit before hydration — on the
 *                    engine that drops an in-flight fetch when a goto starts
 *
 * And the activation links (TT-ACT-001), for the cookie reason and the layout
 * reason at once:
 *
 *   customer-activation-links  the way back to a half-way request, which needs
 *                              the draft cookie and a session issued a moment
 *                              earlier, and the link's own screens on a phone
 *
 * Set E2E_WEBKIT=1 (and install the browser with `pnpm e2e:install:webkit`) to
 * add it. Unset, the run is exactly the Chromium suite it was before, which is
 * what keeps the existing CI job's browser download and wall clock unchanged;
 * WebKit gets its own job instead.
 */
function webkitProject() {
  if (process.env.E2E_WEBKIT !== '1') {
    return [];
  }

  return [
    {
      name: 'webkit',
      testMatch:
        /(action-redirect|login-screen|stale-auth-forms|admin-password-reset|auth-session-cookie|admin-shell|admin-accessibility|admin-dashboard-metrics|admin-route-scan|admin-notifications-list|admin-requests-offers|admin-unanswered-requests|admin-people-support-screens|admin-cross-domain-projection|admin-finance-package-screens|admin-form-components|admin-rbac-permissions|admin-destructive-confirmation(?:-paket-a)?|admin-paket-b-confirmation|admin-lifecycle-confirmation|admin-showcase-review-screens|provider-claim|responsive-shell|mobile-public-shell|landing-steps|form-hydration|form-native-submit|account-menu-reachability|request-identity-gate|request-auto-publish|request-report-flow|request-contact-filter|request-success-screen|request-date-range|request-provider-choice|offer-experience|offer-view-impressions|provider-review-flow|turnstile-protection|landing-publish-copy|customer-request-content|customer-request-reach|admin-customer-verification|admin-campaign-drafts|admin-campaign-channel|admin-campaign-lifecycle|admin-campaign-operations|admin-campaign-engine-toggle|admin-campaign-settings-screens|admin-catalog-screens|admin-system-screens|admin-system-health|admin-ops-alert-recipients|admin-action-audit|admin-backend-truth-002|provider-promo-credits|customer-activation-links|customer-activation-proof|provider-contact-proof|purchase-terms-checkout|package-refund-request|provider-package-purchase-detail|provider-business-registration|service-issue|service-incident-adjudication|match-review-recovery|remote-hybrid-matching|showcase-[a-z-]+)\.spec\.ts/,
      use: { ...devices['Desktop Safari'] },
    },
  ];
}

export default defineConfig({
  testDir: './tests',
  outputDir: resolve(artifactsDir, 'test-results'),
  globalTeardown: './src/global-teardown.ts',

  /**
   * Serial, single worker, on purpose.
   *
   * Every actor drives the real API against one shared database, and several
   * checks are about global state — "no refund transaction exists at all",
   * "this provider's matching list holds exactly one request". Fixtures are
   * uniquely named so parallelism is reachable later, but correctness comes
   * first and the whole suite still runs in a couple of minutes.
   */
  fullyParallel: false,
  workers: 1,

  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: [
    ['list'],
    ['html', { outputFolder: resolve(artifactsDir, 'report'), open: 'never' }],
    // CI-PERF-001: a CI shard also writes machine-readable results, which the
    // shard coverage job reads to prove every test ran exactly once.
    ...(process.env.E2E_REPORT_DIR
      ? ([
          ['json', { outputFile: resolve(process.env.E2E_REPORT_DIR, 'results.json') }],
          ['junit', { outputFile: resolve(process.env.E2E_REPORT_DIR, 'junit.xml') }],
        ] as const)
      : []),
  ],

  timeout: 90_000,
  expect: { timeout: 15_000 },

  use: {
    // No baseURL: a test that meant to visit the phone-gate runtime and
    // accidentally hit the primary one would be a silent false pass, so every
    // navigation names its runtime explicitly.
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    ...webkitProject(),
  ],

  webServer: [
    apiServer(primaryRuntime),
    nextServer(primaryRuntime, 'web'),
    nextServer(primaryRuntime, 'admin'),
    apiServer(phoneGateRuntime),
    nextServer(phoneGateRuntime, 'web'),
    nextServer(phoneGateRuntime, 'admin'),
    apiServer(contactSharingRuntime),
    nextServer(contactSharingRuntime, 'web'),
    nextServer(contactSharingRuntime, 'admin'),
    apiServer(providerClaimRuntime),
    nextServer(providerClaimRuntime, 'web'),
    nextServer(providerClaimRuntime, 'admin'),
    lemonSqueezyStubServer(),
    apiServer(lemonSqueezyRuntime),
    nextServer(lemonSqueezyRuntime, 'web'),
    nextServer(lemonSqueezyRuntime, 'admin'),
    apiServer(purchaseTermsRuntime),
    nextServer(purchaseTermsRuntime, 'web'),
    // CMP-006 PR-B: the refund queue is an operator screen, and it only has
    // anything on it where the purchase-terms gate is open.
    nextServer(purchaseTermsRuntime, 'admin'),
    turnstileClosedWebServer(),
    seoProductionWebServer(),
  ],
});
