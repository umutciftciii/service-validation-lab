import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import {
  AdminPermission,
  CreditTransactionType,
  NumberedEntityType,
  OfferPackageType,
  PackagePurchaseCreditHoldStatus,
  PackagePurchaseKind,
  PackagePurchaseStatus,
  Prisma,
  ShowcasePlacementStatus,
  UserRole,
  SourceChannel,
  RecordAuditAction,
  RecordAuditEntity,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AuditPageQueryDto } from '../../common/admin-audit';
import { readRecordAudit, recordAudit, statusChange } from '../../common/record-audit';
import { CREDIT_LEDGER_INTEGER_MAX } from '../../common/credit-limits';
import type { RequestMeta } from '../../common/request-meta';
import { runSerializable } from '../../common/serializable-transaction';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertPackageIsPurchasable,
  grantEntitlementForPurchase,
} from '../entitlements/entitlement-grant';
import {
  assertMockCheckoutPermitted,
  assertMockSettlementPermitted,
} from '../payments/mock-payment-availability';
import { resolvePaymentProviderKind } from '../payments/payment-provider.config';
import { CampaignEngineHooks } from '../campaigns/engine/campaign-engine.hooks';
import { CreditsService } from '../credits/credits.service';
import { CriticalMailOutbox, enqueuePurchaseNotice } from '../notifications/critical-mail-outbox.service';
import { NumberingService } from '../numbering/numbering.service';
import type { AuthUser } from '../auth/auth.types';
import { mayEmbed } from '../auth/embedded-permissions';
import { purchaseTermsEvidenceOmit } from '../purchase-terms/purchase-terms.projection';
import { PurchaseTermsService } from '../purchase-terms/purchase-terms.service';
import { ShowcaseEntitlementService } from '../showcase/showcase-entitlement.service';
import {
  SHOWCASE_ENTITLEMENT_EFFECTIVE_STATUSES,
  type ShowcaseEntitlementEffectiveStatus,
  showcaseEntitlementEffectiveWhere,
  showcaseEntitlementViewSelect,
  toShowcaseEntitlementView,
} from '../showcase/showcase-entitlement-status';
import { ShowcasePlacementService } from '../showcase/showcase-placement.service';
import { CreatePackagePurchaseDto } from './dto/create-package-purchase.dto';
import { MockPackagePaymentDto } from './dto/mock-package-payment.dto';
import { UpdatePackagePurchaseStatusDto } from './dto/update-package-purchase-status.dto';
import { logShowcaseAllowanceGranted } from '../offer-allowances/offer-allowance-events';
import { purchaseFreeOfferCount } from '../offer-allowances/offer-allowance-ledger';

export type AdminPurchaseFilters = {
  status?: PackagePurchaseStatus;
  providerId?: string;
  packageId?: string;
  /**
   * API-SHOWCASE-PACKAGE-PURCHASES-FILTER-001: the vitrin package a purchase
   * bought. `packageId` is the credit package's; the two never match the same
   * row (a CHECK makes a purchase exactly one kind).
   */
  showcasePackageId?: string;
  /**
   * API-HARDENING-001: `OPEN` lists only captured payments whose credit is
   * held; `ANY` every purchase that ever had a hold. Anything else is refused.
   */
  creditHold?: string;
};

export const PURCHASE_CREDIT_HOLD_OPEN = 'PURCHASE_CREDIT_HOLD_OPEN';

/** The admin list's page size when one is asked for without a size, and the most a page holds. */
export const PACKAGE_PURCHASE_PAGE_DEFAULT_SIZE = 25;
export const PACKAGE_PURCHASE_PAGE_MAX_SIZE = 100;

export type AdminPurchasePaging = { page?: number; pageSize?: number };

@Injectable()
export class PackagePurchasesService implements OnModuleInit {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CreditsService) private readonly creditsService: CreditsService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(CriticalMailOutbox) private readonly criticalMail: CriticalMailOutbox,
    @Inject(ShowcasePlacementService) private readonly placements: ShowcasePlacementService,
    @Inject(ShowcaseEntitlementService)
    private readonly entitlements: ShowcaseEntitlementService,
    @Inject(CampaignEngineHooks) private readonly campaignHooks: CampaignEngineHooks,
    @Inject(PurchaseTermsService) private readonly purchaseTerms: PurchaseTermsService,
  ) {}

  /** The mock settlement path mirrors the webhook's and raises the same campaign event (CMP-002 S2B2). */
  onModuleInit() {
    this.campaignHooks.registerFactWriter('PACKAGE_PAYMENT_SUCCEEDED', {
      module: 'package-purchases-mock',
      role: UserRole.PROVIDER,
    });
    // CMP-006 PR-D: every purchase row is written here, and the provider
    // account's own routes (checkout, package purchase) are the web
    // application's — they stamp WEB on the row, which the settlement's event
    // inherits.
    this.campaignHooks.registerChannelSource('PACKAGE_PAYMENT_SUCCEEDED', SourceChannel.WEB, {
      module: 'package-purchases',
    });
  }

  /**
   * Opens a PENDING purchase against an active credit package.
   *
   * The package is always resolved server-side and its credit amount, price and
   * currency are snapshotted onto the row: a client says which package it
   * wants and nothing about what that package costs or is worth.
   *
   * `payment` is supplied only by the checkout flow (payments.service.ts), which
   * needs the provider kind and its own correlation token written in the same
   * statement that creates the row — a purchase that briefly exists without a
   * reference is a purchase a webhook could not match. Callers that omit it get
   * exactly the behaviour this method has always had.
   *
   * CMP-006 PR-A. While the purchase-terms gate is open this is also where the
   * acceptance is enforced, for both routes that reach it: the request must
   * carry a ticked box for the served version, only the provider account
   * itself may accept, and the acceptance is inserted in the same transaction
   * as the purchase — acceptance first, under an id minted here, then the
   * purchase marked `termsAcceptanceRequired`. The database refuses the
   * purchase without the acceptance and the acceptance without the purchase
   * (see migration 20260922210000). With the gate closed nothing here runs:
   * no row, no column and no check differ from before.
   */
  async createProviderPurchase(
    providerId: string,
    dto: CreatePackagePurchaseDto,
    payment?: { provider: string; reference: string },
    /**
     * `channel` (CMP-006 PR-D) is the channel of the route that received the
     * request, never anything the request says. It is recorded on the row only
     * when the actor is the provider account itself; an operator acting for a
     * business, and a caller with no actor, leave it UNKNOWN.
     */
    actor?: { user: AuthUser; meta: RequestMeta; channel?: SourceChannel },
  ) {
    // G-02: a purchase with no payment attached, or one opened against the mock
    // provider, can only ever be settled by the in-app mock form.
    if (!payment || payment.provider === 'mock') {
      assertMockCheckoutPermitted();
    }

    const terms = this.purchaseTerms.requireAcceptance(dto);
    if (terms && actor?.user.role !== UserRole.PROVIDER) {
      // An operator may read a business's screens but may not agree to terms
      // on its behalf — the same rule the vitrin acceptances follow.
      throw new ForbiddenException('Only the provider account can accept the purchase terms');
    }

    await this.ensureProviderExists(providerId);
    const creditPackage = await this.prisma.offerCreditPackage.findFirst({
      where: { id: normalizeRequiredString(dto.packageId, 'Package ID'), isActive: true },
    });

    if (!creditPackage) {
      throw new BadRequestException('Active credit package not found');
    }

    return this.prisma.$transaction(async (tx) => {
      // Refuses a period package the provider is not in a position to buy —
      // a second queued period, or an unlimited scope another live package of
      // theirs already covers. Checked before the purchase row exists, because
      // this is the last point at which refusing is free. A ONE_TIME_CREDITS
      // package passes straight through, exactly as before.
      await assertPackageIsPurchasable(tx, {
        providerId,
        pkg: creditPackage,
        now: new Date(),
      });

      // API-HARDENING-001: a credit package whose credits would not fit under
      // the ledger's integer column is refused while refusing is still free —
      // before a purchase row exists and before any payment page opens. This
      // is advisory (the balance can still grow before the money settles);
      // the settlement paths below re-check it in their own transaction.
      if (creditPackage.type === OfferPackageType.ONE_TIME_CREDITS) {
        await this.creditsService.assertCreditHeadroom(tx, providerId, creditPackage.creditAmount);
      }

      const purchaseNumber = await this.numbering.generateDisplayNumber(
        tx,
        NumberedEntityType.PACKAGE_PURCHASE,
      );

      let evidence: { id: string; acceptanceId: string } | null = null;
      if (terms && actor) {
        const id = randomUUID();
        const acceptance = await this.purchaseTerms.recordAcceptance(tx, {
          purchaseId: id,
          userId: actor.user.id,
          terms,
          meta: actor.meta,
        });
        evidence = { id, acceptanceId: acceptance.id };
      }

      return tx.packagePurchase.create({
        data: {
          ...(evidence
            ? {
                id: evidence.id,
                termsAcceptanceRequired: true,
                purchaseTermsAcceptanceId: evidence.acceptanceId,
              }
            : {}),
          providerId,
          packageId: creditPackage.id,
          purchaseNumber,
          sourceChannel:
            actor?.user.role === UserRole.PROVIDER ? (actor.channel ?? SourceChannel.UNKNOWN) : SourceChannel.UNKNOWN,
          creditAmountSnapshot: creditPackage.creditAmount,
          priceAmountSnapshot: creditPackage.priceAmount,
          currencySnapshot: creditPackage.currency,
          packageNameSnapshot: creditPackage.name,
          providerNote: normalizeNullableString(dto.providerNote),
          ...(payment
            ? { paymentProvider: payment.provider, paymentReference: payment.reference }
            : {}),
        },
        include: packagePurchaseInclude,
        omit: packagePurchaseOmit,
      });
    });
  }

  async listProviderPurchases(providerId: string) {
    await this.ensureProviderExists(providerId);

    return this.prisma.packagePurchase.findMany({
      where: { providerId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: packagePurchaseInclude,
      omit: packagePurchaseOmit,
    });
  }

  async getProviderPurchase(providerId: string, purchaseId: string) {
    const purchase = await this.prisma.packagePurchase.findFirst({
      where: { id: purchaseId, providerId },
      include: packagePurchaseInclude,
      omit: packagePurchaseOmit,
    });

    if (!purchase) {
      throw new NotFoundException('Package purchase not found');
    }

    return purchase;
  }

  /**
   * Settles a purchase through the in-app mock form.
   *
   * This endpoint hands out credits on nothing but a well-formed card shape, so
   * it may only ever act on a purchase the mock provider opened. A process
   * wired to a real payment provider has no business exposing it at all, and a
   * purchase opened against a hosted checkout must not be settleable from
   * inside the application while the provider still considers it open — that
   * would be free credit for anyone who could reach the endpoint.
   *
   * On production the endpoint does not exist at all (G-02): `mock` is the only
   * provider production boots with, so the provider check below cannot close it.
   */
  async mockPayProviderPurchase(providerId: string, purchaseId: string, dto: MockPackagePaymentDto) {
    assertMockSettlementPermitted();

    if (resolvePaymentProviderKind() !== 'mock') {
      throw new ConflictException(
        'Mock payment is disabled: this deployment settles credit packages through its payment provider',
      );
    }

    const payment = normalizeMockPayment(dto);
    const now = new Date();

    let notices: string[] = [];
    const settled = await runSerializable(
      this.prisma,
      async (tx) => {
        notices = [];
        const purchase = await tx.packagePurchase.findFirst({
          where: { id: purchaseId, providerId },
          include: packagePurchaseInclude,
          omit: packagePurchaseOmit,
        });

        if (!purchase) {
          throw new NotFoundException('Package purchase not found');
        }

        if (purchase.status === PackagePurchaseStatus.PAID) {
          throw new ConflictException('Package purchase is already paid');
        }

        if (purchase.status !== PackagePurchaseStatus.PENDING) {
          throw new ConflictException('Only pending package purchases can be paid');
        }

        // Belt and braces for a deployment that was switched back to `mock`
        // while purchases opened against a hosted checkout were still pending.
        if (purchase.paymentProvider !== null && purchase.paymentProvider !== 'mock') {
          throw new ConflictException(
            'This purchase was opened with a payment provider and cannot be settled by mock payment',
          );
        }

        if (payment.shouldFail) {
          const declined = await tx.packagePurchase.update({
            where: { id: purchase.id },
            data: {
              status: PackagePurchaseStatus.FAILED,
              failedAt: now,
              mockPaymentFailureReason: 'Mock payment declined: card number ends with 0000',
            },
            include: packagePurchaseInclude,
            omit: packagePurchaseOmit,
          });
          notices = await enqueuePurchaseNotice(tx, purchase.id);
          return declined;
        }

        /*
         * What a settled purchase produces depends on what was bought, and
         * exactly one of three things happens.
         *
         * A vitrin package grants a publication right (or, for a legacy
         * card-bound purchase, creates a placement) and moves no balance at
         * all — `creditAmountSnapshot` is zero by construction and a CHECK
         * refuses a vitrin row that carries credit. A ONE_TIME_CREDITS package
         * loads the ledger, exactly as it always has. A period package grants
         * an entitlement and touches no balance either: writing a zero-credit
         * ledger row for it would put a transaction in the provider's history
         * that says nothing happened.
         *
         * All of it happens inside this Serializable transaction, so a purchase
         * can never be PAID without whatever it bought existing beside it.
         *
         * This is the mock adapter's settlement path, and it branches the same
         * way the webhook does. Two settlement paths with one branching rule
         * between them would be one deploy away from the mock form quietly
         * doing something the real one does not.
         */
        if (purchase.kind === PackagePurchaseKind.SHOWCASE_PACKAGE) {
          if (!purchase.showcasePackageId || purchase.durationDaysSnapshot === null) {
            throw new ConflictException('This vitrin purchase is missing its package details');
          }

          if (purchase.showcaseCardId) {
            // Legacy, card-bound purchase opened before the package-first
            // flow: settles exactly as it always did, into a placement.
            if (!purchase.showcaseCardVersionId || !purchase.showcasePriceTermsAcceptanceId) {
              throw new ConflictException(
                'This vitrin purchase is missing its placement details',
              );
            }

            await this.placements.createForPurchase(
              tx,
              {
                id: purchase.id,
                providerId: purchase.providerId,
                showcasePackageId: purchase.showcasePackageId,
                showcaseCardId: purchase.showcaseCardId,
                showcaseCardVersionId: purchase.showcaseCardVersionId,
                durationDaysSnapshot: purchase.durationDaysSnapshot,
                freeOfferCountSnapshot: purchaseFreeOfferCount(purchase),
                packageNameSnapshot: purchase.packageNameSnapshot,
                priceAmountSnapshot: purchase.priceAmountSnapshot,
                currencySnapshot: purchase.currencySnapshot,
                showcasePriceTermsAcceptanceId: purchase.showcasePriceTermsAcceptanceId,
              },
              now,
            );
          } else {
            // Package-first: the money buys a right, and the right is spent
            // when the card is approved. No placement, no balance, no card yet.
            if (!purchase.showcasePackageTermsAcceptanceId) {
              throw new ConflictException('This vitrin purchase is missing its terms acceptance');
            }

            await this.entitlements.grantForPurchase(
              tx,
              {
                id: purchase.id,
                providerId: purchase.providerId,
                showcasePackageId: purchase.showcasePackageId,
                durationDaysSnapshot: purchase.durationDaysSnapshot,
                freeOfferCountSnapshot: purchaseFreeOfferCount(purchase),
                packageNameSnapshot: purchase.packageNameSnapshot,
                priceAmountSnapshot: purchase.priceAmountSnapshot,
                currencySnapshot: purchase.currencySnapshot,
                showcasePackageTermsAcceptanceId: purchase.showcasePackageTermsAcceptanceId,
              },
              now,
            );
          }

          const paidShowcase = await tx.packagePurchase.update({
            where: { id: purchase.id },
            data: {
              status: PackagePurchaseStatus.PAID,
              paidAt: now,
              mockPaymentReference: buildMockPaymentReference(now, purchase.id),
            },
            include: packagePurchaseInclude,
            omit: packagePurchaseOmit,
          });
          await this.campaignHooks.packagePaymentSucceeded(tx, purchase.providerId, purchase.id);
          notices = await enqueuePurchaseNotice(tx, purchase.id);
          return paidShowcase;
        }

        const isOneTime = purchase.package?.type === OfferPackageType.ONE_TIME_CREDITS;

        // API-HARDENING-001: bounded. A balance that would pass the ledger's
        // integer column is a 400 CREDIT_BALANCE_LIMIT_EXCEEDED, and because
        // it is thrown inside this transaction nothing it wrote survives — the
        // purchase stays PENDING with no ledger row, and paying again once the
        // balance has room settles it normally.
        const creditTransaction = isOneTime
          ? await this.creditsService.createProviderCreditTransactionInTransaction(
              tx,
              {
                providerId: purchase.providerId,
                type: CreditTransactionType.PACKAGE_PURCHASE,
                amount: purchase.creditAmountSnapshot,
                reason: `Mock package purchase: ${purchase.packageNameSnapshot}`,
                referenceType: 'PackagePurchase',
                referenceId: purchase.id,
              },
              { maxBalanceAfter: CREDIT_LEDGER_INTEGER_MAX },
            )
          : null;

        if (!isOneTime) {
          if (!purchase.packageId) {
            // Unrepresentable: `PackagePurchase_kind_matches_package` requires a
            // package on every OFFER_PACKAGE row, and the vitrin branch above
            // has already returned. Narrowed rather than asserted, because a
            // settlement is not a place to discover a null.
            throw new ConflictException('This purchase is missing its package');
          }

          await grantEntitlementForPurchase(tx, {
            providerId: purchase.providerId,
            purchaseId: purchase.id,
            paidAt: now,
            packageId: purchase.packageId,
            priceAmountSnapshot: purchase.priceAmountSnapshot,
            currencySnapshot: purchase.currencySnapshot,
            packageNameSnapshot: purchase.packageNameSnapshot,
            paymentProvider: purchase.paymentProvider ?? 'mock',
          });
        }

        const paid = await tx.packagePurchase.update({
          where: { id: purchase.id },
          data: {
            status: PackagePurchaseStatus.PAID,
            paidAt: now,
            mockPaymentReference: buildMockPaymentReference(now, purchase.id),
            ...(creditTransaction ? { creditTransactionId: creditTransaction.id } : {}),
          },
          include: packagePurchaseInclude,
          omit: packagePurchaseOmit,
        });

        // CMP-002 S2B2: the same campaign event the webhook raises, at the
        // same point — the purchase is PAID and whatever it bought exists —
        // and inside the same transaction. The mock form is the developer's
        // stand-in for a verified settlement (PAYMENT_PROVIDER=mock only), so
        // it must produce the same campaign outcome the real one would: a
        // durable PENDING event, evaluated later by the worker.
        await this.campaignHooks.packagePaymentSucceeded(tx, purchase.providerId, purchase.id);

        notices = await enqueuePurchaseNotice(tx, purchase.id);
        return paid;
      },
      { label: 'packagePurchases.mockPayProviderPurchase' },
    );

    if (settled.status === PackagePurchaseStatus.PAID && settled.kind === PackagePurchaseKind.SHOWCASE_PACKAGE) {
      const placement = await this.prisma.showcasePlacement.findUnique({
        where: { purchaseId: settled.id },
        select: { id: true, offerAllowanceGrant: { select: { quotaTotal: true } } },
      });
      if (placement?.offerAllowanceGrant) {
        logShowcaseAllowanceGranted(placement.id, placement.offerAllowanceGrant.quotaTotal);
      }
    }

    // After the commit, never inside it: a transaction that rolled back booked
    // nothing, and a transport failure cannot turn a loaded balance into a
    // failed HTTP response.
    await this.criticalMail.deliverNow(notices);

    return settled;
  }

  /**
   * The operator's purchase list (PACKAGE_PURCHASES_READ). The provider is
   * named by the purchase; its contact person and e-mail are the provider
   * list's (PROVIDERS_READ) — see {@link toAdminPurchase}.
   *
   * Without `paging` the answer is the whole filtered list, as it always was.
   * With it (`?page=` and/or `?pageSize=`) the answer is one page of the same
   * filtered set and its `total`, counted with the same predicate
   * ({@link adminPurchaseWhere}) — the vitrin package screen pages its sales
   * this way instead of reading every purchase and filtering them itself
   * (API-SHOWCASE-PACKAGE-PURCHASES-FILTER-001).
   */
  async listAdminPurchases(filters: AdminPurchaseFilters, viewer: AuthUser | null = null) {
    const where = adminPurchaseWhere(filters);
    const purchases = await this.prisma.packagePurchase.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: adminPurchaseInclude,
      omit: packagePurchaseOmit,
    });
    const scope = adminPurchaseEmbedScope(viewer);
    const now = new Date();
    return purchases.map((purchase) => toAdminPurchase(purchase, scope, now));
  }

  async listAdminPurchasesPage(
    filters: AdminPurchaseFilters,
    paging: AdminPurchasePaging,
    viewer: AuthUser | null = null,
  ) {
    const where = adminPurchaseWhere(filters);
    const page = paging.page ?? 1;
    const pageSize = paging.pageSize ?? PACKAGE_PURCHASE_PAGE_DEFAULT_SIZE;
    const [total, purchases] = await this.prisma.$transaction(
      [
        this.prisma.packagePurchase.count({ where }),
        this.prisma.packagePurchase.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
          include: adminPurchaseInclude,
          omit: packagePurchaseOmit,
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const scope = adminPurchaseEmbedScope(viewer);
    const now = new Date();
    return {
      items: purchases.map((purchase) => toAdminPurchase(purchase, scope, now)),
      total,
      page,
      pageSize,
      hasNextPage: page * pageSize < total,
    };
  }

  /**
   * The figures a filtered purchase list adds up to, counted by the database
   * over the same predicate as the list (PACKAGE_PURCHASES_READ). The vitrin
   * package's "Satış özeti" reads this with `?showcasePackageId=`: totals that
   * used to be summed in the browser over whatever rows it had fetched.
   *
   * - `byStatus` — purchases per payment status; their sum is `total`.
   * - `paidRevenue` — the purchase-time price of every PAID purchase, per
   *   currency. The same snapshot the list shows on each row.
   * - `activeRuns` — purchases whose run is ACTIVE and inside its window now.
   * - `manualReview` — purchases a provider refund/chargeback notice marked
   *   for manual review (`manualReviewAt` set). The list screen's notice used
   *   to count these in the browser over the whole list it fetched
   *   (ADMIN-BACKEND-TRUTH-002).
   * - `entitlements` — vitrin rights granted by these purchases, by their
   *   effective status ({@link effectiveShowcaseEntitlementStatus}); a legacy
   *   card-bound purchase settled straight into a run and has none.
   *
   * One REPEATABLE READ snapshot, one `now`: the figures describe one moment.
   */
  async summarizeAdminPurchases(filters: AdminPurchaseFilters) {
    const where = adminPurchaseWhere(filters);
    const now = new Date();
    const entitlementWhere = (status: ShowcaseEntitlementEffectiveStatus): Prisma.ShowcaseEntitlementWhereInput => ({
      AND: [{ purchase: where }, showcaseEntitlementEffectiveWhere(status, now)],
    });
    const [total, byStatus, revenue, activeRuns, manualReview, ...entitlementCounts] = await this.prisma.$transaction(
      [
        this.prisma.packagePurchase.count({ where }),
        this.prisma.packagePurchase.groupBy({ by: ['status'], where, _count: { _all: true }, orderBy: { status: 'asc' } }),
        this.prisma.packagePurchase.groupBy({
          by: ['currencySnapshot'],
          where: { AND: [where, { status: PackagePurchaseStatus.PAID }] },
          _sum: { priceAmountSnapshot: true },
          orderBy: { currencySnapshot: 'asc' },
        }),
        this.prisma.packagePurchase.count({
          where: {
            AND: [
              where,
              {
                showcasePlacement: {
                  is: { status: ShowcasePlacementStatus.ACTIVE, startAt: { lte: now }, endAt: { gt: now } },
                },
              },
            ],
          },
        }),
        this.prisma.packagePurchase.count({ where: { AND: [where, { manualReviewAt: { not: null } }] } }),
        ...SHOWCASE_ENTITLEMENT_EFFECTIVE_STATUSES.map((status) =>
          this.prisma.showcaseEntitlement.count({ where: entitlementWhere(status) }),
        ),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const statusCounts = Object.fromEntries(
      Object.values(PackagePurchaseStatus).map((status) => [status, 0]),
    ) as Record<PackagePurchaseStatus, number>;
    for (const row of byStatus as Array<{ status: PackagePurchaseStatus; _count: { _all: number } }>) {
      statusCounts[row.status] = row._count._all;
    }

    return {
      total,
      byStatus: statusCounts,
      paidRevenue: (revenue as Array<{ currencySnapshot: string; _sum: { priceAmountSnapshot: number | null } }>).map(
        (row) => ({ currency: row.currencySnapshot, amount: row._sum.priceAmountSnapshot ?? 0 }),
      ),
      activeRuns,
      manualReview,
      entitlements: Object.fromEntries(
        SHOWCASE_ENTITLEMENT_EFFECTIVE_STATUSES.map((status, index) => [status, entitlementCounts[index] as number]),
      ) as Record<ShowcaseEntitlementEffectiveStatus, number>,
      asOf: now,
    };
  }

  /**
   * One purchase for the operator (PACKAGE_PURCHASES_READ): the provider as in
   * the list, and the credit hold whole except `balanceAtOpen` — the
   * provider's balance when the hold opened, which is the ledger's
   * (FINANCE_LEDGER_READ).
   */
  async getAdminPurchase(id: string, viewer: AuthUser | null = null) {
    const purchase = await this.prisma.packagePurchase.findUnique({
      where: { id },
      include: adminPurchaseInclude,
      omit: packagePurchaseOmit,
    });

    if (!purchase) {
      throw new NotFoundException('Package purchase not found');
    }

    const scope = adminPurchaseEmbedScope(viewer);
    const creditHold = await this.readCreditHoldForAdmin(id);

    return {
      ...toAdminPurchase(purchase, scope, new Date()),
      webhookEvents: await this.readWebhookAttempts(id),
      creditHold: creditHold && !scope.ledger ? withoutBalanceAtOpen(creditHold) : creditHold,
    };
  }

  /**
   * The operator's whole view of a credit hold (API-HARDENING-001): the order
   * that captured the money, what it captured against what it should have
   * delivered, how many deliveries were refused, and how it closed.
   */
  private readCreditHoldForAdmin(purchaseId: string) {
    return this.prisma.packagePurchaseCreditHold.findUnique({
      where: { purchaseId },
      select: {
        status: true,
        reason: true,
        providerOrderId: true,
        chargedAmountMinor: true,
        currency: true,
        creditAmount: true,
        balanceAtOpen: true,
        openedAt: true,
        refusedDeliveries: true,
        lastRefusedAt: true,
        resolvedAt: true,
        creditTransactionId: true,
        openedEvent: { select: { eventName: true } },
        resolvedEvent: { select: { eventName: true } },
      },
    });
  }

  /**
   * What the provider's settlement notices did to this purchase, for the one
   * screen that has a use for it.
   *
   * A refused delivery and the redelivery that later settled it are the same
   * row, so the projection carries both ends: what the first refusal was, how
   * many deliveries it took, and when it resolved. That is the difference
   * between "this purchase is stuck" and "this purchase recovered", and an
   * operator cannot tell them apart from the purchase alone.
   *
   * Selected field by field on purpose. `eventKey` is left out because the
   * screen already shows the provider order id and nothing else needs it, and
   * there is nothing else on the row to leak: no payload, no signature, no
   * correlation token, no buyer detail — only short machine codes and times.
   */
  private readWebhookAttempts(purchaseId: string) {
    return this.prisma.paymentWebhookEvent.findMany({
      where: { purchaseId },
      orderBy: [{ createdAt: 'asc' }],
      select: {
        eventName: true,
        status: true,
        detail: true,
        attemptCount: true,
        firstFailureCode: true,
        firstFailureAt: true,
        lastAttemptAt: true,
        resolvedAt: true,
        createdAt: true,
      },
    });
  }

  /** Who closed this purchase by hand, and when (A-02). */
  async getAdminPurchaseHistory(id: string, query: AuditPageQueryDto | undefined, viewer: AuthUser) {
    const purchase = await this.prisma.packagePurchase.findUnique({ where: { id }, select: { id: true } });
    if (!purchase) {
      throw new NotFoundException('Package purchase not found');
    }
    return readRecordAudit(this.prisma, RecordAuditEntity.PACKAGE_PURCHASE, id, query, viewer);
  }

  async updateAdminPurchaseStatus(
    id: string,
    dto: UpdatePackagePurchaseStatusDto,
    viewer: AuthUser | null = null,
  ) {
    const status = normalizeManualStatus(dto.status);
    const now = new Date();
    let notices: string[] = [];

    // A-03: the checks and the write are one transaction, at the isolation
    // level the settlements run at. A payment landing at the same moment is
    // either seen here — and this is a 409 — or sees the purchase closed.
    const updated = await runSerializable(
      this.prisma,
      async (tx) => {
        notices = [];
        const purchase = await tx.packagePurchase.findUnique({
          where: { id },
          select: { id: true, status: true },
        });

        if (!purchase) {
          throw new NotFoundException('Package purchase not found');
        }

        if (purchase.status !== PackagePurchaseStatus.PENDING) {
          throw purchaseNotPendingException();
        }

        // API-HARDENING-001: an open credit hold is money the provider already
        // paid. Cancelling or expiring the purchase would hide it; the hold closes
        // by a settlement or by a reported refund, never by this button.
        const hold = await tx.packagePurchaseCreditHold.findUnique({
          where: { purchaseId: id },
          select: { status: true },
        });
        if (hold?.status === PackagePurchaseCreditHoldStatus.OPEN) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: PURCHASE_CREDIT_HOLD_OPEN,
            message: 'This purchase was paid and its credit is held; it cannot be cancelled or expired',
          });
        }

        const { count } = await tx.packagePurchase.updateMany({
          where: { id, status: PackagePurchaseStatus.PENDING },
          data: {
            status,
            adminNote: normalizeNullableString(dto.adminNote),
            ...(status === PackagePurchaseStatus.CANCELLED ? { cancelledAt: now } : {}),
            ...(status === PackagePurchaseStatus.EXPIRED ? { expiredAt: now } : {}),
          },
        });
        if (count !== 1) {
          throw purchaseNotPendingException();
        }

        if (viewer) {
          await recordAudit(tx, {
            entityType: RecordAuditEntity.PACKAGE_PURCHASE,
            entityId: id,
            action: RecordAuditAction.STATUS_CHANGED,
            changes: statusChange(PackagePurchaseStatus.PENDING, status),
            note: normalizeNullableString(dto.adminNote),
            actorId: viewer.id,
          });
        }

        // Booked with the write. Only a vitrin purchase an operator cancelled
        // owes a message: the provider's checkout is not going to complete. An
        // expiry simply lapsed. The admin note never travels.
        notices = await enqueuePurchaseNotice(tx, id);

        return tx.packagePurchase.findUniqueOrThrow({
          where: { id },
          include: adminPurchaseInclude,
          omit: packagePurchaseOmit,
        });
      },
      { label: 'packagePurchases.adminStatus' },
    );

    await this.criticalMail.deliverNow(notices);

    return toAdminPurchase(updated, adminPurchaseEmbedScope(viewer), now);
  }

  private async ensureProviderExists(providerId: string) {
    const provider = await this.prisma.providerProfile.findUnique({
      where: { id: providerId },
      select: { id: true },
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }
  }
}

/**
 * Which other domains an operator's purchase response may carry
 * (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001). The provider's own screens use
 * `packagePurchaseInclude` unprojected: it is their own contact.
 */
type AdminPurchaseEmbedScope = { providerContact: boolean; ledger: boolean };

function adminPurchaseEmbedScope(viewer: AuthUser | null): AdminPurchaseEmbedScope {
  return {
    providerContact: mayEmbed(viewer, AdminPermission.PROVIDERS_READ),
    ledger: mayEmbed(viewer, AdminPermission.FINANCE_LEDGER_READ),
  };
}

/**
 * The operator's projection of one purchase: the provider's contact only with
 * PROVIDERS_READ, and the vitrin right this purchase granted — if it granted
 * one — as its effective status (API-SHOWCASE-ENTITLEMENT-STATUS-001), never
 * the stored row. `showcaseEntitlement` is null for a credit package and for a
 * legacy card-bound vitrin purchase, which settled straight into a run.
 */
function toAdminPurchase<
  T extends {
    provider: { contactName: string; email: string | null };
    showcaseEntitlement: Parameters<typeof toShowcaseEntitlementView>[0] | null;
  },
>(purchase: T, scope: AdminPurchaseEmbedScope, now: Date) {
  const showcaseEntitlement = purchase.showcaseEntitlement
    ? toShowcaseEntitlementView(purchase.showcaseEntitlement, now)
    : null;
  if (scope.providerContact) return { ...purchase, showcaseEntitlement };
  const { contactName: _contactName, email: _email, ...provider } = purchase.provider;
  return { ...purchase, provider, showcaseEntitlement };
}

/**
 * The one filter behind the admin list, its page, its total and its summary.
 * Values are normalised here, so a blank parameter means "no filter" in all
 * four the same way.
 */
export function adminPurchaseWhere(filters: AdminPurchaseFilters): Prisma.PackagePurchaseWhereInput {
  const status = normalizeOptionalPurchaseStatus(filters.status);
  const providerId = normalizeNullableString(filters.providerId);
  const packageId = normalizeNullableString(filters.packageId);
  const showcasePackageId = normalizeNullableString(filters.showcasePackageId);
  const creditHold = normalizeNullableString(filters.creditHold);
  if (creditHold !== null && creditHold !== 'OPEN' && creditHold !== 'ANY') {
    throw new BadRequestException('creditHold must be OPEN or ANY');
  }

  return {
    ...(status ? { status } : {}),
    ...(providerId ? { providerId } : {}),
    ...(packageId ? { packageId } : {}),
    ...(showcasePackageId ? { showcasePackageId } : {}),
    ...(creditHold === 'OPEN' ? { creditHold: { is: { status: PackagePurchaseCreditHoldStatus.OPEN } } } : {}),
    ...(creditHold === 'ANY' ? { creditHold: { isNot: null } } : {}),
  };
}

function withoutBalanceAtOpen<T extends { balanceAtOpen: unknown }>(hold: T): Omit<T, 'balanceAtOpen'> {
  const { balanceAtOpen: _balance, ...rest } = hold;
  return rest;
}

const packagePurchaseInclude = {
  provider: {
    select: {
      id: true,
      businessName: true,
      contactName: true,
      email: true,
      city: true,
      district: true,
      status: true,
    },
  },
  package: {
    select: {
      id: true,
      name: true,
      slug: true,
      creditAmount: true,
      priceAmount: true,
      currency: true,
      isActive: true,
      type: true,
      quotaCredits: true,
      periodDays: true,
      dailyOfferLimit: true,
    },
  },
  /*
   * The vitrin half of the same row.
   *
   * Both catalogues travel on every projection rather than being selected by
   * `kind`, so a screen rendering a mixed list reads one shape: exactly one of
   * the two is non-null on any given row, and the CHECK constraint is what
   * makes that a guarantee rather than a convention.
   *
   * `ShowcasePackage.priceAmount` is what TakTick charges for the placement. It
   * is never rendered beside `ShowcaseCardVersion.listedServicePriceAmount`,
   * which is the provider's own price to their own customer and money this
   * platform does not touch — the two live on different tables under different
   * names precisely so no projection can confuse them.
   */
  showcasePackage: {
    select: {
      id: true,
      name: true,
      slug: true,
      priceAmount: true,
      currency: true,
      durationDays: true,
      allowedCardKind: true,
    },
  },
  showcaseCard: {
    select: {
      id: true,
      kind: true,
      status: true,
      category: { select: { id: true, name: true, slug: true } },
    },
  },
  showcasePlacement: {
    select: { id: true, status: true, startAt: true, endAt: true },
  },
  /*
   * API-HARDENING-001: whether this purchase's payment was captured while its
   * credit is held. On every projection — the provider's included — so a
   * screen can tell "paid, credit on hold" from an unpaid checkout and never
   * invite a second payment. Only facts about the provider's own money: no
   * order id, no event, no balance.
   */
  creditHold: {
    select: {
      status: true,
      chargedAmountMinor: true,
      currency: true,
      creditAmount: true,
      openedAt: true,
      resolvedAt: true,
    },
  },
} satisfies Prisma.PackagePurchaseInclude;

/** The operator's include: the shared one, plus the vitrin right's status columns. */
const adminPurchaseInclude = {
  ...packagePurchaseInclude,
  showcaseEntitlement: { select: showcaseEntitlementViewSelect },
} satisfies Prisma.PackagePurchaseInclude;

/**
 * The correlation token never leaves this process.
 *
 * It is minted for one purchase, handed to the payment provider as checkout
 * metadata, and matched back on the webhook. Nothing outside those two places
 * has a use for it, so no API response — provider's own, admin's, or otherwise
 * — carries it, and no screen can accidentally put it in a URL or a support
 * ticket. Every query that projects a purchase drops it here.
 */
export const packagePurchaseOmit = {
  paymentReference: true,
  ...purchaseTermsEvidenceOmit,
  // CMP-006 PR-B: the payment provider's own order total and currency are the
  // refund-reconciliation baseline, written by the webhook alone. No purchase
  // projection — provider's, admin's, checkout's — carries them.
  providerOrderTotalAmount: true,
  providerOrderCurrency: true,
  // CMP-006 PR-D: the server-derived channel exists for the campaign engine;
  // no purchase projection carries it.
  sourceChannel: true,
} satisfies Prisma.PackagePurchaseOmit;

function normalizeMockPayment(dto: MockPackagePaymentDto) {
  normalizeRequiredString(dto.cardholderName, 'Cardholder name');
  const cardNumber = normalizeCardNumber(dto.cardNumber);
  const currentYear = new Date().getFullYear();

  if (!Number.isInteger(dto.expiryMonth) || dto.expiryMonth < 1 || dto.expiryMonth > 12) {
    throw new BadRequestException('Expiry month must be between 1 and 12');
  }

  if (!Number.isInteger(dto.expiryYear) || dto.expiryYear < currentYear) {
    throw new BadRequestException('Expiry year must be current year or later');
  }

  if (!/^\d{3,4}$/.test(dto.cvv)) {
    throw new BadRequestException('CVV must be 3 or 4 digits');
  }

  return {
    shouldFail: cardNumber.endsWith('0000'),
  };
}

function normalizeCardNumber(value: unknown) {
  const cardNumber = normalizeRequiredString(value, 'Card number').replace(/[\s-]/g, '');

  if (!/^\d{12,19}$/.test(cardNumber)) {
    throw new BadRequestException('Card number must contain 12 to 19 digits');
  }

  return cardNumber;
}

function purchaseNotPendingException(): ConflictException {
  return new ConflictException('Only pending package purchases can be manually cancelled or expired');
}

function normalizeManualStatus(status: PackagePurchaseStatus) {
  if (status !== PackagePurchaseStatus.CANCELLED && status !== PackagePurchaseStatus.EXPIRED) {
    throw new BadRequestException('Manual status update only supports CANCELLED or EXPIRED');
  }

  return status;
}

function normalizeOptionalPurchaseStatus(status: PackagePurchaseStatus | undefined) {
  if (!status) {
    return null;
  }

  if (!Object.values(PackagePurchaseStatus).includes(status)) {
    throw new BadRequestException('Invalid package purchase status');
  }

  return status;
}

function normalizeRequiredString(value: unknown, fieldName: string) {
  if (typeof value !== 'string') {
    throw new BadRequestException(`${fieldName} is required`);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new BadRequestException(`${fieldName} cannot be empty`);
  }

  return trimmed;
}

function normalizeNullableString(value: string | null | undefined) {
  if (value === undefined || value === null) {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function buildMockPaymentReference(date: Date, purchaseId: string) {
  return `MOCK-${date.getTime()}-${purchaseId.slice(-6).toUpperCase()}`;
}
