import { TEST_ACCOUNT_PASSWORD } from './fixture-password';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { AdminPermission, BusinessRegistrationType, CategoryDeliveryModel, CreditTransactionType, CustomerOrigin, OfferPackageType, Prisma, PrismaClient, ProviderServiceAreaScope, ProviderStatus, ProviderEntitlementStatus, RequestDeliveryMode, ServiceCategoryKind, ServiceCategoryStatus, ServiceRequestStatus, ShowcaseCardKind, SourceChannel, UserRole } from '@prisma/client';
import bcrypt from 'bcryptjs';
import type { Server } from 'node:http';
import { AppModule } from '../src/app.module';
import { createDatabaseReset, resolveResetMode, type ResetClient } from './database-reset';
import type { NormalizedBusinessRegistration } from '../src/modules/business-registration/business-registration.rules';
import { writeBusinessRegistration } from '../src/modules/business-registration/business-registration.writer';
import { applyHttpSecurity } from '../src/common/http-security';
import { SmsTransportUnavailableError } from '../src/modules/notifications/console-sms.adapter';
import {
  canonicalMessageDigest,
  NotificationMessage,
  NotificationPort,
  NotificationSendResult,
  NotificationSubmitGate,
} from '../src/modules/notifications/notification.port';
import { SmsMessage, SmsPort, SmsSendResult } from '../src/modules/notifications/sms.port';
import { PaymentProviderPort } from '../src/modules/payments/payment-provider.port';
import { TurnstileVerifierPort } from '../src/modules/turnstile/turnstile-verifier.port';
import { normalizePhoneNumber } from '../src/modules/phone-verification/phone.util';
import {
  SHOWCASE_PRICE_TERMS_TEXT,
  SHOWCASE_PRICE_TERMS_VERSION,
} from '../src/modules/showcase/showcase.constants';
import { ShowcaseEntitlementService } from '../src/modules/showcase/showcase-entitlement.service';
import { ShowcasePlacementService } from '../src/modules/showcase/showcase-placement.service';
import { toShowcaseAreaRow } from '../src/common/showcase-area-key';
import { CriticalMailOutbox } from '../src/modules/notifications/critical-mail-outbox.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { listNeighborhoods } from '../src/modules/locations/turkey-locations';
import { addIsoDays, todayIsoDay } from '../src/common/date-only';
import { type BackgroundWorkOwner, isBackgroundWorkOwner } from '../src/common/background-work';

/**
 * Stands in for the outbound transport so tests can read what the application
 * would have sent — including the single-use activation URL, which is
 * deliberately never returned over HTTP.
 */
export class RecordingNotificationPort extends NotificationPort {
  // G11-A: calls the dispatcher's pre-send gate like every real adapter, with
  // the canonical digest of the message, so tests drive the production path.
  override readonly usesSubmitGate = true;
  readonly sent: NotificationMessage[] = [];
  /** Makes the next send throw, to exercise the FAILED audit branch. */
  failNextSend = false;
  /**
   * G11-A: makes the next send throw this error *after* the gate passed — a
   * provider-side failure (5xx, timeout, 409) rather than a local refusal.
   */
  failNextWith: Error | null = null;
  /** G11-A: runs once, before the gate (a process paused before submitting). */
  beforeGate: (() => Promise<void>) | null = null;
  /** G11-A: runs once, after the gate, before the send settles (crash/race points). */
  afterGate: (() => Promise<void>) | null = null;
  /**
   * G11-A: every message that got past the gate — what a provider would have
   * been handed, with its idempotency key — whether or not the send then
   * succeeded.
   */
  readonly submitted: NotificationMessage[] = [];

  get submissions(): number {
    return this.submitted.length;
  }

  async send(message: NotificationMessage, gate?: NotificationSubmitGate): Promise<NotificationSendResult> {
    const before = this.beforeGate;
    this.beforeGate = null;
    if (before) await before();

    if (this.failNextSend) {
      this.failNextSend = false;
      await gate?.(canonicalMessageDigest(message));
      throw new EmailTransportUnavailableError();
    }

    await gate?.(canonicalMessageDigest(message));
    this.submitted.push(message);

    const hook = this.afterGate;
    this.afterGate = null;
    if (hook) await hook();

    const failure = this.failNextWith;
    this.failNextWith = null;
    if (failure) throw failure;

    this.sent.push(message);

    // Mirrors the delivering adapter: an accepted message reports the
    // provider's own id, which is what the dispatcher stores.
    return { providerMessageId: `test-email-${this.sent.length}` };
  }

  clear() {
    this.sent.length = 0;
    this.failNextSend = false;
    this.failNextWith = null;
    this.beforeGate = null;
    this.afterGate = null;
    this.submitted.length = 0;
  }

  lastOfTemplate(template: NotificationMessage['template']): NotificationMessage | undefined {
    return [...this.sent].reverse().find((message) => message.template === template);
  }

  ofTemplate(template: NotificationMessage['template']): NotificationMessage[] {
    return this.sent.filter((message) => message.template === template);
  }
}

/**
 * G11-A (K1): every operator retry carries a reason. The one tests send when
 * the reason itself is not what is under test.
 */
export const RETRY_BODY = { reason: 'Destek talebi üzerine yeniden gönderim (test)' } as const;

/**
 * Mirrors {@link SmsTransportUnavailableError} for the e-mail port: carries a
 * known errorCode and nothing about the recipient or the message.
 */
export class EmailTransportUnavailableError extends Error {
  readonly errorCode = 'TRANSPORT_UNAVAILABLE';

  constructor() {
    super('No e-mail transport is configured');
    this.name = 'EmailTransportUnavailableError';
  }
}

/**
 * Stands in for the SMS transport. Tests read the one-time code from here —
 * the production path never returns or logs it — and can make a send fail to
 * exercise the FAILED audit branch.
 */
export class RecordingSmsPort extends SmsPort {
  readonly sent: SmsMessage[] = [];
  failNextSend = false;

  async send(message: SmsMessage): Promise<SmsSendResult> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new SmsTransportUnavailableError();
    }

    this.sent.push(message);
    return { providerMessageId: `test-${this.sent.length}` };
  }

  clear() {
    this.sent.length = 0;
    this.failNextSend = false;
  }

  lastCode(): string {
    const last = this.sent.at(-1);
    if (!last) {
      throw new Error('no SMS was sent');
    }
    return last.code;
  }
}

export type TestContext = {
  app: INestApplication;
  prisma: PrismaService;
  server: Server;
  notifications: RecordingNotificationPort;
  sms: RecordingSmsPort;
};

/**
 * Boots the real application graph — same modules, same global ValidationPipe
 * as main.ts — so guards, roles and DTO validation behave exactly as they do in
 * production. Only the notification transport is swapped; everything that the
 * authorization tests depend on is the production wiring.
 */
export type TestAppOptions = {
  /**
   * Stands in for the bound PaymentProviderPort.
   *
   * The payment specs pass the real adapter constructed with a stand-in for
   * `fetch`, so the request this application would have made is asserted on
   * without a byte reaching a payment provider. Omitted, the application picks
   * its own adapter from PAYMENT_PROVIDER exactly as a deployment would.
   */
  paymentProvider?: PaymentProviderPort;
  /**
   * Stands in for the bound TurnstileVerifierPort.
   *
   * setup-env.ts pins TURNSTILE_MODE=off for the suite, so every other spec's
   * calls to the protected routes pass without a token. The Turnstile spec
   * passes the real Cloudflare verifier constructed with a stand-in `fetch`,
   * so the guard, the replay cache and the error mapping are exercised over
   * real HTTP without a byte reaching Cloudflare.
   */
  turnstileVerifier?: TurnstileVerifierPort;
};

export async function createTestApp(options: TestAppOptions = {}): Promise<TestContext> {
  const notifications = new RecordingNotificationPort();
  const sms = new RecordingSmsPort();

  const builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(NotificationPort)
    .useValue(notifications)
    .overrideProvider(SmsPort)
    .useValue(sms);

  if (options.paymentProvider) {
    builder.overrideProvider(PaymentProviderPort).useValue(options.paymentProvider);
  }
  if (options.turnstileVerifier) {
    builder.overrideProvider(TurnstileVerifierPort).useValue(options.turnstileVerifier);
  }

  const moduleRef = await builder.compile();

  // `rawBody: true` mirrors main.ts: the payment webhook verifies an HMAC over
  // the untouched request bytes, so the suite has to boot the app the same way.
  const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
  // The CORS allow-list, the security headers and the suppressed `X-Powered-By`
  // — the same call main.ts makes, so what the suite asserts on is the wiring a
  // deployment runs rather than a second description of it.
  applyHttpSecurity(app);
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );

  // One listener for the life of the app, on loopback IPv4 — the address
  // supertest dials. Handed a server that is not listening, supertest calls
  // `listen(0)` itself and closes it after the response — in a spec that
  // sends one request at a time, once per request — and that binds the IPv6
  // wildcard while it connects to 127.0.0.1. On macOS that pairing let a
  // request land on another process's server: a parallel run saw 401s from a
  // session that server's database never had, and connect() timing out
  // (TEST-HARNESS-SOCKET-001, reproduced without a database or Nest at all).
  // A server that is already listening is used as it is, so no spec changes
  // how it calls supertest. `app.close()` stops this listener.
  await app.init();
  await app.listen(0, '127.0.0.1');

  // Closing waits for the background work first, so a sweep is never cut off
  // under a client that is going away and nothing of this app outlives it.
  liveApps.add(app);
  const close = app.close.bind(app);
  app.close = async () => {
    await drainBackgroundWork(app);
    liveApps.delete(app);
    await close();
  };

  return {
    app,
    prisma: app.get(PrismaService),
    server: app.getHttpServer(),
    notifications,
    sms,
  };
}

/**
 * Empties the in-memory rate-limit counters.
 *
 * The credential endpoints share one small budget per process, which is what
 * makes the limit cheap to test in auth-rate-limit.spec.ts — and what makes any
 * *other* spec that legitimately calls those endpoints many times run out of it
 * halfway through. Clearing the counter between cases keeps the limiter itself
 * exactly as it is in production; only the accumulated history goes.
 */
/**
 * Every provider in `app` that can start work nobody awaits — see
 * {@link BackgroundWorkOwner}. Found by walking the module graph rather than
 * listed by hand, so a new owner is drained without anybody remembering to add
 * it here.
 */
export function backgroundWorkOwners(app: INestApplication): BackgroundWorkOwner[] {
  const owners = new Set<BackgroundWorkOwner>();
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.providers.values()) {
      if (isBackgroundWorkOwner(wrapper.instance)) {
        owners.add(wrapper.instance);
      }
    }
  }
  return [...owners];
}

/**
 * Waits until no background work `app` started is still running. A run that
 * finishing starts another (none does today) is waited for too.
 */
export async function drainBackgroundWork(app: INestApplication): Promise<void> {
  const owners = backgroundWorkOwners(app);
  await Promise.all(owners.map((owner) => owner.whenIdle()));
}

/**
 * The applications this worker has booted and not yet closed — whose
 * background work `resetDatabase` must wait for before it touches a table.
 */
const liveApps = new Set<INestApplication>();

export function resetAuthThrottle(app: INestApplication): void {
  const storage = app.get<ThrottlerStorageService>(ThrottlerStorage, { strict: false });
  // Each counter has expiry timers that look the counter up when they fire;
  // clearing the counters without them leaves timers that throw a TypeError
  // into whichever case is running a minute later. The storage's own shutdown
  // hook is the public way to cancel them.
  storage.onApplicationShutdown();
  (storage as unknown as { timeoutIds: Map<string, unknown[]> }).timeoutIds.clear();
  storage.storage.clear();
}

/**
 * What the reset names directly. It reaches more than this: everything with a
 * foreign key to one of these, whether listed or not (database-reset.ts).
 */
const TRUNCATED_TABLES = [
  // SEC-AUTH-ABUSE-001: sign-in attempt counters, no FK.
  'AuthAttemptCounter',
  // OPS-SCHEDULER-RUN-PERSISTENCE-001: append-only run history, no FK.
  'SchedulerRun',
  // OBS-ALERT-001: alert history, its deliveries and the engine's state row.
  'OpsAlertDelivery',
  'OpsAlert',
  'OpsAlertEngineState',
  // OBS-ALERT-002: managed recipients, their audit rows (TRUNCATE does not fire
  // the append-only trigger) and the routing row, re-seeded below.
  'OpsAlertRecipientAuditLog',
  'OpsAlertRecipient',
  'OpsAlertRoutingSettings',
  // ADMIN-ACTION-AUDIT-001: append-only audit rows, children of User,
  // ProviderProfile and (by id only) the catalogue. TRUNCATE does not fire the
  // append-only triggers.
  'CatalogAuditLog',
  // A-02: the same, for requests, purchases and providers.
  'RecordAuditLog',
  // SEO-004: suggestions point at redirects, both at accounts. TRUNCATE does
  // not fire the redirect table's no-delete row trigger.
  'SeoAuditLog',
  'SeoNotFoundPath',
  'SeoRedirect',
  'CompanySettingsChange',
  'ProviderStatusChange',
  'AccountStatusChange',
  'CompanySettings',
  // PR-0 admin RBAC, children first: an audit row points at a role and at two
  // accounts, an assignment at a role and an account, a permission at a role.
  'AdminRoleAuditLog',
  'AdminRoleAssignment',
  'AdminRolePermission',
  'AdminRole',
  // Campaign engine infrastructure (CMP-002 S2A), children first: lots point
  // at redemptions, redemptions and logs at events, everything at the campaign.
  // S2B1: a consumption row references a lot and three ledger rows, so it
  // goes before both.
  // CMP-006 PR-C, children first: a review points at a hold, a hold at an
  // event; the counter at redemptions; the registration rows at providers.
  'PromotionEligibilityReview',
  'PromotionEligibilityHold',
  'CampaignRegistrationCounter',
  'SensitiveDataAccessLog',
  'ProviderBusinessRegistrationChange',
  'ProviderBusinessRegistration',
  'PromoCreditLotConsumption',
  'PromoCreditLot',
  'CampaignEvaluationLog',
  'CampaignRedemption',
  'CampaignTriggerEvent',
  'CampaignProviderCounter',
  'CampaignDailyCounter',
  // Campaign drafts (CMP-002 S1): the audit rows and the campaign point at
  // versions, the versions point back at the campaign. CASCADE handles the
  // cycle; listing them keeps the reset explicit.
  'CampaignAuditLog',
  'CampaignVersion',
  'Campaign',
  // Provider reviews, children first: the moderation log and the reports
  // reference the review, which references the request, offer, provider and
  // customer further down. TRUNCATE … CASCADE would reach them through those
  // parents anyway; listing them keeps the reset explicit and the graph
  // readable.
  'ProviderReviewModeration',
  'ProviderReviewReport',
  'ProviderReview',
  // Vitrin, in dependency order. The audit rows and the review reference
  // versions; the card and its versions reference each other, which TRUNCATE …
  // CASCADE handles regardless of the order here — the order is kept anyway so
  // the list stays readable as a dependency graph.
  'ShowcaseSubmissionWithdrawal',
  'ShowcaseCardAutoPublishAudit',
  'ShowcaseCardReview',
  // Phase two, listed before the version and card rows they reference. The
  // TRUNCATE … CASCADE handles the order regardless; it is kept readable as a
  // dependency graph, exactly as the phase-one block above is.
  // CAMPAIGN-ENTITLEMENT-001: allowance usages (append-only; TRUNCATE does
  // not fire the trigger) and the grants they spend.
  'OfferAllowanceUsage',
  'OfferAllowanceGrant',
  'ShowcaseLead',
  'ShowcaseCardPriceTermsAcceptance',
  'ShowcasePlacementVersionChange',
  'ShowcasePlacementSuspension',
  'ShowcasePlacementCancellation',
  'ShowcasePlacementShelf',
  'ShowcasePlacement',
  'ShowcasePackage',
  'ShowcaseCardVersionArea',
  'ShowcaseCardVersion',
  'ShowcaseCard',
  'ServiceCategoryRouterRule',
  'ServiceRequestQuestionCondition',
  'Message',
  'MessageThread',
  // CMP-006 PR-B: the audit rows point at the request, the request at the
  // ticket, the purchase and the webhook event below.
  'PackageRefundRequestEvent',
  'PackageRefundRequest',
  // API-HARDENING-001: a hold points at a purchase, two webhook events and a
  // ledger row, all further down.
  'PackagePurchaseCreditHold',
  'SupportTicketStatusChange',
  'SupportTicketMessage',
  'SupportTicket',
  'PasswordResetToken',
  'EmailVerificationToken',
  'PaymentWebhookEvent',
  'ContactRevealEvent',
  'NotificationDeliveryEvent',
  'NotificationLog',
  'PhoneVerification',
  'ProviderClaimToken',
  'ProviderInviteToken',
  'ProviderCreditTransaction',
  'PackageRenewalAttempt',
  'ProviderPackageEntitlementScope',
  'ProviderPackageEntitlement',
  'OfferPackageScopeCategory',
  // CMP-006 PR-A: the acceptance points at its purchase (deferred FK).
  'PurchaseTermsAcceptance',
  'PackagePurchase',
  // REL-002: a round references its request; the request, its offers, the
  // contact reveal and the thread reference rounds (CASCADE handles the cycle).
  // REL-002 Faz 3: children of the round, the offer and the request.
  'ServiceRequestProviderExclusion',
  'ProviderServiceIncident',
  'ServiceRequestMatchRound',
  'Offer',
  'ServiceRequestAnswer',
  'ServiceRequest',
  'ServiceRequestQuestion',
  'ProviderServiceArea',
  'ProviderServiceCategory',
  'ProviderProfile',
  'OfferCreditPackage',
  'ServiceCategory',
  'CustomerNote',
  'CustomerActivationToken',
  'AdminInviteToken',
  'RequestDraft',
  'Session',
  'SequenceCounter',
  'User',
];

export const databaseResetTables = { seeds: TRUNCATED_TABLES, keep: ['_prisma_migrations'] };

/** The row a migration creates and the reset, reaching it through User, removes. */
export async function restoreMigrationRows(db: ResetClient): Promise<void> {
  await db.$executeRawUnsafe(
    `INSERT INTO "OpsAlertRoutingSettings" ("id", "emailRouting", "updatedAt")
     VALUES ('ops-alert-routing', 'ENV_LEGACY', CURRENT_TIMESTAMP)`,
  );
}

/**
 * First it waits for every live application's background work
 * (TEST-FLAKE-003). A case's request handler may start an outbox sweep after
 * its commit and return before the sweep is done; a TRUNCATE issued while that
 * sweep was still reading used to deadlock with it (40P01) — the TRUNCATE locks
 * its tables in list order, a multi-table SELECT such as the publish outbox's
 * audience query locks them in its own, and each ended up waiting on the
 * other. With the drain the two never overlap, so there is nothing to retry.
 *
 * A 40P01 here therefore means some background work the harness does not know
 * about is still talking to the database, and it is reported as exactly that
 * rather than retried away.
 */
const databaseReset = createDatabaseReset({
  mode: resolveResetMode(),
  ...databaseResetTables,
  beforeReset: () => Promise.all([...liveApps].map((app) => drainBackgroundWork(app))),
  afterReset: restoreMigrationRows,
});

/** Empties every table between cases. See database-reset.ts. */
export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  await databaseReset.run(prisma);
}

let sequence = 0;
export function uniqueSuffix(): string {
  sequence += 1;
  return `${sequence}`;
}

export async function createUser(
  prisma: PrismaClient,
  overrides: {
    role: UserRole;
    email?: string;
    phone?: string | null;
    password?: string | null;
    /** Explicit null creates an account with no name — the column is nullable. */
    name?: string | null;
    customerOrigin?: CustomerOrigin | null;
    isActive?: boolean;
  },
) {
  const suffix = uniqueSuffix();
  const password = overrides.password === undefined ? TEST_ACCOUNT_PASSWORD : overrides.password;
  // Stored the way every application path stores it (AUTH-REG-002): the
  // database refuses anything but E.164, so a fixture may be written in any
  // spelling a person would type and lands as the canonical number. A test
  // that needs a non-canonical row on purpose writes it with raw SQL into a
  // scratch schema — the real table can no longer hold one.
  const phone = overrides.phone === undefined ? `0555000${suffix.padStart(4, '0')}` : overrides.phone;

  return prisma.user.create({
    data: {
      email: overrides.email ?? `user-${suffix}@example.test`,
      phone: phone === null ? null : normalizePhoneNumber(phone),
      name: overrides.name === undefined ? `User ${suffix}` : overrides.name,
      role: overrides.role,
      isActive: overrides.isActive ?? true,
      passwordHash: password === null ? null : await bcrypt.hash(password, 4),
      customerOrigin: overrides.customerOrigin ?? null,
    },
  });
}

/**
 * Creates a live session row and returns the Cookie header value for it.
 *
 * Signed in all the way: a staff account's second factor is proved
 * (ADMIN-MFA-001). The sign-in itself is staff-authenticator.spec.ts's subject.
 */
export async function loginAs(prisma: PrismaClient, userId: string): Promise<string> {
  const session = await prisma.session.create({
    data: {
      id: `test-session-${uniqueSuffix()}-${Date.now()}`,
      userId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      mfaVerifiedAt: new Date(),
    },
  });

  const cookieName = process.env.AUTH_COOKIE_NAME ?? 'taktic_session';
  return `${cookieName}=${session.id}`;
}

/**
 * Creates a category. `offerCreditCost` defaults to null — i.e. unpriced, which
 * blocks offering. That is deliberate: a fixture default of 1 would quietly
 * recreate the hidden fallback the pricing rules forbid, so any test that needs
 * to submit an offer has to state the price it expects to be charged.
 *
 * `kind` defaults to LEAF and `status` to ACTIVE, which is what every category
 * in this suite was before the taxonomy existed. `status` and `isActive` are
 * written together here for the same reason the application writes them
 * together: they are one fact, and a fixture that let them disagree would be
 * testing a state no code path can produce. A caller that passes `isActive`
 * alone still gets the matching status.
 */
export async function createCategory(
  prisma: PrismaClient,
  name = 'Klima',
  options: {
    offerCreditCost?: number | null;
    isActive?: boolean;
    kind?: ServiceCategoryKind;
    status?: ServiceCategoryStatus;
    parentId?: string | null;
    sortOrder?: number;
    /** Defaults to false, exactly as the column does. */
    providerEnrollmentOpen?: boolean;
    /** Defaults to false, exactly as the column does. */
    unlimitedPackageEligible?: boolean;
    /** MATCH-001. Defaults to ON_SITE, exactly as the column does. */
    deliveryModel?: CategoryDeliveryModel;
  } = {},
) {
  const suffix = uniqueSuffix();
  const status =
    options.status ??
    (options.isActive === false ? ServiceCategoryStatus.INACTIVE : ServiceCategoryStatus.ACTIVE);

  return prisma.serviceCategory.create({
    data: {
      name: `${name} ${suffix}`,
      slug: `kategori-${suffix}`,
      kind: options.kind ?? ServiceCategoryKind.LEAF,
      status,
      isActive: status === ServiceCategoryStatus.ACTIVE,
      parentId: options.parentId ?? null,
      sortOrder: options.sortOrder ?? 0,
      offerCreditCost: options.offerCreditCost ?? null,
      providerEnrollmentOpen: options.providerEnrollmentOpen ?? false,
      unlimitedPackageEligible: options.unlimitedPackageEligible ?? false,
      ...(options.deliveryModel ? { deliveryModel: options.deliveryModel } : {}),
    },
  });
}

/**
 * A SELECT question, with options, in one call — the shape almost every
 * taxonomy case needs.
 */
export async function createSelectQuestion(
  prisma: PrismaClient,
  options: {
    categoryId: string;
    key: string;
    label?: string;
    options: { key: string; label: string }[];
    isRequired?: boolean;
    sortOrder?: number;
    isRouter?: boolean;
    multi?: boolean;
  },
) {
  return prisma.serviceRequestQuestion.create({
    data: {
      categoryId: options.categoryId,
      key: options.key,
      label: options.label ?? `Soru ${options.key}`,
      type: options.multi ? 'MULTI_SELECT' : 'SELECT',
      isRequired: options.isRequired ?? false,
      options: options.options,
      sortOrder: options.sortOrder ?? 0,
      isRouter: options.isRouter ?? false,
      isActive: true,
    },
  });
}

export async function createProviderProfile(
  prisma: PrismaClient,
  overrides: {
    userId?: string | null;
    status?: ProviderStatus;
    /** `null` produces an application with no contact address, which is the
     * shape of every guest application submitted before the claim flag existed. */
    email?: string | null;
    claimedAt?: Date | null;
    /** The public "about" text; the default is too short to be index-eligible (SEO-003). */
    description?: string | null;
    /** CMP-006 PR-D: the server-derived application channel; the column default (UNKNOWN) when omitted. */
    applicationSourceChannel?: SourceChannel;
  } = {},
) {
  const suffix = uniqueSuffix();
  return prisma.providerProfile.create({
    data: {
      ...(overrides.applicationSourceChannel ? { applicationSourceChannel: overrides.applicationSourceChannel } : {}),
      userId: overrides.userId ?? null,
      claimedAt: overrides.claimedAt ?? null,
      businessName: `İşletme ${suffix}`,
      contactName: `Yetkili ${suffix}`,
      phone: `0555111${suffix.padStart(4, '0')}`,
      email: overrides.email === undefined ? `provider-${suffix}@example.test` : overrides.email,
      taxType: 'SAHIS',
      taxNumber: `1234567${suffix.padStart(3, '0')}`,
      city: 'İstanbul',
      district: 'Kadıköy',
      addressNote: 'Kapı no 5',
      description: overrides.description === undefined ? 'Test işletmesi' : overrides.description,
      status: overrides.status ?? ProviderStatus.APPROVED,
      moderationNote: 'İç moderasyon notu',
    },
  });
}

/**
 * The scope a service area row carries, worked out from the levels it names —
 * the same rule `serviceAreaScopeOf` applies in the application. Fixtures write
 * areas straight through Prisma, and the database CHECK refuses a scope that
 * disagrees with its levels, so they cannot simply leave it out.
 */
export function serviceAreaRow(area: {
  city: string;
  district?: string | null;
  neighborhood?: string | null;
}) {
  const district = area.district ?? null;
  const neighborhood = district ? (area.neighborhood ?? null) : null;

  return {
    city: area.city,
    district,
    neighborhood,
    scope:
      district === null
        ? ProviderServiceAreaScope.CITY
        : neighborhood === null
          ? ProviderServiceAreaScope.DISTRICT
          : ProviderServiceAreaScope.NEIGHBORHOOD,
  };
}

/**
 * An approved provider that can actually discover requests: it needs the
 * category and a service area that matches the request's city/district.
 *
 * `areas` replaces the single city/district pair when a case needs a provider
 * covering more than one place — a province-wide row beside a district one, say.
 * The default is unchanged: one district-scoped area at İstanbul/Kadıköy.
 */
export async function createDiscoverableProvider(
  prisma: PrismaClient,
  options: {
    userId?: string | null;
    categoryId: string;
    city?: string;
    district?: string;
    areas?: Array<{ city: string; district?: string | null; neighborhood?: string | null }>;
    description?: string | null;
  },
) {
  const areas = options.areas ?? [
    { city: options.city ?? 'İstanbul', district: options.district ?? 'Kadıköy' },
  ];
  const provider = await createProviderProfile(prisma, {
    userId: options.userId ?? null,
    status: ProviderStatus.APPROVED,
    description: options.description,
  });

  await prisma.providerServiceCategory.create({
    data: { providerId: provider.id, categoryId: options.categoryId },
  });
  await prisma.providerServiceArea.createMany({
    data: areas.map((area) => ({ providerId: provider.id, ...serviceAreaRow(area) })),
  });

  return provider;
}

/**
 * An APPROVED request. `approvedAt` defaults to null — i.e. the shape of every
 * request approved before that column existed, which both lifecycle jobs skip
 * on purpose. A test that wants the expiry or reminder clock to run has to say
 * when the request was approved.
 */
export async function createApprovedRequest(
  prisma: PrismaClient,
  options: {
    categoryId: string;
    customerId?: string | null;
    city?: string;
    district?: string;
    /** Requests may name one; a provider area at neighbourhood scope needs it. */
    neighborhood?: string | null;
    approvedAt?: Date | null;
    customerEmail?: string | null;
    /** Defaults to a fresh, unique number — pass one to write several rows under the same phone. */
    customerPhone?: string;
    /** Defaults to the column's own `@default(now())` — pass one to backdate the row out of a rolling-window count (e.g. the per-phone 24h budget) while it still counts as "open". */
    submittedAt?: Date;
    /** MATCH-001. Defaults to the column's ON_SITE; a REMOTE category's request must say REMOTE (the guard trigger). */
    deliveryMode?: RequestDeliveryMode;
  },
) {
  const suffix = uniqueSuffix();
  // Born with its Round 1 (REL-002 M2 birth trigger), like every request.
  return prisma.$transaction(async (tx) => {
    const created = await tx.serviceRequest.create({
      data: {
        categoryId: options.categoryId,
        customerId: options.customerId ?? null,
        requestNumber: `TR-TEST-${suffix}`,
        customerName: `Müşteri ${suffix}`,
        customerPhone: options.customerPhone ?? `0555444${suffix.padStart(4, '0')}`,
        customerEmail:
          options.customerEmail === undefined
            ? `req-${suffix}@example.test`
            : options.customerEmail,
        city: options.city ?? 'İstanbul',
        district: options.district ?? 'Kadıköy',
        neighborhood: options.neighborhood ?? null,
        status: ServiceRequestStatus.APPROVED,
        approvedAt: options.approvedAt ?? null,
        qualityScore: 80,
        ...(options.submittedAt !== undefined ? { submittedAt: options.submittedAt } : {}),
        ...(options.deliveryMode ? { deliveryMode: options.deliveryMode } : {}),
      },
    });
    return created;
  });
}

/** Shifts a Date `days` into the past; the lifecycle specs' whole vocabulary. */
/**
 * The body a customer's accept carries.
 *
 * Accepting an offer is what opens the two parties' contact details to each
 * other, so with contact sharing on the API requires the customer's
 * confirmation of the current disclosure in the same request — see
 * OffersService.acceptRequestOffer. The web accept screen collects it with a
 * required checkbox and posts exactly this shape.
 *
 * Specs whose subject is not contact sharing use this so they exercise the
 * accept a real client performs. With the feature off the field is ignored, so
 * it is safe everywhere. Specs that are *about* the rule send their own body:
 * the refusals are the thing they assert.
 */
export const ACCEPT_OFFER = { action: 'ACCEPT' as const, contactDisclosureAccepted: true };

export function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/**
 * Backdates an offer as if it had been submitted `hours` ago.
 *
 * Both clocks move, because the offer carries both. `submittedAt` is what the
 * reports and the provider's screens show; `unviewedRefundEligibleAt` — the
 * moment snapshotted from the window in force when the offer was created — is
 * the only one the refund worker reads. Moving the first alone produces an
 * offer that looks old and is not eligible, which is a state no real offer
 * reaches and no test should assert against.
 *
 * An offer with no snapshot keeps none: an out-of-policy offer must stay out of
 * policy however far back it is moved.
 */
export async function backdateOfferSubmission(
  prisma: PrismaClient,
  offerId: string,
  hours: number,
) {
  const offer = await prisma.offer.findUniqueOrThrow({
    where: { id: offerId },
    select: { unviewedRefundWindowHours: true },
  });

  const submittedAt = new Date(Date.now() - hours * 60 * 60 * 1000);

  return prisma.offer.update({
    where: { id: offerId },
    data: {
      submittedAt,
      unviewedRefundEligibleAt:
        offer.unviewedRefundWindowHours === null
          ? null
          : new Date(submittedAt.getTime() + offer.unviewedRefundWindowHours * 60 * 60 * 1000),
    },
  });
}

/** Seeds a credit balance by appending an ADMIN_GRANT ledger row. */
export async function grantCredits(prisma: PrismaClient, providerId: string, amount: number) {
  const latest = await prisma.providerCreditTransaction.findFirst({
    where: { providerId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { balanceAfter: true },
  });

  return prisma.providerCreditTransaction.create({
    data: {
      providerId,
      type: CreditTransactionType.ADMIN_GRANT,
      amount,
      balanceAfter: (latest?.balanceAfter ?? 0) + amount,
      reason: 'Test grant',
    },
  });
}

export async function currentCreditBalance(prisma: PrismaClient, providerId: string) {
  const latest = await prisma.providerCreditTransaction.findFirst({
    where: { providerId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { balanceAfter: true },
  });

  return latest?.balanceAfter ?? 0;
}

/**
 * A valid offer body. The schedule is required since REL-002 Faz 2: a start
 * a few days out and a one-week job, both as Istanbul calendar days — far
 * enough from "today" that no test straddles midnight into a refusal.
 */
export function offerPayload(overrides: Record<string, unknown> = {}) {
  return {
    priceAmount: 150000,
    message: 'Teklifimiz ektedir.',
    estimatedStartDate: addIsoDays(todayIsoDay(), 3),
    estimatedCompletionDate: addIsoDays(todayIsoDay(), 10),
    ...overrides,
  };
}

/**
 * SERVICE-AREA-001: a new ON_SITE request names its neighbourhood, so the
 * default body names one — the first the shipped list has for the district the
 * body ends up with, so a case that overrides only the district still posts a
 * valid triple. A case that needs a request *without* one passes
 * `neighborhood: null` (REMOTE, or a refusal), or inserts a legacy row with
 * {@link createLegacyServiceRequestWithoutNeighborhood}.
 */
export function serviceRequestPayload(categorySlug: string, overrides: Record<string, unknown> = {}) {
  const suffix = uniqueSuffix();
  const city = typeof overrides.city === 'string' ? overrides.city : 'İstanbul';
  const district = typeof overrides.district === 'string' ? overrides.district : 'Kadıköy';
  return {
    categorySlug,
    customerName: `Müşteri ${suffix}`,
    customerPhone: `0555222${suffix.padStart(4, '0')}`,
    customerEmail: `customer-${suffix}@example.test`,
    city: 'İstanbul',
    district: 'Kadıköy',
    neighborhood: listNeighborhoods(city, district)[0] ?? null,
    description: 'Klima montajı gerekiyor.',
    answers: [],
    ...overrides,
  };
}

/**
 * A valid SERVICE vitrin card body: one district area, a price, and both scope
 * lists filled in.
 *
 * SERVICE rather than PROMOTION as the default because it is the shape with more
 * rules on it — a price that must be present and positive, and a category that
 * must be a LEAF — so a case that does not care which kind it uses is testing
 * against the stricter one.
 */
export function showcaseCardPayload(
  categoryId: string,
  overrides: Record<string, unknown> = {},
) {
  const suffix = uniqueSuffix();
  return {
    kind: 'SERVICE',
    categoryId,
    title: `Vitrin kartı ${suffix}`,
    summary: 'Standart kapsamda klima bakımı ve temizliği.',
    scopeIncluded: ['Filtre temizliği', 'Gaz kontrolü'],
    scopeExcluded: ['Gaz dolumu', 'Parça değişimi'],
    listedServicePriceAmount: 150000,
    responseSlaUrgentHours: 3,
    responseSlaNormalHours: 24,
    areas: [{ city: 'İstanbul', district: 'Kadıköy' }],
    ...overrides,
  };
}

/**
 * The same content as an edit body: no `kind` and no `categoryId`.
 *
 * Both are fixed for the life of a card, so the update DTO does not carry them —
 * and the global ValidationPipe runs with `forbidNonWhitelisted`, so a body that
 * included them would be a 400 rather than a silently ignored field. That is the
 * behaviour under test elsewhere; here it just means the edit body has to be
 * built from the create one rather than reused verbatim.
 */
export function showcaseUpdatePayload(
  categoryId: string,
  overrides: Record<string, unknown> = {},
) {
  const { kind: _kind, categoryId: _categoryId, ...content } = showcaseCardPayload(
    categoryId,
    overrides,
  );
  return content;
}

/**
 * The submit endpoint's body: empty. The provider accepted the
 * price-responsibility text when they bought the package, and the route's
 * whitelist refuses the old acceptance fields — a spec that needs to prove
 * that sends them explicitly.
 */
export const SHOWCASE_SUBMIT_BODY = {} as const;

export function providerPayload(categoryIds: string[] = []) {
  const suffix = uniqueSuffix();
  return {
    businessName: `Yeni İşletme ${suffix}`,
    contactName: `Yetkili ${suffix}`,
    phone: `0555333${suffix.padStart(4, '0')}`,
    city: 'İstanbul',
    district: 'Kadıköy',
    categoryIds,
    serviceAreas: [{ city: 'İstanbul', district: 'Kadıköy' }],
  };
}


/**
 * A purchasable package of any type, with the per-type invariants the database
 * CHECK also insists on already satisfied.
 */
export async function createOfferPackage(
  prisma: PrismaClient,
  options: {
    type?: OfferPackageType;
    name?: string;
    priceAmount?: number;
    creditAmount?: number;
    quotaCredits?: number;
    dailyOfferLimit?: number | null;
    periodDays?: number;
    isActive?: boolean;
    scopeCategoryIds?: string[];
  } = {},
) {
  const suffix = uniqueSuffix();
  const type = options.type ?? OfferPackageType.ONE_TIME_CREDITS;
  const isOneTime = type === OfferPackageType.ONE_TIME_CREDITS;

  return prisma.offerCreditPackage.create({
    data: {
      name: `${options.name ?? 'Paket'} ${suffix}`,
      slug: `paket-${suffix}`,
      type,
      creditAmount: isOneTime ? (options.creditAmount ?? 10) : 0,
      quotaCredits:
        type === OfferPackageType.MONTHLY_QUOTA ? (options.quotaCredits ?? 20) : null,
      periodDays: isOneTime ? null : (options.periodDays ?? 30),
      dailyOfferLimit:
        type === OfferPackageType.CATEGORY_UNLIMITED
          ? (options.dailyOfferLimit ?? null)
          : null,
      priceAmount: options.priceAmount ?? 100_000,
      currency: 'TRY',
      isActive: options.isActive ?? true,
      ...(options.scopeCategoryIds?.length
        ? {
            scopeCategories: {
              create: options.scopeCategoryIds.map((categoryId) => ({ categoryId })),
            },
          }
        : {}),
    },
    include: { scopeCategories: true },
  });
}

/**
 * A bought period, written straight to the table.
 *
 * Tests that are about the *settlement* path go through a payment instead; this
 * is for the many cases whose subject is what an already-held period does.
 * `scopeCategoryIds` are written as selected rows — expansion is the settlement
 * path's job and is asserted there.
 */
export async function createEntitlement(
  prisma: PrismaClient,
  options: {
    providerId: string;
    packageId: string;
    type: OfferPackageType;
    startAt?: Date;
    endAt?: Date;
    quotaCredits?: number | null;
    remainingQuota?: number | null;
    dailyOfferLimit?: number | null;
    status?: ProviderEntitlementStatus;
    autoRenewEnabled?: boolean;
    paymentMethodReference?: string | null;
    periodIndex?: number;
    scopeCategoryIds?: string[];
  },
) {
  const startAt = options.startAt ?? new Date(Date.now() - 60_000);
  const endAt = options.endAt ?? new Date(startAt.getTime() + 30 * 24 * 60 * 60 * 1000);
  const isQuota = options.type === OfferPackageType.MONTHLY_QUOTA;
  const quota = isQuota ? (options.quotaCredits ?? 20) : null;

  const categories = options.scopeCategoryIds?.length
    ? await prisma.serviceCategory.findMany({
        where: { id: { in: options.scopeCategoryIds } },
        select: { id: true, name: true, kind: true },
      })
    : [];

  return prisma.providerPackageEntitlement.create({
    data: {
      providerId: options.providerId,
      packageId: options.packageId,
      type: options.type,
      packageNameSnapshot: `Paket ${uniqueSuffix()}`,
      priceAmountSnapshot: 100_000,
      currencySnapshot: 'TRY',
      quotaCreditsSnapshot: quota,
      remainingQuota: isQuota ? (options.remainingQuota ?? quota) : null,
      dailyOfferLimitSnapshot: options.dailyOfferLimit ?? null,
      periodDaysSnapshot: 30,
      startAt,
      endAt,
      status: options.status ?? ProviderEntitlementStatus.ACTIVE,
      periodIndex: options.periodIndex ?? 0,
      autoRenewEnabled: options.autoRenewEnabled ?? false,
      autoRenewConsentAt: options.autoRenewEnabled ? new Date() : null,
      paymentMethodReference: options.paymentMethodReference ?? null,
      ...(categories.length
        ? {
            scopes: {
              create: categories.map((category) => ({
                categoryId: category.id,
                categoryNameSnapshot: category.name,
                categoryKindSnapshot: category.kind,
                selected: true,
              })),
            },
          }
        : {}),
    },
    include: { scopes: true },
  });
}

// ── Vitrin phase two ────────────────────────────────────────────────────────

/**
 * A vitrin package, written straight to the catalogue.
 *
 * The slug carries the reserved prefix because the database insists on it: a
 * CHECK refuses a `ShowcasePackage` slug that does not begin with `vitrin-`, and
 * a second CHECK refuses an `OfferCreditPackage` slug that does. The pair is
 * what stops one payment-provider variant standing for two different products.
 */
export async function createShowcasePackage(
  prisma: PrismaClient,
  options: {
    priceAmount?: number;
    durationDays?: number;
    allowedCardKind?: ShowcaseCardKind | null;
    maxAreas?: number | null;
    isActive?: boolean;
    name?: string;
    freeOfferCount?: number;
  } = {},
) {
  const suffix = uniqueSuffix();

  return prisma.showcasePackage.create({
    data: {
      name: `${options.name ?? 'Vitrin Paketi'} ${suffix}`,
      slug: `vitrin-test-${suffix}`,
      priceAmount: options.priceAmount ?? 49_900,
      currency: 'TRY',
      durationDays: options.durationDays ?? 30,
      allowedCardKind: options.allowedCardKind ?? null,
      maxAreas: options.maxAreas ?? null,
      isActive: options.isActive ?? true,
      ...(options.freeOfferCount !== undefined ? { freeOfferCount: options.freeOfferCount } : {}),
    },
  });
}

/**
 * An approved card with one approved version and its areas — the state every
 * placement test needs and none of them is about reaching.
 *
 * Written directly rather than driven through the authoring endpoints for the
 * reason `createEntitlement` exists: the review lifecycle has its own specs, and
 * replaying it in every placement case would make those cases fail for reasons
 * that are somebody else's.
 */
export async function createApprovedShowcaseCard(
  prisma: PrismaClient,
  options: {
    providerId: string;
    categoryId: string;
    kind?: ShowcaseCardKind;
    title?: string;
    areas?: Array<{ city: string; district?: string | null; neighborhood?: string | null }>;
    listedServicePriceAmount?: number | null;
    responseSlaUrgentHours?: number;
    responseSlaNormalHours?: number;
    /** The defaults are deliberately below the index-eligibility thresholds (SEO-003). */
    summary?: string;
    scopeIncluded?: string[];
    scopeExcluded?: string[];
  },
) {
  const suffix = uniqueSuffix();
  const kind = options.kind ?? 'SERVICE';
  const areas = options.areas ?? [{ city: 'İstanbul', district: 'Kadıköy' }];
  const now = new Date();

  const card = await prisma.showcaseCard.create({
    data: {
      providerId: options.providerId,
      kind,
      categoryId: options.categoryId,
      status: 'APPROVED',
    },
  });

  const version = await prisma.showcaseCardVersion.create({
    data: {
      cardId: card.id,
      versionNumber: 1,
      kindSnapshot: kind,
      title: options.title ?? `Vitrin kartı ${suffix}`,
      summary: options.summary ?? `Test vitrin kartı ${suffix} açıklaması.`,
      scopeIncluded: options.scopeIncluded ?? ['Keşif', 'Montaj'],
      scopeExcluded: options.scopeExcluded ?? ['Malzeme bedeli'],
      listedServicePriceAmount:
        kind === 'SERVICE' ? (options.listedServicePriceAmount ?? 150_000) : null,
      listedServiceCurrency: 'TRY',
      responseSlaUrgentHours: options.responseSlaUrgentHours ?? 3,
      responseSlaNormalHours: options.responseSlaNormalHours ?? 24,
      priceTermsVersion: 'v1',
      priceTermsAcceptedAt: now,
      reviewStatus: 'APPROVED',
      submittedAt: now,
      publishedAt: now,
      areas: {
        create: areas.map((area) =>
          toShowcaseAreaRow({
            city: area.city,
            district: area.district ?? null,
            neighborhood: area.neighborhood ?? null,
          }),
        ),
      },
    },
  });

  await prisma.showcaseCard.update({
    where: { id: card.id },
    data: { liveVersionId: version.id },
  });

  return { card, version };
}

/**
 * One price-responsibility acceptance, written straight to the table.
 *
 * The endpoint refuses anything but the version in force, which is correct and
 * makes it useless for the case this suite most needs to build: a card whose
 * only acceptance names *superseded* terms — the state a bump produces. So this
 * writes the row, and every test that needs a current acceptance goes through
 * the endpoint instead.
 */
export async function acceptShowcasePriceTerms(
  prisma: PrismaClient,
  options: {
    providerId: string;
    cardId: string;
    userId: string;
    termsVersion?: string;
    termsText?: string;
    acceptedAt?: Date;
  },
) {
  return prisma.showcaseCardPriceTermsAcceptance.create({
    data: {
      providerId: options.providerId,
      cardId: options.cardId,
      acceptedByUserId: options.userId,
      termsVersion: options.termsVersion ?? SHOWCASE_PRICE_TERMS_VERSION,
      termsTextSnapshot: options.termsText ?? SHOWCASE_PRICE_TERMS_TEXT,
      ...(options.acceptedAt ? { acceptedAt: options.acceptedAt } : {}),
    },
  });
}

/**
 * A settled vitrin purchase and the live run it produced.
 *
 * Goes through `ShowcasePlacementService.createForPurchase` rather than writing
 * the rows by hand, so every test that starts from "this card is on the air"
 * starts from a placement built by the same code a real payment builds — the
 * shelves included. A hand-written fixture would be a second definition of what
 * a placement is, and the first thing to drift.
 */
export async function createLiveShowcasePlacement(
  ctx: TestContext,
  options: {
    providerId: string;
    cardId: string;
    versionId: string;
    packageId: string;
    durationDays?: number;
    paidAt?: Date;
    /**
     * The acceptance this run was sold under. Defaults to a freshly written one
     * naming the version in force — which is what an ordinary sale produces.
     * Tests about a terms bump pass an older acceptance instead.
     */
    acceptanceId?: string;
  },
) {
  const pkg = await ctx.prisma.showcasePackage.findUniqueOrThrow({
    where: { id: options.packageId },
  });
  const paidAt = options.paidAt ?? new Date();

  // Reused when the caller has already accepted for this card, because the
  // unique index means a card has one acceptance per version and a fixture that
  // insisted on writing its own would fail on the second call rather than
  // describing the same state.
  const acceptanceId =
    options.acceptanceId ??
    (
      (await ctx.prisma.showcaseCardPriceTermsAcceptance.findUnique({
        where: {
          cardId_termsVersion: {
            cardId: options.cardId,
            termsVersion: SHOWCASE_PRICE_TERMS_VERSION,
          },
        },
      })) ??
      (await acceptShowcasePriceTerms(ctx.prisma, {
        providerId: options.providerId,
        cardId: options.cardId,
        userId: (
          await ctx.prisma.providerProfile.findUniqueOrThrow({
            where: { id: options.providerId },
            select: { userId: true },
          })
        ).userId!,
      }))
    ).id;

  const purchase = await ctx.prisma.packagePurchase.create({
    data: {
      providerId: options.providerId,
      kind: 'SHOWCASE_PACKAGE',
      showcasePackageId: pkg.id,
      showcaseCardId: options.cardId,
      showcaseCardVersionId: options.versionId,
      durationDaysSnapshot: options.durationDays ?? pkg.durationDays,
      freeOfferCountSnapshot: pkg.freeOfferCount,
      creditAmountSnapshot: 0,
      priceAmountSnapshot: pkg.priceAmount,
      currencySnapshot: pkg.currency,
      packageNameSnapshot: pkg.name,
      showcasePriceTermsAcceptanceId: acceptanceId,
      status: 'PAID',
      paidAt,
      paymentProvider: 'mock',
    },
  });

  const placements = ctx.app.get(ShowcasePlacementService);
  const { placementId } = await ctx.prisma.$transaction((tx) =>
    placements.createForPurchase(
      tx,
      {
        id: purchase.id,
        providerId: purchase.providerId,
        showcasePackageId: pkg.id,
        showcaseCardId: options.cardId,
        showcaseCardVersionId: options.versionId,
        freeOfferCountSnapshot: pkg.freeOfferCount,
        durationDaysSnapshot: purchase.durationDaysSnapshot ?? pkg.durationDays,
        packageNameSnapshot: purchase.packageNameSnapshot,
        priceAmountSnapshot: purchase.priceAmountSnapshot,
        currencySnapshot: purchase.currencySnapshot,
        showcasePriceTermsAcceptanceId: acceptanceId,
      },
      paidAt,
    ),
  );

  return {
    purchase,
    placement: await ctx.prisma.showcasePlacement.findUniqueOrThrow({
      where: { id: placementId },
      include: { shelves: true },
    }),
  };
}

/**
 * Proves a telephone number the way the vitrin lead flow requires.
 *
 * The real flow sends a code by SMS and the customer types it back. The suite
 * cannot read an SMS, so it writes the row the verified step would have left:
 * consumed, unbound to any request, and recent. That is exactly what
 * `findRedeemableVerification` looks for, so the lead endpoint redeems it the
 * same way it redeems a real one — and binds it, which is what makes it
 * single-use here too.
 */
export async function proveShowcaseLeadPhone(prisma: PrismaClient, phone: string) {
  const now = new Date();

  return prisma.phoneVerification.create({
    data: {
      normalizedPhone: normalizePhoneNumber(phone),
      // Never checked on this path: the row is already consumed, and the code
      // is what `verifyStandaloneCode` compares before consuming it.
      codeHash: 'test-consumed',
      expiresAt: new Date(now.getTime() + 5 * 60 * 1000),
      consumedAt: now,
      requestId: null,
    },
  });
}

/** The body the public lead endpoint takes, with everything a valid one needs. */
export function showcaseLeadPayload(
  categorySlug: string,
  overrides: Record<string, unknown> = {},
) {
  const suffix = uniqueSuffix();
  // SERVICE-AREA-001: as serviceRequestPayload — the district's first listed
  // neighbourhood unless the case names its own (or null).
  const city = typeof overrides.city === 'string' ? overrides.city : 'İstanbul';
  const district = typeof overrides.district === 'string' ? overrides.district : 'Kadıköy';

  return {
    categorySlug,
    urgencyBucket: 'NORMAL',
    customerName: `Vitrin Müşterisi ${suffix}`,
    customerPhone: `0555777${suffix.padStart(4, '0')}`,
    customerEmail: `vitrin-${suffix}@example.test`,
    city: 'İstanbul',
    district: 'Kadıköy',
    neighborhood: listNeighborhoods(city, district)[0] ?? null,
    description: 'Vitrin kartından gönderilen test talebi.',
    answers: [],
    ...overrides,
  };
}

/**
 * A settled package-first purchase and the AVAILABLE right it granted.
 *
 * Goes through `ShowcaseEntitlementService.grantForPurchase` for the reason
 * `createLiveShowcasePlacement` goes through the placement service: a right
 * built by the code a real settlement runs, not a second definition of one.
 * The acceptance is upserted because a business has one per version.
 */
export async function createShowcaseEntitlement(
  ctx: TestContext,
  options: { providerId: string; userId: string; packageId: string; paidAt?: Date },
) {
  const pkg = await ctx.prisma.showcasePackage.findUniqueOrThrow({
    where: { id: options.packageId },
  });
  const paidAt = options.paidAt ?? new Date();
  const acceptance = await ctx.prisma.showcasePackageTermsAcceptance.upsert({
    where: {
      providerId_termsVersion: {
        providerId: options.providerId,
        termsVersion: SHOWCASE_PRICE_TERMS_VERSION,
      },
    },
    update: {},
    create: {
      providerId: options.providerId,
      termsVersion: SHOWCASE_PRICE_TERMS_VERSION,
      termsTextSnapshot: SHOWCASE_PRICE_TERMS_TEXT,
      acceptedByUserId: options.userId,
    },
  });
  const purchase = await ctx.prisma.packagePurchase.create({
    data: {
      providerId: options.providerId,
      kind: 'SHOWCASE_PACKAGE',
      showcasePackageId: pkg.id,
      durationDaysSnapshot: pkg.durationDays,
      freeOfferCountSnapshot: pkg.freeOfferCount,
      creditAmountSnapshot: 0,
      priceAmountSnapshot: pkg.priceAmount,
      currencySnapshot: pkg.currency,
      packageNameSnapshot: pkg.name,
      showcasePackageTermsAcceptanceId: acceptance.id,
      status: 'PAID',
      paidAt,
      paymentProvider: 'mock',
    },
  });

  const entitlements = ctx.app.get(ShowcaseEntitlementService);
  const { entitlementId } = await ctx.prisma.$transaction((tx) =>
    entitlements.grantForPurchase(
      tx,
      {
        id: purchase.id,
        providerId: purchase.providerId,
        showcasePackageId: pkg.id,
        durationDaysSnapshot: pkg.durationDays,
        freeOfferCountSnapshot: pkg.freeOfferCount,
        packageNameSnapshot: purchase.packageNameSnapshot,
        priceAmountSnapshot: purchase.priceAmountSnapshot,
        currencySnapshot: purchase.currencySnapshot,
        showcasePackageTermsAcceptanceId: acceptance.id,
      },
      paidAt,
    ),
  );

  return {
    purchase,
    entitlement: await ctx.prisma.showcaseEntitlement.findUniqueOrThrow({
      where: { id: entitlementId },
    }),
  };
}

/**
 * Text that clears an index-eligibility threshold (SEO-003) by `chars`
 * meaningful characters — letters only, so no whitespace or punctuation is
 * doing the counting. Distinct per call when `salt` is given, for a card whose
 * summary must not be a sibling's copy.
 */
export function indexEligibleText(chars: number, salt = ''): string {
  const sentence = 'Kadıköy ve çevresinde on yılı aşkın süredir klima bakımı, montajı ve arıza onarımı yapıyoruz. ';
  let text = salt ? `${salt}. ` : '';
  while (text.replace(/[^\p{L}\p{N}]/gu, '').length < chars) text += sentence;
  return text.trim();
}

/** A scope that clears the card rule: three distinct inclusions and one exclusion. */
export const INDEX_ELIGIBLE_SCOPE = {
  scopeIncluded: ['Filtre temizliği', 'Gaz basıncı kontrolü', 'Drenaj hattı kontrolü'],
  scopeExcluded: ['Gaz dolumu'],
};

/**
 * A staff account holding exactly the permissions named — the fixture every
 * RBAC test is built from.
 *
 * `UserRole.ADMIN` with one role: that is the shape a real operations account
 * has, and it is the shape the guards are supposed to admit. Passing no
 * permission produces the other case the guards must handle — a staff account
 * that exists, can sign in, and cannot open the panel.
 */
/**
 * SHOWCASE-ALLOWANCE-004 — rewrites the quota facts of a grant that the
 * `OfferAllowanceGrant_guard` trigger makes immutable, with triggers off for
 * this one statement. A fixture for the shapes only the 101 migration's
 * backfill could produce (a rollout-era grant counting legacy answers); no
 * application path can do this, which is the point of the trigger.
 */
export async function rewriteGrantFixture(
  prisma: PrismaClient,
  placementId: string,
  data: { quotaTotal: number; quotaUsed: number },
) {
  const [, grant] = await prisma.$transaction([
    prisma.$executeRawUnsafe('SET LOCAL session_replication_role = replica'),
    prisma.offerAllowanceGrant.update({ where: { showcasePlacementId: placementId }, data }),
  ]);
  return grant;
}

export async function createAdminWithPermissions(
  prisma: PrismaClient,
  permissions: AdminPermission[],
  options: { roleActive?: boolean } = {},
) {
  const suffix = uniqueSuffix();
  const superAdmin = await createUser(prisma, { role: UserRole.SUPER_ADMIN });
  const admin = await createUser(prisma, { role: UserRole.ADMIN });

  const role = await prisma.adminRole.create({
    data: {
      key: `role-${suffix}`,
      name: `Role ${suffix}`,
      isActive: options.roleActive ?? true,
      createdById: superAdmin.id,
      permissions: { create: permissions.map((permission) => ({ permission })) },
    },
    select: { id: true, key: true },
  });

  await prisma.adminRoleAssignment.create({
    data: { userId: admin.id, roleId: role.id, assignedById: superAdmin.id },
  });

  return { admin, superAdmin, role };
}

/**
 * Every HTTP route the booted application actually serves, read from Express's
 * own router rather than from a list somebody maintains.
 *
 * This is what makes the route/permission map a contract instead of a
 * document: a route that exists but is not mapped, and a mapping that names no
 * route, are both visible from here.
 */
export function listRegisteredRoutes(app: INestApplication): { method: string; path: string }[] {
  const instance = app.getHttpAdapter().getInstance() as {
    _router?: { stack?: { route?: { path?: unknown; methods?: Record<string, boolean> } }[] };
    router?: { stack?: { route?: { path?: unknown; methods?: Record<string, boolean> } }[] };
  };
  const stack = instance._router?.stack ?? instance.router?.stack ?? [];
  const routes: { method: string; path: string }[] = [];

  for (const layer of stack) {
    const route = layer.route;
    if (!route || typeof route.path !== 'string') {
      continue;
    }
    for (const [method, enabled] of Object.entries(route.methods ?? {})) {
      if (enabled && method !== '_all') {
        routes.push({ method: method.toUpperCase(), path: route.path });
      }
    }
  }

  return routes;
}

/**
 * A declared canonical business registration for a provider (CMP-006 PR-C),
 * written through the same writer the application and the provider's own
 * route use — so the mask, the fingerprint and the history row are the real
 * ones. Defaults to a TAX_NUMBER unique to this call.
 */
export async function declareBusinessRegistration(
  prisma: PrismaClient,
  providerId: string,
  options: { type?: BusinessRegistrationType; number?: string | null; actorUserId?: string | null } = {},
) {
  const type = options.type ?? BusinessRegistrationType.TAX_NUMBER;
  const declaration =
    type === BusinessRegistrationType.NONE_DECLARED
      ? { type, numberCanonical: null }
      : { type, numberCanonical: options.number ?? `9${uniqueSuffix().padStart(9, '0').slice(-9)}` };
  return prisma.$transaction((tx) =>
    writeBusinessRegistration(tx, {
      providerId,
      declaration: declaration as NormalizedBusinessRegistration,
      actorKind: 'PROVIDER',
      actorUserId: options.actorUserId ?? null,
    }),
  );
}

/**
 * A provider the promotion eligibility gate answers ELIGIBLE for: an owning
 * account with both proofs, an approved profile and a declared registration of
 * its own. Campaign specs whose subject is not the gate start from here.
 */
export async function makePromotionEligible(prisma: PrismaClient, providerId: string) {
  const provider = await prisma.providerProfile.findUniqueOrThrow({ where: { id: providerId }, select: { userId: true } });
  if (provider.userId) {
    await prisma.user.update({
      where: { id: provider.userId },
      data: { emailVerifiedAt: new Date(), phoneVerifiedAt: new Date() },
    });
  }
  await declareBusinessRegistration(prisma, providerId);
}

/**
 * The stored row of a request the public endpoint has just created. Its answer
 * names the request and no more, so what was written is asserted here.
 */
export function storedRequest(prisma: PrismaClient, response: { body: { id: string } }) {
  return prisma.serviceRequest.findUniqueOrThrow({ where: { id: response.body.id } });
}

/** Books critical mail in a transaction of its own and delivers it, as a commit's caller does. */
export async function bookAndDeliver(
  ctx: Pick<TestContext, 'app' | 'prisma'>,
  book: (tx: Prisma.TransactionClient) => Promise<string[]>,
): Promise<string[]> {
  const keys = await ctx.prisma.$transaction(book);
  await ctx.app.get(CriticalMailOutbox).deliverNow(keys);
  return keys;
}
