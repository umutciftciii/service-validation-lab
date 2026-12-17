# Changelog

All notable changes to Taktick are recorded here. Versions follow
[Semantic Versioning](https://semver.org/); the policy and the release steps
are in [docs/release.md](docs/release.md).

## Unreleased

### Security

- U-01: a customer's address note reaches only the provider whose offer was
  accepted, through the contact-sharing reveal. Before an offer, eligible
  providers see city, district, neighbourhood and that a note exists. The
  disclosure page says the same and moves to `taktic-2026-12-v2`, so an open
  request accepted under v1 asks its customer once more; a match made under v1
  keeps the note closed. A deployment with its own disclosure text must state
  this too.
- U-07: "Çıkış yap" in the session-expiry warning (web and admin) ends the
  session on the server; it used to leave the screen with the cookie still valid.
- A-01: switching a customer or staff account off, or back on, ends all of its
  sessions, so an old cookie cannot return with a reactivated account.

### Added

- N-02: a match in trouble always has a way forward. While service issue
  reporting is off, or the offer carries no promised days, the request page
  links to support with the subject already written; a decided incident does the
  same for the business. The incident screen in admin links to the messages sent
  about the request. The six reasons are tested from the report through the
  answer to the decision, with every notice. The switch itself stays off until
  a person turns it on (`docs/ops/rel-002-runbook.md` §4).
- N-01: a message left unread for half an hour sends its reader one e-mail with
  a link to the conversation. It never quotes the message, the same unread
  streak is written about once, and a conversation sends at most one every four
  hours. The `notification-delivery` job writes it.
- N-03: a business that becomes eligible after a request was published is told
  about it. The hourly `open-request-notice` job (`OPEN_REQUEST_NOTICE_CRON`)
  uses the publication notice's own key, so nobody is told twice, writes only
  between 09:00 and 21:00 Istanbul time and at most three a day per business.
- F4: delivery reports from Resend. `POST /notifications/resend/webhook` checks
  the Svix signature with `RESEND_WEBHOOK_SECRET` (unset: the endpoint is 404
  and sending is unchanged) and records delivered, delayed, failed, suppressed,
  bounced and complained, each event once and without the address or the body.
  Migration `20261219090000_notification_delivery_events` adds
  `NotificationDeliveryEvent` and two columns on `NotificationLog`. The admin
  list filters by the report and the detail shows every one.
- F5: customer, provider, staff, request and support ticket screens link to
  their "Bildirim geçmişi" for `NOTIFICATION_LOGS_READ` and warn when an e-mail
  did not arrive. Every template has a Turkish name and says who it is for.
- U-11: the panels' top bar works. Both panels get a search page
  (`/requests/ara`, `/providers/[id]/ara`) over what the account can already
  open, and the bell opens a list of what is waiting, with no badge when nothing
  is. Package purchases filter by status, day and text and download the same
  rows as CSV. The catalogue narrows to on-site or remote services. Controls
  that led nowhere are gone: the city select on the catalogue, the invoice
  button on a purchase and the footer's legal links without a page.
- U-12, T-05: every web page has one `<main>`, a skip link, its own title and one
  `<h1>`; text contrast is at least 4.5:1 and links inside a sentence are
  underlined. Menus close with Escape, the phone drawer is a dialog that holds
  focus, the category search is a combobox a screen reader follows, and wide
  tables scroll from the keyboard. `web-accessibility.spec.ts` runs axe over
  the public, customer and provider screens on a desktop and a phone, and sends
  a request and an offer with the keyboard alone, on every CI run.
- A-02: request approval, refusal, completion and cancellation, purchases closed
  by hand, question, condition and routing changes and a provider's services
  now record who made them, in the same transaction, and show it on the
  record's history. Migration `20261218090000_record_audit_log` adds the
  append-only `RecordAuditLog` table and two nullable columns on
  `CatalogAuditLog`; earlier changes are not backfilled. New reads:
  `GET /service-requests/:id/history`, `GET /package-purchases/:id/history`,
  `GET /providers/:id/change-history`.
- A-06: the admin overview counts every decision queue: service incidents,
  package refunds, held purchase credits, promotion reviews, reported reviews
  and new contact messages join the first five. Each number is the size of the
  list it opens and is shown only to a role that may open it.
- A-07: staff with `PROVIDERS_WRITE` correct a provider's contact and business
  details at `/providers/[id]/edit` (`PATCH /providers/:id/details`). Services,
  service areas and the business registration are untouched, a claimed
  application's e-mail stays frozen, and every change is recorded.
- M-05: a conversation longer than 50 messages loads its older ones on demand,
  in order, without moving the message being read.
- M-07: every request status has a tab on "Taleplerim", with its count; refused,
  cancelled and expired requests are under "Kapanan".
- M-08: an unverified customer asks for the verification link again from the
  profile, which shows how long is left until the next one may be sent.
  `POST /auth/email-verification/resend` also answers `sent`, and
  `GET /account/profile` carries `emailVerificationResendAt`.
- H-10: a signed-in provider changes their password from the profile screen,
  under the same rules as a customer; every other session is closed.
- U-09: `/iletisim`, a contact page that needs no account, linked from the
  login and password-reset screens and the footer. Messages are protected by
  Turnstile and a limit of five per address in ten minutes, are kept in the
  database, and wait under "İletişim mesajları" in the panel, where staff with
  `SUPPORT_WRITE` mark them answered (who and when is recorded). The support
  mailbox is told the topic only; nothing is mailed to the unproven address.
  Migration `20261217230000_contact_messages`: two new tables.
- U-14: `/yardim`, with one help page for customers and one for providers. The
  refund window and the publishing rule on them follow the operations settings.
- M-06, H-05: "Hizmet tamamlandı" asks for a confirmation first, and a second
  attempt is told the job is already marked done. The provider who won it is
  mailed once and sees the completion date on the offer and in the offer list.
- D3, H-04, M-02: a refusal names a standard reason chosen from a list
  (`packages/shared/rejection-reasons.json`), with the next step, in the e-mail
  and on the panel; what an operator writes stays on the admin screens. The
  status endpoints now require `rejectionCode`. A refused request mails its
  customer (`request-rejected`). A refused provider corrects the application
  and sends it back for review; the refusal stays in the status history.
  Migration: nullable `rejectionCode` on three tables; older refusals show no
  reason.
- H-03: the provider application, invited application and profile forms keep
  everything entered when a submission is refused, and say what is wrong under
  the field.
- ADMIN-MFA-001: every staff sign-in asks for a code from an authenticator
  app after the password, and the first one sets the app up with ten
  single-use recovery codes, after a code mailed to the account.
  A new staff password is now 12–128 characters without a guessable word;
  the 20-character and 10-distinct-character rules of ADMIN-AUTH-002 end. A staff session without the code is signed out
  everywhere. "Hesap güvenliği" starts over with a new phone, a super admin
  can reset a colleague, and `staff-authenticator:reset` does it on the host.
  Migration; no new environment variable. See
  `docs/security/admin-mfa-001.md`.
- `archive-images.sh`: keeps the running and the newest rollback image set in
  Docker on the staging host and the older ones, verified, on the external
  disk. Dry run unless `--apply` is given.
- WP-1a (staging log loss, 2026-12-04 incident P0): `smoke.sh` counts the
  lines `taktic-api` wrote in the last 10 minutes and never keeps or prints
  their content. Lines in the window: ok; none in the window but some since
  the container started: WARN (an idle API with its jobs off is quiet);
  none at all or an unreadable log: FAIL. Fake-docker tests cover each case.

### Changed

- TT-ACT-001 PR-2 (Board 2026-12-12): the guest receipt shows the activation
  as the next step and links to the activation resend page, not to
  registration; the registration screen's ACTIVATION_REQUIRED notice and its
  "already registered" answer say what to do next (sign in, reset, request
  the activation link). Board rule 3 (no request without an account) is
  pinned by an API test. The product name is spelled TakTick in every
  user-facing text (web, admin, e-mail subjects and bodies, the default
  sender name); technical identifiers and domains are unchanged, and the
  purchase-terms documents keep their published wording until a new
  version is issued.

### Fixed

- A-04: the refund scan, offer refund and offer status, package purchase and
  question forms say why they were refused in Turkish, on the screen they were
  sent from. No raw JSON and no error page for a refusal. A closed staff
  account is told so after the right password.
- A-05: question options are written one per line instead of as JSON. A wrong
  line is named under the field and everything typed stays in the form.
- U-13: signing in to a closed account with its own password says the account
  is closed and links to the contact page. A wrong password still gets the one
  neutral answer, so nobody learns an account's state by guessing.
- M-04: "Son mesajınız okundu" appears only to somebody who has written a
  message, and only once the other side opened the conversation after it.
- M-09: a refused request, routing answer, offer decision or cancellation says
  what was wrong in Turkish. An English or technical message from the API is
  never shown; a cancellation refused because the request changed no longer
  claims it was already closed.
- H-09: the button on a public business profile reads "Genel talep oluştur",
  and says the request is not sent to that business alone.
- H-11: a list on the provider panel that could not be read says so and offers
  a retry instead of showing "henüz talep yok".
- A-03: an operator closing a package purchase in the moment its payment
  arrives can no longer turn a paid purchase into a cancelled one. The check
  and the write are one serializable transaction, only a PENDING purchase
  moves, and the operator who lost reads so on the page. A hosted checkout
  that fails to open marks only a PENDING purchase FAILED.
- U-05: the seven founding categories, their questions and their options read
  as proper Turkish. The migration corrects only text that is still exactly the
  seeded one; slugs, question keys and option keys do not change.
- U-06: the public category search sets case and Turkish letters aside, matches
  endings and half words, and knows common words for a job ("musluk", "avize",
  "boyacı"). "Popüler aramalar" lists only searches that find something.
- U-08, U-10: the home and category pages no longer promise a review that
  instant publish skips, or that every request reaches a provider. The figures
  on the home page are the real category count and the refund window in force;
  "Kalite skoru %100" and the fixed "14 gün" are gone.
- M-01: photo questions are off the public forms and cannot be created until
  an upload exists; a required one no longer blocks a request.
- H-06: a live offer says contact details and messages open on acceptance; the
  "henüz aktif değildir" note is gone.
- H-07: where no purchase can be opened (production without a payment
  provider) the credit, package and vitrin screens say sales are closed instead
  of offering a test payment. `GET /payments/mode` carries `checkoutAvailable`.
- H-01: the provider's offer form asks the API what would pay for the offer
  (quota, unlimited period or credit) and opens accordingly. A provider with
  quota and no credit can offer; the form used to look at the balance only.
- H-02: when a request's time runs out, its undecided offers become EXPIRED in
  the same transaction and leave the "Bekleyen" list and counter. The migration
  closes the ones already left behind. Credits are untouched: the unviewed-offer
  refund still pays an unread one once.
- M-03: accepting or rejecting on a request that ran out of time answers 409
  with its own code (`OFFER_EXPIRED`, `REQUEST_EXPIRED`) and a Turkish message;
  it used to say another offer had been accepted. The buttons are gone there.
- FORM-HYDRATION-003: what is typed, chosen or ticked before a page's
  scripts arrive is kept on every web and admin form. React reset a prefilled
  text area to its stored text while hydrating it, and fields whose value
  lives in state went empty at the next render (credit operations, support
  tickets and others). The Next patch covers the first, one step in both root
  layouts the second.
- FORM-HYDRATION-002 (#232): a script arriving while React hydrated made
  Next 15.5's React report a false mismatch (#418) and redraw the page,
  losing typed text. `patches/next@15.5.18.patch` carries React's later
  correction.
- DRAFT-LIMIT-001 (#236): when the draft limit is reached, the request form
  says so and offers "Tekrar dene"; the saved draft is untouched.
- CI-002: the CI PostgreSQL services cap the WAL (`max_wal_size=256MB`,
  `checkpoint_timeout=30s`), as `pnpm test:api` already did. With the 1 GiB
  default the WAL outgrew the 2 GiB tmpfs on API shard 1 once the suite grew,
  and PostgreSQL PANICked on "No space left on device"; every spec after that
  failed on a server in recovery.
- CI-001: the API test job pins Prisma's pool (`connection_limit=5`) instead
  of inheriting 2 x physical cores + 1 from the runner. The 2026-11-29
  ubuntu-26.04 runner image reports one physical core, so the pool fell to 3
  and the row-lock race specs (status-transition-guards, campaign-engine
  limits) starved, failing every API shard 1 deterministically. CI only; no
  application code, no migration.

### Added

- TT-ACT-001 PR-1: mailed customer-activation links have a 5-minute cooldown
  and a budget of 5 delivered mails per 24 h; inside the cooldown no second
  mail goes out and the live link stays valid, and a FAILED send holds
  neither. The sign-in screen offers "Hesabımı etkinleştir" and, after a
  refused sign-in, a neutral hint; `/login/aktivasyon` posts to the new
  session-less `POST /auth/activation/resend` (throttle + Turnstile action
  `activation-resend`), which always answers the same 202. Registration 409s
  and every activation trigger write one key=value log line without personal
  data. The operator's link is unchanged. No migration, no new env.
- ADMIN-SYSTEM-HEALTH-002: the "Sistem sağlığı" overall state is DOWN only
  when a core service (API, PostgreSQL, web, admin) is; scheduled jobs and
  e-mail lift it to DEGRADED at most, while their own rows keep their real
  state, reason and missed-tick count. Jobs read "Başarısız", "Gecikmiş" or
  "Kapalı", the screen names the deployment (`environment` from
  APP_ENVIRONMENT: Yerel / Staging / Production / Belirtilmemiş), and on a
  local machine late jobs carry a note that a sleeping laptop misses ticks.
  UNKNOWN and RBAC unchanged; no migration, no new env.
- ADMIN-SYSTEM-HEALTH-001 (Faz 1): admin "Sistem sağlığı" screen
  (`/system-health`, `GET /system-health`), read-only, refreshed every 60 s
  and by hand. Shows PostgreSQL (the readiness probe), web and admin (internal
  network probes of `/robots.txt` and `/login`, 1.5 s, expected 200 only —
  explicitly not external uptime), the API as the panel's server reached it,
  every recorded scheduler's last run, last success, 24 h counts and overdue
  ticks, and e-mail SENT / FAILED / PENDING counts with recent failures. States
  are HEALTHY / DEGRADED / DOWN / UNKNOWN; nothing unmeasured is HEALTHY.
  OPERATIONS_SETTINGS_READ opens it; the e-mail block is present only with
  NOTIFICATION_LOGS_READ. No migration and no new permission; the API service
  receives two fixed compose values, `WEB_INTERNAL_URL=http://web:3000` and
  `ADMIN_INTERNAL_URL=http://admin:3002` (unset = UNKNOWN).

- SEC-AUTH-ABUSE-001 (closes PRE-PAYMENT-READINESS-001 SEC-01): Turnstile is
  enforced by the API on sign-in, both registrations, the password-reset
  request and the verification-mail resend, for the web app and the admin
  panel alike (same endpoints, same rules; no CAPTCHA-less alternative).
  Failed sign-ins are counted in PostgreSQL across processes in three scopes —
  address (50 / 15 min), address+e-mail (5 / 15 min), e-mail (10 / 15 min) —
  each locking for 15 minutes, atomically and race-safe; an unknown e-mail is
  counted and locked exactly like a known one, wrong-password answers are one
  neutral `INVALID_CREDENTIALS`, and an inactive account is only reported to
  somebody who knows its password. A completed password reset, or the
  `auth-lock:clear` operator script, lifts an e-mail's lock. One additive
  migration (`AuthAttemptCounter`); no new environment variable name — the
  admin service now receives `APP_ENVIRONMENT`, `TURNSTILE_MODE`,
  `TURNSTILE_SITE_KEY` and `WEB_TRUST_PROXY`, and the deploy preflight fails a
  missing admin site key, an admin or web hostname absent from
  `TURNSTILE_EXPECTED_HOSTNAMES`, or an untrusted proxy chain. See
  `docs/security/sec-auth-abuse-001.md` for the manual Cloudflare step.

- OBS-READY-001: `GET /health/ready` — 200 with the database state and the
  applied migration count while PostgreSQL answers, 503 (`unreachable` /
  `timeout`, 2 s budget) while it does not, never anything about the
  connection. `GET /health` stays the database-independent liveness answer.
  The API image's healthcheck and `smoke.sh` use readiness; an outage marks
  the container unhealthy and restarts nothing, and the same process is ready
  again once the database is back (CI rehearses it on the real image). Every
  compose service of both stacks rotates its logs (json-file, 10m × 5), and
  the compose audit refuses a service without bounded logs. No migration, no
  new environment variable.

- ADMIN-AUTH-001: "Şifremi Unuttum" on the admin sign-in card. Two new
  signed-out panel screens (`/sifre-unuttum`, `/sifre-sifirla`) on the existing
  `/auth/password-reset` API flow — 30-minute single-use hashed token, three
  links per account per hour, every session revoked on success, first staff
  reset records `emailVerifiedAt`. A staff (ADMIN / SUPER_ADMIN) account's
  reset link now lands on the admin panel (`ADMIN_APP_URL`) instead of the web
  app, whichever form asked; the request answer is unchanged for every
  address. No migration, no new environment variable.

- MATCH-001: category delivery model (`ON_SITE` / `REMOTE` / `HYBRID`) and
  location-independent remote matching. A request snapshots its delivery mode
  at creation (HYBRID: the customer chooses); REMOTE requests reach every
  eligible provider of the category regardless of service areas — discovery,
  detail, offer and the publish fan-out share one location rule, and every
  other guard (approval, category, round, exclusion, credit, schedule) is
  unchanged. Existing categories and requests stay ON_SITE; a later category
  change never moves an existing request (database-enforced). Admin category
  form, request forms, vitrin leads, provider area settings and request screens
  show the mode. Migration 99 → 100; rollback only before the feature is used.
  See `docs/match-001-delivery-model.md`.

- CAMPAIGN-ENTITLEMENT-001: bounded vitrin offer allowances. Each vitrin
  placement now carries 3 free direct-lead offers (`OfferAllowanceGrant`,
  one per placement, granted in the placement's birth transaction); each free
  answer writes an append-only `OfferAllowanceUsage` row (no ledger row, no
  balance movement) and is never given back. After the three, answers cost
  the category's credits like any paid offer — still marking the lead
  ANSWERED. Resolver order: category-unlimited → vitrin allowance → monthly
  quota → credits. The direct-lead offer form previews the effective cost
  (`GET /providers/:id/requests/:requestId/offer-cost`) and sends it as
  `expectedCreditCost`; a changed cost is a 409 `CREDIT_COST_CHANGED`, never a
  silent charge. Admin placement and offer details show quota, usage and
  subsidy. Migration 100 → 101 backfills grants for live placements as
  `legacy free offers + 3`; historical zero-credit offers are untouched.
  Rollback only while no usage exists. See
  `docs/campaign-entitlement-001-offer-allowance.md`.

- SHOWCASE-ALLOWANCE-001: per-package free vitrin offer count. Vitrin packages
  get an operator-managed `freeOfferCount` (1–50, default 3 — every existing
  package keeps 3). The count is snapshotted along the sale (checkout purchase
  → right / placement → the placement's grant `quotaTotal`), so editing a
  package changes the next checkout only; a pending checkout opened under the
  old count is not continued under the new one, and a checkout that sends the
  count it showed (`expectedFreeOfferCount`) is refused with 409
  `SHOWCASE_PACKAGE_FREE_OFFERS_CHANGED` if it moved. Admin package list,
  create/edit (a commercial change behind the confirmation dialog), detail,
  history, placement and review screens show it; the provider's package
  picker, payment result, card status, new-card right picker and lead screens
  show the package's / run's own count instead of a fixed 3. Consumption
  order, the ledger and refunds are unchanged. Migration 101 → 102 (additive;
  existing vitrin purchases backfilled to 3). Consistency check:
  `scripts/ops/showcase-allowance-001-consistency.sql`. See
  `docs/showcase-allowance-001-package-free-offers.md`.

- SHOWCASE-ALLOWANCE-003: a vitrin package can carry no free offer
  (`freeOfferCount` 0–50, default still 3). A run sold with 0 is born without
  an `OfferAllowanceGrant` (the grant's positive-quota CHECK is unchanged), so
  every offer on its leads goes through the normal resolver and is charged the
  category's credits. 0 travels the existing snapshot chain, so purchases,
  rights, runs, grants and usages sold before an edit keep what they were
  sold. Admin and provider screens say "Ücretsiz teklif hakkı yok"; the
  provider lead and publication responses carry the run's sold count
  (`freeOfferCount`, `liveFreeOfferCount`). Migration 102 → 103 (constraint
  widening only, no row written). The CAMPAIGN-ENTITLEMENT-001 consistency
  check no longer flags a live zero run as missing its grant, and the
  SHOWCASE-ALLOWANCE-001 check flags a zero run that has one. See
  `docs/showcase-allowance-003-zero-free-offers.md`.

### Changed

- SERVICE-AREA-001: a new ON_SITE request names its neighbourhood. The
  request and vitrin lead forms mark the field required for an on-site job (a
  HYBRID one once the customer chose on site; REMOTE is never asked); while the
  list is loading or failed to load the form cannot be sent and offers "Tekrar
  dene", and a "Mahallem listede yok" note tells the customer not to pick a
  nearby neighbourhood and where to ask instead. `createServiceRequest` refuses
  an on-site request without one with `400 REQUEST_NEIGHBORHOOD_REQUIRED`
  (`field: neighborhood`); the vitrin lead asks it before the shelf check. The
  one controlled exception: a district whose shipped list has no neighbourhood
  (none today) is accepted district-wide and logged. Only creation asks the
  rule — approval, publish, a reopened round and every provider surface read
  the stored row, so legacy requests without a neighbourhood keep B-02's
  district-wide matching. Provider service-area semantics are unchanged. No
  migration, no new environment variable.

- ADMIN-AUTH-002: staff password policy. A new password for an ADMIN or
  SUPER_ADMIN account — accepted invite, completed reset link, or
  `POST /account/password` — must be 20–128 characters, hold at least 10
  distinct characters and contain no guessable word (`admin`, `password`,
  `123456`, …); refused with `400 { code: "STAFF_PASSWORD_POLICY", rules }`
  and the shared Turkish sentence. One table
  (`packages/shared/staff-password-policy.json`) is read by the API, the panel's
  live criteria and error messages, and the bootstrap rule (which adds its
  generator checks on top). CUSTOMER / PROVIDER policy is unchanged (8–128).
  Existing staff passwords keep signing in; the rule applies when one is
  replaced. No migration, no new environment variable.

- CAMPAIGN-ENTITLEMENT-001: answering a direct vitrin lead is no longer
  unconditionally free (`SHOWCASE_PLACEMENT ⇒ creditCost 0` removed); the
  direct-lead identity is read from the request's gate rather than from what
  paid, and a paid direct answer carries the ordinary unviewed-offer refund
  policy. `expectedCreditCost` accepts 0.
- MOBILE-UX-HARDENING-001: public and auth mobile layouts. Auth screens
  (login, register, verification, recovery, reset) put the form or result
  first and the "TakTick hesabı" poster after it as a compact band — form-first
  DOM order, desktop two columns unchanged via grid placement. The public
  header stays one row below 900px with its links behind a "Menü" disclosure
  (Escape, outside click, focus return); the footer folds its link groups below
  640px while the legal links stay visible; the request form's step tabs share
  one row and its back/next buttons sit side by side. No business logic, API or
  migration change. See `docs/mobile-ux-hardening-001.md`.
- STAGING-UAT-001 B-04: a refused marketplace offer submit keeps what the
  provider typed. The form used to come back empty after any `?offerError=`
  redirect (a date check, a price change), so fixing one date meant retyping
  price, dates, message and notes. The typed fields are copied into the tab's
  own `sessionStorage` on submit and written back only when the page says the
  submit was refused; any other visit drops the copy, and so does the screen
  once the offer exists. Never in the URL; the displayed credit cost
  (`expectedCreditCost`) is never restored, so a price change still shows the
  new price. No API, credit or migration change.

### Fixed

- RELEASE-GAP-001 G-02 (security): the mock card form no longer opens or
  settles a purchase on production. `mock` is the only payment provider a
  production boot accepts, and `POST …/package-purchases/:id/mock-pay` only
  checked the provider, so a provider could mark their own credit or vitrin
  purchase paid and receive credits or a vitrin right without paying. The mock
  form now follows the sandbox rule (`isSandboxIntegrationPermitted`): never on
  `APP_ENVIRONMENT=production`, always on staging, on a local or undeclared
  stack only outside `NODE_ENV=production`. Where it may not run, `mock-pay`
  answers `404 MOCK_PAYMENT_UNAVAILABLE` before reading the purchase, and the
  credit checkout, the legacy package-purchase route and the vitrin checkout
  answer `409 MOCK_PAYMENT_UNAVAILABLE` before writing anything (no purchase,
  no terms acceptance, no reused pending checkout). Staging, local and the test
  suite behave as before. No migration, no new environment variable.
- STAGING-UAT-001 B-02 (P1): a request that names no neighbourhood now reaches
  the neighbourhood-scoped providers of its district. `matchesProviderArea`
  refused that pair (a rule set on purpose in 4ca7ad76), so a district-wide
  request in a district whose providers had all chosen single neighbourhoods
  was published to nobody while the customer was told it was live. A
  district-wide request is now matched by every province-, district- and
  neighbourhood-scoped area of that province and district — discovery list,
  detail, offer authority and the publish fan-out alike, since they share the
  one predicate. Nothing wider: province and district still compare exactly,
  a request that names a neighbourhood still matches only that neighbourhood,
  REMOTE requests are unchanged, and `areaCovers` (the profile and vitrin
  containment test) is not widened. Providers see "Mahalle belirtilmedi ·
  <ilçe> geneli" on the list and detail, the `request-available` mail carries
  the same notice (never the neighbourhood itself), and the profile service
  area forms explain the rule. Already-published requests appear in lists but
  are not mailed retroactively. No migration, no new environment variable.

- STAGING-UAT-001 B3 (P1): opening an e-mail verification link no longer
  spends it. `/e-posta-dogrula` used to confirm on page load, so any GET — a
  mail security scanner (Safe Links and the like), a link preview, a prefetch —
  verified the account and left the person who clicked next with "Bağlantı
  geçersiz veya süresi dolmuş". The page now only reads the link
  (`GET /auth/email-verification`) and shows an "E-postamı doğrula" button that
  posts to a fixed route handler (`/e-posta-dogrula/submit`), which spends it
  and lands on a result screen carrying a result word, never the token — the
  split activation, claim and reset already used. Refusals are still `400` and
  now carry `code` (`EMAIL_VERIFICATION_INVALID` / `_EXPIRED` /
  `_ALREADY_VERIFIED`); a spent or expired link of an account verified at that
  address reads as "E-postanız zaten doğrulanmış", while an unknown link, a
  replaced link, a deactivated account or a changed address stays a bare
  INVALID. The read answer no longer echoes the address. Each answer is logged
  as one line without token, account or address. Signed-in readers no longer
  see the sign-in / sign-up tabs there (D0/G2). The `EMAIL_VERIFIED` campaign
  fact is still written once, by the confirm POST only. No migration, no new
  environment variable.
- RELEASE-GAP-001 G-07 (UAT B-07): a refused offer submit is a sentence, not
  the error page. The marketplace offer action used to rethrow everything but
  the pricing and schedule codes, so a stale tab (request closed or matched →
  `404`), a closed round (`409 OFFER_ROUND_CLOSED`, `PROVIDER_EXCLUDED`), a
  second offer, a short balance (`402`) and a refused body (`400`) all reached
  the error boundary. Each now lands with "Teklif gönderilmedi, kredi
  düşülmedi." and the reason: on the request list when the request is gone
  (its own page would answer 404), on the form otherwise. Any other `409` reads
  as "the request changed, reload"; `5xx`, `401` and `403` still reach the
  error boundary. The API's duplicate-offer `409` now carries
  `code: OFFER_ALREADY_SUBMITTED` (status and message unchanged). No credit or
  offer rule changed, no migration, no new environment variable.

## 0.2.0 - 2026-10-12

Match rounds and service assurance (REL-002 Faz 1–5). A request is now matched
in rounds; a customer whose provider did not deliver can close that match and
reopen the request without that provider; staff adjudicate the incident and
recover requests whose automatic rounds ran out. The customer-facing service
issue report ships **off** and is enabled separately after deploy.

### Highlights

- Match rounds: every request has numbered rounds; offers, contact reveals,
  threads, notifications, schedulers and reviews belong to a round.
- Customer service-issue reporting (behind
  `serviceIssueReportingEnabled`): the failed match round closes as `FAILED`,
  a provider incident is recorded and the provider is permanently excluded
  from that request.
- Automatic reopen into Round 2 and Round 3; after a third failure the request
  goes to `MATCH_REVIEW` instead of a Round 4.
- Staff recovery: a SUPER_ADMIN opens Round 4, 5, … from `MATCH_REVIEW` with a
  mandatory internal note; no hard cap.
- Incident handling: the failed provider answers once; staff adjudicate
  (`CONFIRMED` / `DISMISSED`) with a rationale; only a SUPER_ADMIN corrects a
  decision, as an append-only correction.
- Provider reliability review, computed from effective `CONFIRMED` incidents
  of the last 90 days (2 = warning, 3+ = admin review); no automatic sanction.
- Offers require an estimated start and completion day.
- Conversations of an ended match stay readable, read-only.
- Admin: per-request round timeline („Eşleşme turları"), `MATCH_REVIEW` queue
  and dashboard counter, incident and reliability queues.
- Credit: the failed provider's offer credit is never refunded.

### Provider / customer impact

- Providers must give `estimatedStartDate` and `estimatedCompletionDate` on
  every new offer (marketplace and vitrin lead forms enforce it).
- A provider excluded after a failed match no longer sees or can offer on that
  request in any round; it reads its own incidents (masked) and may answer
  once. Decisions are told to the provider as an outcome only, never the
  rationale; nothing is shown on public profiles or to customers.
- Customers (once the flag is on) see a „Hizmetle ilgili sorun bildir" action
  after the promised days, earlier matches on the request page, and notices
  for a recorded issue, reopening, match review and a manual reopening (never
  the staff note).
- Ended conversations (completed, cancelled, failed) are read-only for both
  participants instead of `403`.

### Admin / ops impact

- New permissions: `SERVICE_ISSUE_SETTING_WRITE`, `SERVICE_INCIDENTS_READ`,
  `SERVICE_INCIDENTS_ADJUDICATE`, `PROVIDER_RELIABILITY_READ`,
  `PROVIDER_RELIABILITY_MANAGE`; reserved for SUPER_ADMIN (no role may carry
  them): `SERVICE_INCIDENTS_CORRECT`, `MATCH_REVIEW_OPEN_ROUND`.
- New request status `MATCH_REVIEW` (list filter, queue, dashboard
  `matchReviewRequests`).
- Read-only ops checks: `scripts/ops/rel-002-preflight.sql`,
  `scripts/ops/rel-002-round-consistency.sql` (checks 1–14, 0 rows =
  consistent); `rel002_event` log lines (ids and enums only).
- Procedures: [docs/ops/rel-002-runbook.md](docs/ops/rel-002-runbook.md).

### Breaking API changes

1. `POST` offer creation requires `estimatedStartDate` and
   `estimatedCompletionDate` (`YYYY-MM-DD`, Istanbul calendar days).
2. A client that omits or sends invalid dates gets `400`
   (`OFFER_SCHEDULE_REQUIRED`, `OFFER_SCHEDULE_INVALID`, `OFFER_START_IN_PAST`,
   `OFFER_END_BEFORE_START`, `OFFER_SCHEDULE_TOO_FAR`).
3. Accept, shortlist, reject and withdraw on an offer of a closed or earlier
   round answer `409 OFFER_ROUND_CLOSED`.
4. Threads of a completed, cancelled or failed match are read-only: reads
   return `mode: READ_ONLY` and a `closedReason`; send and mark-read answer
   `403 THREAD_READ_ONLY`.
5. The service issue feature is **off** after deploy
   (`OperationsSettings.serviceIssueReportingEnabled = false`;
   `POST /service-requests/:id/service-issue` answers `404` while off) and is
   enabled separately.

### Feature flag

`serviceIssueReportingEnabled` defaults to `false` and stays off through the
deploy. Enable it only once the deploy is stable, with separate approval and in
a controlled environment first (runbook §4). Turning it off again hides the
report and keeps every round, incident, exclusion and the `MATCH_REVIEW`
recovery working.

### Migrations and deploy

- Five new migrations (M1–M5); **99** in total.
- Schema first (`migrate deploy`), then API, web and admin **in one
  coordinated release** — the new code does not run on the old schema, and the
  web offer form and the API's date rule depend on each other.
- After deploy: preflight and consistency checks 0, flag still `false`, smoke
  test (runbook §3).

### Rollback boundary

- `scripts/ops/rel-002-m2…m5-rollback.sql` work only while their phase has no
  data, and refuse otherwise.
- Once a real Round 2, an incident response or adjudication, or a staff round
  opening exists, there is **no backward schema rollback**. Recovery is flag
  OFF plus a forward fix; deploying the previous tag's code is not supported on
  a REL-002 schema with such data.

### Known limitations

- Matches accepted before offer dates were required have no authoritative
  schedule: the automatic report is unavailable for them and the customer is
  sent to support (`SERVICE_ISSUE_REQUIRES_SUPPORT`); no dates are backfilled.
- No provider-response reminder; no formal warning e-mail or action at the
  reliability thresholds.
- Customers do not see the provider's response or the decision.
- No SLA or auto-close for `MATCH_REVIEW`; a staff round opening cannot be
  undone (history is append-only).
- Not yet deployed to staging or production.

### Added

- REL-002 Faz 1: service request match rounds. Every request now has a
  Round 1 (`ServiceRequestMatchRound`, migration
  `20261011120000_add_service_request_match_rounds`), backfilled for existing
  rows and kept in step by every lifecycle writer. No behaviour change:
  nothing reads rounds yet and no API response carries them.
- REL-002 Faz 2 (internal foundation): the match round is now the matching
  core's authority (migration `20261011180000_enforce_round_matching_core`).
  Offers, contact reveals and message threads belong to a round; uniques are
  per round (one offer per provider, one accepted offer, one reveal, one
  thread); offer creation re-checks the request and its current round inside
  its own transaction; accept, shortlist, reject and withdraw answer
  `409 OFFER_ROUND_CLOSED` for an offer of a closed or earlier round; expiry
  and reminders run on the round's clock; `request-available` /
  `request-expired-*` keys gain `:r<N>` from Round 2 on (Round 1 keys
  unchanged). With one round per request the product behaves as before.
  Internal read surface: `GET /service-requests/:id/rounds` (REQUESTS_READ).
- REL-002 Faz 3: customer service issue (behind
  `OperationsSettings.serviceIssueReportingEnabled`, **off by default**;
  migration `20261012090000_add_service_issue_reopen_core`). A customer whose
  matched provider did not deliver can close the match with
  `POST /service-requests/:id/service-issue` (reason, optional note,
  idempotency key; eligibility from the accepted offer's promised days in
  Europe/Istanbul, server clock only). The match round becomes `FAILED`
  (terminal), a `ProviderServiceIncident` is recorded (`REPORTED`, no
  penalty), the provider is permanently excluded from the request on every
  surface and by an Offer INSERT trigger, and the request reopens into Round 2
  or 3 (a direct vitrin lead goes through the ordinary marketplace publish
  gate). After a third failure the request goes to `MATCH_REVIEW` (no
  automatic Round 4). The failed match is never refunded (offer refunds of it
  answer `409 FAILED_MATCH_NOT_REFUNDABLE`). New notices:
  `service-issue-recorded`, `request-reopened`, `request-match-review`,
  `provider-incident-opened`, `provider-incident-new`. Customer detail
  (`GET /service-requests/my/:id`) gains `currentRound`, `rounds[]` and
  `serviceIssue`; the request page offers the report and lists earlier
  matches. Admin: the switch (permission `SERVICE_ISSUE_SETTING_WRITE`), the
  `MATCH_REVIEW` status and filter, incident and exclusion data on
  `GET /service-requests/:id/rounds`. Ops: `scripts/ops/rel-002-m3-rollback.sql`
  (only before the flow is used; afterwards forward-fix only).
- REL-002 Faz 4: incident adjudication and provider reliability (migration
  `20261012120000_add_incident_adjudication_reliability`; the Faz 3 switch
  stays **off**). The failed provider reads its incidents (masked note, no
  customer detail) and answers once:
  `POST /providers/:providerId/incidents/:incidentId/response` (10–2000
  characters; the 72-hour window is a signal, never a lock; closed once
  decided). Staff decide with a mandatory rationale —
  `POST /admin/service-incidents/:id/adjudications` (`CONFIRMED` /
  `DISMISSED`) — recorded in the append-only `ProviderIncidentAdjudication`
  chain; only a SUPER_ADMIN corrects a decision, by appending a `CORRECTION`
  against the head they saw (`POST /admin/service-incidents/:id/corrections`,
  `409 INCIDENT_ADJUDICATION_CHANGED` on a stale head). The effective decision
  is the chain head (`ProviderServiceIncident.effectiveAdjudicationId`).
  Provider reliability is computed, never stored: effective `CONFIRMED`
  incidents reported in the last 90 days — 0–1 `NORMAL`, 2 `WARNING`, 3+
  `ADMIN_REVIEW_REQUIRED`, which opens one `ProviderReliabilityReview`
  (acknowledge / resolve with a note). No decision refunds credit, removes the
  exclusion, touches the failed round or the reopened request, or suspends
  anybody; nothing is shown to customers or on public profiles. A customer's
  dismissed-report ratio is an admin-only signal (`HIGH_DISMISSAL_RATIO`, no
  restriction). New permissions `SERVICE_INCIDENTS_READ`,
  `SERVICE_INCIDENTS_ADJUDICATE`, `SERVICE_INCIDENTS_CORRECT` (reserved for
  SUPER_ADMIN: no role may carry it, `GET /admin/permissions` lists it under
  `reservedForSuperAdmin`), `PROVIDER_RELIABILITY_READ`,
  `PROVIDER_RELIABILITY_MANAGE`. New notices: `service-incident-confirmed`,
  `service-incident-dismissed` (provider; outcome only, never the rationale),
  `service-incident-provider-responded`, `provider-reliability-review-opened`
  (support inbox). Screens: provider panel „Hizmet aksaklıkları"; admin
  „Hizmet aksaklıkları" queue/detail, „Güvenilirlik" queue and the provider
  page's reliability card. Ops: `scripts/ops/rel-002-m4-rollback.sql` (only
  before any Faz 4 data exists), preflight M4 section, consistency checks
  11–12.
- REL-002 Faz 5: staff recovery from `MATCH_REVIEW` and release hardening —
  REL-002 is complete (migration `20261013090000_add_match_review_round_opening`;
  the Faz 3 switch stays **off**). A SUPER_ADMIN opens Round 4, 5, … on a
  request whose three automatic rounds failed:
  `POST /admin/service-requests/:id/open-next-round`
  (`expectedCurrentRoundId`, mandatory internal note 10–2000, idempotency key;
  same key and payload replays, `409 IDEMPOTENCY_KEY_REUSED` otherwise, a
  concurrent second opening is `409 MATCH_REVIEW_ALREADY_REOPENED`). The new
  round is a marketplace round on the same request (`openedBy = ADMIN`, no
  hard cap) and enters the ordinary publish gate (auto-publish on → live at
  once with the round-aware fan-out; off → moderation). Earlier rounds,
  exclusions, incidents and credit are untouched; nothing is refunded. Each
  opening is recorded in the append-only `ServiceRequestRoundOpening` (who,
  note, from which failed round, into which round). New permission
  `MATCH_REVIEW_OPEN_ROUND`, reserved for SUPER_ADMIN. New customer notice
  `request-manually-reopened` (never the staff note). Admin: the request's
  „Eşleşme turları" tab — a full round timeline (source, opener, clock,
  outcome, winner, incident and its effective decision, exclusion, thread
  mode, contact reveal, staff opening) — and „Yeni tur aç"; the MATCH_REVIEW
  queue (`GET /admin/service-requests/match-review`, oldest first) on the
  requests list and the dashboard („İnceleme bekleyen eşleşmeler",
  `matchReviewRequests`). Observability: one-line `rel002_event` log events
  (ids and enums only). Ops: `docs/ops/rel-002-runbook.md` (deploy order,
  flag procedure, emergency, MATCH_REVIEW recovery, legacy dateless matches),
  `scripts/ops/rel-002-m5-rollback.sql`, preflight M5 section, consistency
  checks 13–14.

### Changed

- Offers now require a schedule: `estimatedStartDate` and
  `estimatedCompletionDate` are mandatory `YYYY-MM-DD` Istanbul calendar days,
  start no earlier than today, end no earlier than start, at most 365 days
  ahead (`packages/shared/limits.json` `offerScheduleMaxDays`). Refusals are
  `400` with `OFFER_SCHEDULE_REQUIRED`, `OFFER_SCHEDULE_INVALID`,
  `OFFER_START_IN_PAST`, `OFFER_END_BEFORE_START` or `OFFER_SCHEDULE_TOO_FAR`
  (and a `field`). Breaking for API clients that omitted the dates; the web
  offer forms (marketplace request and vitrin lead) require them. Existing
  offers without dates are untouched and still read everywhere.
- Shortlisting or rejecting an offer of an expired request now answers
  `409 OFFER_ROUND_CLOSED` (its round is closed); the inbox's unread badge
  counts only threads of a live match.
- A conversation whose match ended (completed, cancelled or failed) is now
  readable by its two participants, read-only, instead of answering `403`:
  `GET` thread/messages return `mode: READ_ONLY` and a `closedReason`; sending
  and marking read answer `403 THREAD_READ_ONLY`. The screens label it
  "Kapandı · salt okunur" and show no composer.

## 0.1.0 - 2026-10-10

First versioned baseline. The product runs end to end; staging/production
parity and some operations and security work are still open, so this is not
the 1.0.0 stable-production milestone.

### Added

- Marketplace flows for customers and providers: categorised service
  requests with quality moderation, provider enrollment and claim, offers,
  messaging, notifications, provider reviews and the public showcase.
- Admin panel redesign (ADMIN-DESIGN-001): shared components, every screen
  rebuilt, confirmation dialogs for destructive and lifecycle actions, an
  action audit trail.
- Contact disclosure on accepted offers, with phone and e-mail proof.
- SEO core and admin tooling: index eligibility, sitemap, redirects and
  404 suggestions managed from the admin.
- Turkish-aware admin search, normalised for phone numbers and Turkish
  case folding.
- Release baseline: `0.1.0` in the root `package.json`, `pnpm version:check`,
  this changelog, and the build version in the admin and web footers.

### Changed

- Database-side pagination for the admin customer and offer lists.
- Search performance: trigram indexes and id pre-resolution for offer search.
- CI: required `CI result` check, post-merge result reuse for identical
  trees, Postgres on tmpfs.

### Fixed

- Permission-based admin RBAC with cross-domain response projection, so a
  screen never carries data its viewer may not read.
- Payment, credit and refund correctness: promo credit accounting, credit
  holds, refund revoke and offer-refund acceptance.
- E2E hardening of race-prone and browser-specific flows (WebKit included).
- The offers list names its pinned provider and request even when the page
  has no row (ADMIN-PINNED-LABEL-001).
