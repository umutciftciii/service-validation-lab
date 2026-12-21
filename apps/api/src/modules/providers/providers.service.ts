import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { publicRejection } from '../../common/rejection-reasons';
import { canonicalAccountPhone } from '../../common/account-identity';
import { matchesAdminSearch, parseAdminSearch } from '../../common/admin-search';
import {
  AdminPermission,
  type BusinessRegistrationType,
  MatchRoundStatus,
  CreditTransactionType,
  NumberedEntityType,
  OfferEntitlementSource,
  OfferRejectionReason,
  OfferStatus,
  Prisma,
  ProviderServiceAreaScope,
  ProviderStatus,
  ShowcasePlacementStatus,
  ShowcasePlacementSuspendReason,
  ServiceCategoryKind,
  ServiceCategoryStatus,
  ServiceRequestStatus,
  SeoNotFoundRouteFamily,
  UserRole,
  SourceChannel,
  RecordAuditAction,
  RecordAuditEntity,
} from '@prisma/client';
import {
  isValidProviderEmail,
  normalizeProviderEmail,
  sameProviderEmail,
} from '../../common/provider-email';
import { assertEmailFreeForAccountKind } from '../../common/account-email';
import {
  currentRoundOpenForProviderFilter,
  directShowcaseVisibilityFilter,
  isCurrentRoundOpen,
  isRequestVisibleToDirectGate,
  isProviderExcluded,
  isRequestVisibleToProviders,
  matchesRequestLocation,
  notExcludedFromRequestFilter,
  phoneVerifiedRequestFilter,
  type ProviderServiceAreaLike,
} from '../../common/provider-request-matching';
import { ANSWER_QUESTION_SELECT, answerDisplayValue, withAnswerDisplay } from '../../common/request-answer-display';
import {
  AdminAuditEntry,
  AUDIT_ORDER,
  AuditPageQueryDto,
  auditPage,
  auditPaging,
  toAuditActor,
  diffAuditFields,
} from '../../common/admin-audit';
import { readRecordAudit, recordAudit } from '../../common/record-audit';
import { providerNeedsServiceArea } from '../../common/delivery-mode';
import { runSerializable } from '../../common/serializable-transaction';
import {
  type AllowanceUsageReceipt,
  EntitlementResolverService,
  ShowcaseAllowanceUnavailable,
} from '../entitlements/entitlement-resolver.service';
import { logOfferAllowanceEvent } from '../offer-allowances/offer-allowance-events';
import { isShowcaseAllowanceVoided } from '../offer-allowances/offer-allowance-ledger';
import { OperationsSettingsService } from '../operations-settings/operations-settings.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import {
  maskLegacyTaxNumber,
  requireValidBusinessRegistration,
  type NormalizedBusinessRegistration,
} from '../business-registration/business-registration.rules';
import {
  businessRegistrationMaskedSelect,
  registrationView,
  writeBusinessRegistration,
} from '../business-registration/business-registration.writer';
import { isStaff } from '../auth/admin-permissions';
import { SeoNotFoundRecorder } from '../seo/seo-not-found.recorder';
import { mayEmbed, staffActorSelect } from '../auth/embedded-permissions';
import { CampaignEngineHooks } from '../campaigns/engine/campaign-engine.hooks';
import { readOfferRefundSettlements, type OfferRefundSettlement } from '../credits/offer-refund-settlement';
import {
  canBeAssignedByAdmin,
  canBeSelectedByProviders,
  isProviderEnrollmentOpen,
  providerEnrollmentCategoryWhere,
  isLiveProviderBinding,
} from '../categories/category-taxonomy';
import { resolveArea, resolveLocation } from '../locations/turkey-locations';
import { CriticalMailOutbox, enqueueOfferReceived } from '../notifications/critical-mail-outbox.service';
import { TransactionalMailService } from '../notifications/transactional-mail.service';
import { NumberingService } from '../numbering/numbering.service';
import {
  offerNotWithdrawableException,
  WITHDRAWABLE_OFFER_STATUSES,
} from '../offers/offer-transitions';
import {
  REQUEST_CANCELLED_REFUND_REASON,
  REQUEST_REMOVED_REFUND_REASON,
  calculateRefundEligibility,
} from '../offers/refund-policy';
import {
  isClaimableProviderStatus,
  isProviderClaimEnabled,
} from '../provider-claim/provider-claim.config';
import { ProviderClaimService } from '../provider-claim/provider-claim.service';
import { ProviderReviewsService } from '../provider-reviews/provider-reviews.service';
import { ShowcaseLeadLifecycleService } from '../showcase/showcase-lead-lifecycle.service';
import { ShowcasePlacementService } from '../showcase/showcase-placement.service';
import { isPubliclyVisibleProvider } from './provider-visibility';
import { isProviderIndexable } from '../seo/seo-index-eligibility';
import { AddProviderServiceCategoryDto } from './dto/add-provider-service-category.dto';
import { CreateOfferDto } from './dto/create-offer.dto';
import { CreateProviderDto, ProviderServiceAreaDto } from './dto/create-provider.dto';
import {
  areaCovers,
  describeArea,
  toServiceAreaRow,
  type ScopedArea,
} from '../../common/provider-service-area-scope';
import { UpdateProviderStatusDto } from './dto/update-provider-status.dto';
import { UpdateProviderDetailsDto } from './dto/update-provider-details.dto';
import { UpdateProviderDto } from './dto/update-provider.dto';
import {
  assertOfferRoundCurrentAndOpen,
  getCurrentRoundOrThrow,
  offerInsertGuardException,
  offerRoundClosedException,
  publishRound,
} from '../match-rounds/match-round-transitions';
import { validateOfferSchedule } from '../../common/offer-schedule';
import { type QualityLabel, qualityLabelAtLeast, requestQualityLabel } from '../service-requests/request-quality';

type ProviderOwnershipFilter = 'claimed' | 'unclaimed';

type ProviderListFilters = {
  status?: string;
  city?: string;
  categoryId?: string;
  ownership?: string;
  /** The operator's free-text box (ADMIN-SEARCH-NORMALIZATION-001). */
  q?: string;
};

type RequestDiscoveryFilters = {
  categoryId?: string;
  city?: string;
  district?: string;
  /** Retired (QUALITY-SCORE-001): refused, never translated — see normalizeDiscoveryFilters. */
  minQualityScore?: string;
  qualityLabel?: string;
  /** "At least this label": MEDIUM keeps MEDIUM and HIGH. */
  minQualityLabel?: string;
  urgency?: string;
};

type NormalizedProviderPayload = {
  businessName: string;
  contactName: string;
  phone: string;
  email: string | null;
  /**
   * `undefined` on an edit that did not send them: the legacy pair is left as
   * it is rather than wiped (the profile form never carried them).
   */
  taxType: string | null | undefined;
  taxNumber: string | null | undefined;
  /** CMP-006 PR-C. Null when the application declared nothing (then no row is written). */
  businessRegistration: NormalizedBusinessRegistration | null;
  city: string;
  district: string;
  addressNote: string | null;
  description: string | null;
  categoryIds: string[];
  /** Scope included, because it is derived here and written verbatim. */
  serviceAreas: Array<{
    scope: ProviderServiceAreaScope;
    city: string;
    district: string | null;
    neighborhood: string | null;
  }>;
};

/**
 * The application fields an invitation carries: every field a guest application
 * has, except the one the invitation itself decides.
 *
 * `categoryIds` is absent rather than optional on purpose. The invitation names
 * the service, and a client that could name one too would be a client that
 * decides which unreleased category it is applying for — so there is no field
 * for it to send, and the global ValidationPipe refuses a body that invents
 * one.
 */
export type ProviderInviteApplicationFields = Omit<CreateProviderDto, 'categoryIds'>;

/** What the payload normaliser reads, whichever of the three forms it came as. */
type ProviderApplicationInput = ProviderInviteApplicationFields & {
  categoryIds?: string[];
};

/** The client address, carried only so a claim invitation can be rate limited. */
type ApplicationRequestMeta = { ipAddress?: string | null; userAgent?: string | null };

/**
 * Machine-readable codes for the offer-pricing conflicts, so the web app can
 * render a specific explanation instead of a generic error screen.
 */
export const CATEGORY_PRICE_UNSET_CODE = 'CATEGORY_PRICE_UNSET';
export const CREDIT_COST_CHANGED_CODE = 'CREDIT_COST_CHANGED';
export const CATEGORY_INACTIVE_CODE = 'CATEGORY_INACTIVE';
export const OFFER_ALREADY_SUBMITTED_CODE = 'OFFER_ALREADY_SUBMITTED';

/**
 * Refused when an operator tries to bind a provider to something that is not a
 * service: a group, a router, or a category the marketplace has closed.
 *
 * A code rather than a bare message because the admin screen explains each of
 * the three in the operator's own words, and a screen that has to match on a
 * sentence is a screen that breaks when the sentence is reworded.
 */
export const CATEGORY_NOT_ASSIGNABLE_CODE = 'CATEGORY_NOT_ASSIGNABLE';

/**
 * Refused when a guest application arrives without a usable contact address
 * while the claim flow is on. Such an application could never be handed to
 * anybody: the claim link is the only proof of ownership the flow has.
 */
export const PROVIDER_EMAIL_REQUIRED_CODE = 'PROVIDER_EMAIL_REQUIRED';

/**
 * Refused when a claimed application tries to move its contact address.
 *
 * The account's e-mail and the application's e-mail are set equal at the moment
 * a claim grants ownership, and nothing afterwards may pull them apart — an
 * application whose contact address is not the owner's would let a future
 * invitation reach somebody who is not the owner.
 *
 * Scoped to claimed applications only. A profile a signed-in provider created
 * for themselves was never claimed, so it carries none of that history and
 * keeps its ordinary editing behaviour.
 */
export const PROVIDER_EMAIL_IMMUTABLE_CODE = 'PROVIDER_EMAIL_IMMUTABLE';

@Injectable()
export class ProvidersService implements OnModuleInit {
  private readonly logger = new Logger(ProvidersService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(ProviderClaimService) private readonly providerClaim: ProviderClaimService,
    @Inject(TransactionalMailService) private readonly mail: TransactionalMailService,
    @Inject(CriticalMailOutbox) private readonly criticalMail: CriticalMailOutbox,
    @Inject(EntitlementResolverService)
    private readonly entitlements: EntitlementResolverService,
    @Inject(OperationsSettingsService)
    private readonly operationsSettings: OperationsSettingsService,
    @Inject(ShowcaseLeadLifecycleService)
    private readonly showcaseLeads: ShowcaseLeadLifecycleService,
    @Inject(ShowcasePlacementService)
    private readonly showcasePlacements: ShowcasePlacementService,
    @Inject(ProviderReviewsService) private readonly reviews: ProviderReviewsService,
    @Inject(CampaignEngineHooks) private readonly campaignHooks: CampaignEngineHooks,
    @Inject(SeoNotFoundRecorder) private readonly notFound: SeoNotFoundRecorder,
  ) {}

  /**
   * This service is the canonical writer of the PROVIDER_APPROVED campaign
   * fact (`updateProviderStatus`), and says so at boot: the register is what
   * lets a version that depends on it be activated (CMP-001 §8.4).
   */
  onModuleInit() {
    this.campaignHooks.registerFactWriter('PROVIDER_APPROVED', { module: 'providers', role: UserRole.PROVIDER });
    // CMP-006 PR-D: the approval's channel is the application's, and the two
    // routes that write an application here (POST /providers and the
    // invitation application) are the web application's — they stamp WEB.
    this.campaignHooks.registerChannelSource('PROVIDER_APPROVED', SourceChannel.WEB, { module: 'providers' });
  }

  async createProvider(
    dto: CreateProviderDto,
    user: AuthUser | null = null,
    meta: ApplicationRequestMeta = {},
    /** CMP-006 PR-D: the route's channel, never the request's; UNKNOWN when a caller cannot vouch. */
    sourceChannel: SourceChannel = SourceChannel.UNKNOWN,
  ) {
    const payload = await this.prepareApplication(dto, user);

    let provider: Awaited<ReturnType<ProvidersService['createApplicationRecord']>>;

    try {
      // One transaction since CMP-006 PR-C: the profile and its business
      // registration are one application, and a profile without the
      // registration its applicant declared would read as a legacy record.
      provider = await this.prisma.$transaction((tx) =>
        this.createApplicationRecord(tx, payload, user, sourceChannel),
      );
    } catch (error) {
      throw translateApplicationWriteError(error);
    }

    await this.announceNewApplication(provider.id, user, meta);

    return toOwnerProviderRecord(provider);
  }

  /**
   * Everything that has to be true before an application may be written, and
   * the normalised payload that survives it.
   *
   * Split out of {@link createProvider} so the invitation flow runs the same
   * checks rather than a second, drifting copy of them: who may apply at all,
   * whether this account already owns a profile, whether the address is
   * reachable, and what the submitted values normalise to. The invitation adds
   * exactly one thing on top — which category the application is bound to — and
   * takes nothing away.
   */
  async prepareApplication(
    dto: CreateProviderDto | ProviderInviteApplicationFields,
    user: AuthUser | null,
    serverChosenCategoryIds?: string[],
  ): Promise<NormalizedProviderPayload> {
    if (user?.role === UserRole.CUSTOMER) {
      throw new ForbiddenException('Customers cannot create provider profiles');
    }

    // An account owns at most one provider profile. Checked here so the caller
    // gets an explanatory 409 rather than a raw constraint violation; the unique
    // index on ProviderProfile.userId is still the source of truth and is
    // handled by translateApplicationWriteError for the concurrent-request case.
    if (user?.role === UserRole.PROVIDER) {
      const existing = await this.prisma.providerProfile.findFirst({
        where: { userId: user.id },
        select: { id: true },
      });

      if (existing) {
        throw new ConflictException('Bu hesap için zaten bir hizmet veren profili var.');
      }
    }

    const payload = await this.normalizeAndValidatePayload(dto, serverChosenCategoryIds);

    // An application nobody is signed in for is the one the claim flow exists
    // for, and it is the only one that needs a reachable address. A provider
    // creating their own profile is already the owner, so their address stays
    // as optional as it has always been.
    if (willBeUnownedApplication(user)) {
      if (isProviderClaimEnabled()) {
        requireClaimableApplicationEmail(payload.email);
      }

      // The address on an unowned application is the address a claim link is
      // mailed to and the address the resulting provider account is opened
      // under, so filing one against a customer's address is an attempt to open
      // the second kind of account there. It used to be accepted: the row was
      // written, the invitation went to the customer's own mailbox, and the
      // flow only dead-ended much later when the claim refused to bind them.
      // Refusing here is checked whether or not the claim flow is switched on —
      // the rule is about accounts, not about a feature flag.
      if (payload.email) {
        await assertEmailFreeForAccountKind(this.prisma, payload.email, UserRole.PROVIDER);
      }
    }

    return payload;
  }

  /**
   * Writes the application row on whatever client the caller hands it.
   *
   * The client is a parameter rather than `this.prisma` because the invitation
   * flow has to create the application and spend the invitation in one
   * transaction — an application that exists against an invitation still marked
   * unused is a link that can be redeemed twice.
   *
   * Which categories the row is bound to was decided in
   * {@link ProvidersService.prepareApplication} and is already in the payload —
   * so there is no second place, and no caller-supplied list, that could put an
   * application against a category the checks above never saw.
   *
   * `sourceChannel` (CMP-006 PR-D) is the channel of the route that received
   * the application. It is recorded only when the applicant is the business
   * itself — a guest or its own provider account; an application an operator
   * files on a business's behalf did not arrive through the business's
   * channel, and is UNKNOWN whatever route carried it.
   */
  async createApplicationRecord(
    client: Prisma.TransactionClient,
    payload: NormalizedProviderPayload,
    user: AuthUser | null,
    sourceChannel: SourceChannel = SourceChannel.UNKNOWN,
  ) {
    const applicantIsBusiness = user === null || user.role === UserRole.PROVIDER;
    const provider = await client.providerProfile.create({
      data: {
        applicationSourceChannel: applicantIsBusiness ? sourceChannel : SourceChannel.UNKNOWN,
        userId: user?.role === UserRole.PROVIDER ? user.id : undefined,
        businessName: payload.businessName,
        contactName: payload.contactName,
        phone: payload.phone,
        email: payload.email,
        taxType: payload.taxType,
        taxNumber: payload.taxNumber,
        city: payload.city,
        district: payload.district,
        addressNote: payload.addressNote,
        description: payload.description,
        serviceCategories: {
          create: payload.categoryIds.map((categoryId) => ({
            categoryId,
          })),
        },
        serviceAreas: {
          create: payload.serviceAreas,
        },
      },
      include: providerInclude,
    });
    if (!payload.businessRegistration) {
      return provider;
    }
    const written = await writeBusinessRegistration(client, {
      providerId: provider.id,
      declaration: payload.businessRegistration,
      actorKind: 'APPLICANT',
      actorUserId: user?.role === UserRole.PROVIDER ? user.id : null,
    });
    return {
      ...provider,
      businessRegistration: {
        type: written.view.type!,
        numberMasked: written.view.numberMasked,
        updatedAt: written.view.updatedAt!,
      },
    };
  }

  /**
   * The two messages every new application triggers, after it is safely stored.
   *
   * Both are best-effort and both are outside the write, deliberately: a
   * transport failure must not undo an application the applicant already
   * completed. An invited application is a guest application like any other, so
   * it gets exactly these two and nothing extra — the invitation itself is not
   * mailed by this platform in this round.
   */
  async announceNewApplication(
    providerId: string,
    user: AuthUser | null,
    meta: ApplicationRequestMeta = {},
  ): Promise<void> {
    if (willBeUnownedApplication(user)) {
      // A no-op while the claim flag is off.
      await this.providerClaim.issueForNewApplication(providerId, meta);
    }

    // The receipt, which is a different message from the claim invitation
    // above: one says "we have your application", the other hands over
    // ownership of it. An owned application gets only this one.
    await this.notify(() => this.mail.sendProviderApplicationReceived(providerId), providerId);
  }

  /**
   * The operator's provider list (PROVIDERS_READ).
   *
   * The profile columns are this route's own. The per-row figures are not: the
   * balance is the ledger's (FINANCE_LEDGER_READ), the offer counts are
   * OFFERS_READ's and the purchase count PACKAGE_PURCHASES_READ's. Each one is
   * computed and carried only for a caller holding its permission — absent,
   * not zero, for anyone else (see `mayEmbed`).
   */
  async listProviders(filters: ProviderListFilters, viewer: AuthUser | null = null) {
    const status = normalizeOptionalStatus(filters.status);
    const city = normalizeNullableString(filters.city);
    const categoryId = normalizeNullableString(filters.categoryId);
    const ownership = normalizeOptionalOwnership(filters.ownership);
    const search = parseAdminSearch(filters.q);

    const rows = await this.prisma.providerProfile.findMany({
      where: {
        ...(status ? { status } : {}),
        // "Providers who serve this city", not "providers whose profile names
        // it". A business whose profile location is in Kocaeli and whose only
        // service area is İstanbul is an İstanbul provider to everyone who
        // matters — the customer, the matching rule, and the operator asking
        // who covers a province. Since coverage became a list, the legacy
        // location can no longer answer that question, so it is what the row
        // prints and never what it is selected by.
        ...(city
          ? { serviceAreas: { some: { city: { equals: city, mode: 'insensitive' } } } }
          : {}),
        ...(categoryId
          ? {
              serviceCategories: {
                some: { categoryId },
              },
            }
          : {}),
        // "Unclaimed" is exactly "no account owns this", which is the one
        // question the applications queue is about. It deliberately does not
        // split owned profiles by how they got their owner.
        ...(ownership === 'unclaimed' ? { userId: null } : {}),
        ...(ownership === 'claimed' ? { userId: { not: null } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: providerInclude,
    });

    // The search runs here, on the rows already read, rather than in the
    // query: these are the columns the operator's list has always searched,
    // folded the Turkish way it has always folded them, which the database's
    // `ILIKE` cannot reproduce ("Işık" vs "ışık"). The phone column also
    // matches every stored spelling of a whole number typed into the box.
    const providers = search
      ? rows.filter((provider) =>
          matchesAdminSearch(search, {
            text: [provider.businessName, provider.contactName, provider.email, provider.city, provider.district],
            phone: [provider.phone],
          }),
        )
      : rows;

    if (providers.length === 0) {
      return providers;
    }

    const providerIds = providers.map((provider) => provider.id);
    const scope = providerEmbedScope(viewer);
    const metrics = await this.getProviderListMetrics(providerIds, scope);

    return providers.map((provider) => ({
      ...toProviderListRecord(provider),
      ...(metrics.creditBalance
        ? { creditBalance: metrics.creditBalance.get(provider.id) ?? 0 }
        : {}),
      ...(metrics.activeOffers && metrics.totalOffers
        ? {
            activeOffersCount: metrics.activeOffers.get(provider.id) ?? 0,
            totalOffersCount: metrics.totalOffers.get(provider.id) ?? 0,
          }
        : {}),
      ...(metrics.packagePurchases
        ? { packagePurchasesCount: metrics.packagePurchases.get(provider.id) ?? 0 }
        : {}),
    }));
  }

  /**
   * Full record, including contact and moderation fields. Internal use only —
   * never hand this straight to an HTTP response. Public reads must go through
   * getProviderForViewer.
   */
  private recordPublicNotFound(id: string) {
    this.notFound.record(SeoNotFoundRouteFamily.PROVIDER, `/isletme/${encodeURIComponent(id)}`);
  }

  async getProvider(id: string) {
    const provider = await this.prisma.providerProfile.findUnique({
      where: { id },
      include: providerInclude,
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    return provider;
  }

  /**
   * Read a provider profile through the lens of whoever is asking.
   *
   * - anonymous / any unrelated account -> public projection, and only for
   *   profiles that are publicly listable at all (see PUBLICLY_VISIBLE_STATUSES)
   * - the owning provider account        -> full record, any status
   * - SUPER_ADMIN                        -> full record, any status
   */
  async getProviderForViewer(id: string, user: AuthUser | null) {
    const provider = await this.prisma.providerProfile.findUnique({ where: { id }, include: providerInclude });
    if (!provider) {
      // SEO-004: a public profile address that is not there is a 404
      // suggestion — unless an operator is the one asking.
      if (!user || !isStaff(user)) this.recordPublicNotFound(id);
      throw new NotFoundException('Provider not found');
    }
    const visibility = resolveProviderVisibility(provider, user);

    if (visibility === 'public') {
      // 404, not 403: telling an anonymous caller "this exists but is pending"
      // would let them walk the id space and discover who applied and who was
      // rejected. An unlistable profile must be indistinguishable from a
      // non-existent one.
      if (!isPubliclyVisibleProvider(provider.status)) {
        if (!user || !isStaff(user)) this.recordPublicNotFound(id);
        throw new NotFoundException('Provider not found');
      }

      return toPublicProvider(provider);
    }

    // The owner is not an operator. A provider reading their own profile sees
    // the categories they chose and can act on; a DRAFT binding is an admin's
    // release preparation, and its name and slug are exactly what the
    // unreleased catalogue must not leak.
    if (visibility === 'owner') {
      return { ...toOwnerProviderRecord(provider), visibility };
    }

    return { ...toProviderRecord(provider), visibility };
  }

  /**
   * The operator's provider page (PROVIDERS_READ_DETAIL).
   *
   * The profile, its claim state and the masked registration are this route's.
   * The balance, the offers and the package purchases are three other domains,
   * and each block is read and carried only for a caller holding that domain's
   * read permission: FINANCE_LEDGER_READ, OFFERS_READ, PACKAGE_PURCHASES_READ —
   * the same permissions that open `/admin/providers/:id/credits`, `/offers`
   * and `/package-purchases`. A block the caller may not read is absent from
   * the body, never `0` or `[]` (see `mayEmbed`). SUPER_ADMIN reads them all.
   */
  /** A provider's admin status transitions, newest first (ADMIN-ACTION-AUDIT-001). */
  async getProviderStatusHistory(id: string, query: AuditPageQueryDto | undefined, viewer: AuthUser) {
    await this.ensureProviderExists(id);
    const { page, pageSize, skip } = auditPaging(query);
    const where = { providerId: id } satisfies Prisma.ProviderStatusChangeWhereInput;
    const [total, rows] = await Promise.all([
      this.prisma.providerStatusChange.count({ where }),
      this.prisma.providerStatusChange.findMany({
        where,
        orderBy: [...AUDIT_ORDER],
        skip,
        take: pageSize,
        select: {
          id: true,
          fromStatus: true,
          toStatus: true,
          moderationNote: true,
          rejectionReason: true,
          suspensionReason: true,
          createdAt: true,
          actor: staffActorSelect(viewer),
        },
      }),
    ]);
    const items = rows.map(
      (row): AdminAuditEntry => ({
        id: row.id,
        domain: 'PROVIDER',
        action: 'STATUS_CHANGED',
        actor: toAuditActor(row.actor),
        target: { type: 'PROVIDER', id },
        changes: [{ field: 'status', from: row.fromStatus, to: row.toStatus }],
        // A rejection or suspension reason is the transition's reason (a row
        // carries at most one of the two); the moderation note is the note
        // written with it.
        reason: row.rejectionReason ?? row.suspensionReason,
        note: row.moderationNote,
        createdAt: row.createdAt,
      }),
    );
    return auditPage(items, total, page, pageSize);
  }

  /** Staff changes to the provider's details and services (A-02, A-07), newest first. */
  async getProviderChangeHistory(id: string, query: AuditPageQueryDto | undefined, viewer: AuthUser) {
    await this.ensureProviderExists(id);
    return readRecordAudit(this.prisma, RecordAuditEntity.PROVIDER, id, query, viewer);
  }

  async getAdminProviderDetail(id: string, viewer: AuthUser | null = null) {
    const provider = await this.getProvider(id);
    const scope = providerEmbedScope(viewer);

    const [credit, offers, packagePurchases, claim] = await Promise.all([
      scope.credit ? this.getProviderCreditBalance(id) : Promise.resolve(null),
      scope.offers ? this.getAdminProviderOffers(id) : Promise.resolve(null),
      scope.packagePurchases ? this.getAdminProviderPackagePurchases(id) : Promise.resolve(null),
      this.providerClaim.getClaimSummary(id),
    ]);

    return {
      ...toProviderRecord(provider),
      ...(credit !== null ? { creditBalance: credit } : {}),
      ...(offers ?? {}),
      ...(packagePurchases ?? {}),
      claim,
      claimEnabled: isProviderClaimEnabled(),
    };
  }

  private async getAdminProviderOffers(id: string) {
    const [activeOffersCount, totalOffersCount, recentOffers] = await Promise.all([
      this.prisma.offer.count({
        where: {
          providerId: id,
          status: {
            in: [OfferStatus.SUBMITTED, OfferStatus.VIEWED, OfferStatus.SHORTLISTED],
          },
          // REL-002 Faz 3: per round. A failed earlier round keeps its
          // ACCEPTED winner, which must not hide the live offers of the next.
          matchRound: {
            offers: { none: { status: OfferStatus.ACCEPTED } },
          },
        },
      }),
      this.prisma.offer.count({ where: { providerId: id } }),
      this.prisma.offer.findMany({
        where: { providerId: id },
        orderBy: { submittedAt: 'desc' },
        take: 5,
        select: {
          id: true,
          status: true,
          priceAmount: true,
          currency: true,
          submittedAt: true,
          request: {
            select: {
              id: true,
              city: true,
              district: true,
              category: { select: { id: true, name: true, slug: true } },
            },
          },
        },
      }),
    ]);

    return { activeOffersCount, totalOffersCount, recentOffers };
  }

  private async getAdminProviderPackagePurchases(id: string) {
    const [packagePurchasesCount, recentPackagePurchases] = await Promise.all([
      this.prisma.packagePurchase.count({ where: { providerId: id } }),
      this.prisma.packagePurchase.findMany({
        where: { providerId: id },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          id: true,
          status: true,
          packageNameSnapshot: true,
          creditAmountSnapshot: true,
          priceAmountSnapshot: true,
          currencySnapshot: true,
          createdAt: true,
          paidAt: true,
          failedAt: true,
          cancelledAt: true,
          expiredAt: true,
          refundedAt: true,
        },
      }),
    ]);

    return { packagePurchasesCount, recentPackagePurchases };
  }

  /**
   * Binds a provider to a category, by hand, as an operator.
   *
   * The one path that may reach a DRAFT category, and the reason it exists:
   * before releasing an unreleased service somebody has to be able to say
   * "these are the businesses that will answer its requests", and there is no
   * way for the businesses themselves to say it — the category is invisible to
   * them by design.
   *
   * What it deliberately is not: a way to widen anything else. The binding is
   * inert until the category is released (see isLiveProviderBinding), and a
   * provider who is not APPROVED does not count towards readiness however many
   * bindings they carry — the count is computed from the provider's status at
   * read time, so approving them later is what makes them count, not a
   * re-binding.
   *
   * Idempotent: the same pair a second time is the same one row, and the unique
   * index on (providerId, categoryId) is what makes that true — including for
   * two operators pressing the button at the same moment, which a read-then-
   * write check would let through.
   */
  async addServiceCategory(providerId: string, dto: AddProviderServiceCategoryDto, actor: AuthUser) {
    await this.ensureProviderExists(providerId);

    const category = await this.prisma.serviceCategory.findUnique({
      where: { id: dto.categoryId },
      select: { id: true, name: true, kind: true, status: true },
    });

    if (!category) {
      throw new NotFoundException('Category not found');
    }

    if (!canBeAssignedByAdmin(category)) {
      throw new BadRequestException({
        statusCode: HttpStatus.BAD_REQUEST,
        code: CATEGORY_NOT_ASSIGNABLE_CODE,
        message:
          'Yalnızca yayında veya taslak durumdaki hizmet kategorileri bir hizmet verene bağlanabilir.',
      });
    }

    let created = true;

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.providerServiceCategory.create({
          data: { providerId, categoryId: category.id },
        });
        await recordAudit(tx, {
          entityType: RecordAuditEntity.PROVIDER,
          entityId: providerId,
          action: RecordAuditAction.CATEGORY_ADDED,
          changes: [{ field: 'serviceCategory', from: null, to: { id: category.id, name: category.name } }],
          actorId: actor.id,
        });
      });
    } catch (error) {
      // P2002 is the unique index on (providerId, categoryId) doing the job the
      // idempotency promise is made of. Two operators pressing the same button
      // is a duplicate request, not a failure.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        created = false;
      } else {
        throw error;
      }
    }

    return { ...(await this.getAdminServiceCategories(providerId)), created };
  }

  /**
   * Removes a binding, whatever the category's status.
   *
   * Unrestricted by kind or status on purpose: removal can only ever narrow
   * supply, and a binding to a category that has since been closed is exactly
   * the row an operator most needs to be able to clear.
   *
   * Idempotent in the same sense as the add: removing what is not there is a
   * completed request, and `removed` says which of the two happened.
   */
  async removeServiceCategory(providerId: string, categoryId: string, actor: AuthUser) {
    await this.ensureProviderExists(providerId);

    const count = await this.prisma.$transaction(async (tx) => {
      const category = await tx.serviceCategory.findUnique({
        where: { id: categoryId },
        select: { id: true, name: true },
      });
      const removed = await tx.providerServiceCategory.deleteMany({
        where: { providerId, categoryId },
      });
      if (removed.count > 0) {
        await recordAudit(tx, {
          entityType: RecordAuditEntity.PROVIDER,
          entityId: providerId,
          action: RecordAuditAction.CATEGORY_REMOVED,
          changes: [{ field: 'serviceCategory', from: { id: categoryId, name: category?.name ?? null }, to: null }],
          actorId: actor.id,
        });
      }
      return removed.count;
    });

    return { ...(await this.getAdminServiceCategories(providerId)), removed: count > 0 };
  }

  /**
   * The operator's view of a provider's service list: every binding, drafts
   * included, each one saying whether it is currently doing anything.
   *
   * `countsForRelease` is the honest answer to the question the readiness panel
   * asks, restated per binding so the screen can say *why* a category the
   * operator just attached somebody to still reads as having nobody: the count
   * behind the release decision only ever counts APPROVED providers, and this
   * provider is not one.
   */
  async getAdminServiceCategories(providerId: string) {
    const provider = await this.prisma.providerProfile.findUnique({
      where: { id: providerId },
      select: {
        id: true,
        status: true,
        serviceCategories: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            categoryId: true,
            createdAt: true,
            category: {
              select: { id: true, name: true, slug: true, kind: true, status: true },
            },
          },
        },
      },
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    const countsForRelease = provider.status === ProviderStatus.APPROVED;

    return {
      providerId: provider.id,
      providerStatus: provider.status,
      serviceCategories: provider.serviceCategories.map((binding) => ({
        ...binding,
        countsForRelease,
      })),
    };
  }

  /**
   * Re-sends the claim invitation for an application nobody owns yet.
   *
   * The result carries a status and an expiry and nothing else. Handing the
   * link back over HTTP would make the mailbox stop being the thing that proves
   * ownership, and it is the same reason the customer activation path returns
   * no URL either.
   */
  async resendClaimInvitation(
    providerId: string,
    actor: AuthUser,
    meta: { ipAddress?: string | null; userAgent?: string | null } = {},
  ) {
    return this.providerClaim.resendForProvider(providerId, actor.id, meta);
  }

  /**
   * The list's per-row figures, each read only when the caller may carry it.
   * A `null` map means "not this caller's to see", and the row leaves the
   * field out.
   */
  private async getProviderListMetrics(providerIds: string[], scope: ProviderEmbedScope) {
    const [latestTransactions, activeOffersGroups, totalOffersGroups, packagePurchasesGroups] =
      await Promise.all([
        scope.credit
          ? this.prisma.providerCreditTransaction.findMany({
              where: { providerId: { in: providerIds } },
              orderBy: [{ providerId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
              distinct: ['providerId'],
              select: { providerId: true, balanceAfter: true },
            })
          : null,
        scope.offers
          ? this.prisma.offer.groupBy({
              by: ['providerId'],
              where: {
                providerId: { in: providerIds },
                status: {
                  in: [OfferStatus.SUBMITTED, OfferStatus.VIEWED, OfferStatus.SHORTLISTED],
                },
                // Per round (REL-002 Faz 3), as in getAdminProviderOffers.
                matchRound: {
                  offers: { none: { status: OfferStatus.ACCEPTED } },
                },
              },
              _count: { _all: true },
            })
          : null,
        scope.offers
          ? this.prisma.offer.groupBy({
              by: ['providerId'],
              where: { providerId: { in: providerIds } },
              _count: { _all: true },
            })
          : null,
        scope.packagePurchases
          ? this.prisma.packagePurchase.groupBy({
              by: ['providerId'],
              where: { providerId: { in: providerIds } },
              _count: { _all: true },
            })
          : null,
      ]);

    return {
      creditBalance: latestTransactions
        ? new Map(latestTransactions.map((row) => [row.providerId, row.balanceAfter]))
        : null,
      activeOffers: activeOffersGroups
        ? new Map(activeOffersGroups.map((row) => [row.providerId, row._count._all]))
        : null,
      totalOffers: totalOffersGroups
        ? new Map(totalOffersGroups.map((row) => [row.providerId, row._count._all]))
        : null,
      packagePurchases: packagePurchasesGroups
        ? new Map(packagePurchasesGroups.map((row) => [row.providerId, row._count._all]))
        : null,
    };
  }

  async getProviderForUser(userId: string) {
    const provider = await this.prisma.providerProfile.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: providerInclude,
    });

    if (!provider) {
      throw new NotFoundException('Provider profile not found');
    }

    return toOwnerProviderRecord(provider);
  }

  async getProviderDashboardForUser(userId: string) {
    const provider = await this.prisma.providerProfile.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: providerInclude,
    });

    if (!provider) {
      return { provider: null };
    }

    const [
      creditBalance,
      activeOffersCount,
      recentOffersCount,
      matchingApprovedRequestsCount,
      reviewSummary,
    ] = await Promise.all([
      this.getProviderCreditBalance(provider.id),
      this.prisma.offer.count({
        where: {
          providerId: provider.id,
          status: { in: [OfferStatus.SUBMITTED, OfferStatus.VIEWED, OfferStatus.SHORTLISTED] },
        },
      }),
      this.prisma.offer.count({ where: { providerId: provider.id } }),
      provider.status === ProviderStatus.APPROVED
        ? this.countMatchingApprovedRequests(provider.id)
        : Promise.resolve(0),
      // The exact figures, not the public projection: this is the business
      // reading its own reviews, and one review is a fact on its own screen
      // whatever the public threshold says. Not gated by the switch either —
      // the panel keeps showing its data while the feature is off.
      this.reviews.summaryForProvider(provider.id),
    ]);

    return {
      provider: toOwnerProviderRecord(provider),
      creditBalance,
      activeOffersCount,
      recentOffersCount,
      matchingApprovedRequestsCount,
      reviewSummary,
    };
  }

  /**
   * A-07 — staff correct a business's details, and the history says who did.
   *
   * The same checks a profile save makes on these fields: the address must
   * exist, a claimed profile's e-mail is frozen, and an unowned application
   * may not be pointed at another kind of account's address.
   */
  async updateProviderDetails(id: string, dto: UpdateProviderDetailsDto, actor: AuthUser) {
    const provider = await this.getProviderForUpdate(id);
    const email = normalizeProviderEmail(dto.email);
    if (email && !isValidProviderEmail(email)) {
      throw new BadRequestException('Geçerli bir e-posta adresi girin.');
    }
    ensureContactEmailStable(provider, email);
    if (!provider.userId && email) {
      await assertEmailFreeForAccountKind(this.prisma, email, UserRole.PROVIDER);
    }
    const address = normalizeBusinessAddress(dto);
    const next = {
      businessName: normalizeRequiredString(dto.businessName, 'Business name'),
      contactName: normalizeRequiredString(dto.contactName, 'Contact name'),
      phone: normalizePhone(dto.phone),
      email,
      city: address.city,
      district: address.district,
      addressNote: normalizeNullableString(dto.addressNote),
      description: normalizeNullableString(dto.description),
    };

    const updated = await runSerializable(
      this.prisma,
      async (tx) => {
        const before = await tx.providerProfile.findUniqueOrThrow({
          where: { id },
          select: { ...providerDetailSelect, claimedAt: true },
        });
        // Claimed while the form was open: the frozen address wins.
        ensureContactEmailStable(before, email);
        const saved = await tx.providerProfile.update({ where: { id }, data: next, include: providerInclude });
        await recordAudit(tx, {
          entityType: RecordAuditEntity.PROVIDER,
          entityId: id,
          action: RecordAuditAction.DETAILS_UPDATED,
          changes: diffAuditFields(before, next, PROVIDER_DETAIL_FIELDS),
          actorId: actor.id,
        });
        return saved;
      },
      { label: 'providers.updateDetails' },
    );

    return toProviderRecord(updated);
  }

  async updateProvider(id: string, dto: UpdateProviderDto, user: AuthUser | null = null) {
    const existingProvider = await this.getProviderForUpdate(id);
    ensureProviderUpdateAccess(existingProvider, user);
    // Read before the payload is checked, because one of the checks is about
    // them: an overlapping pair this profile already holds is not something
    // this save is introducing, so it must not be what this save is refused for.
    const storedAreas = await this.prisma.providerServiceArea.findMany({
      where: { providerId: id },
      select: { city: true, district: true, neighborhood: true },
    });
    const payload = await this.normalizeAndValidatePayload(dto, undefined, storedAreas);
    ensureContactEmailStable(existingProvider, payload.email);

    // The same rule as at submission time, from the other side. An unowned
    // application is one claim link away from being a provider account, so
    // pointing one at a customer's address — which an admin correcting a typo
    // can do — would re-create exactly the state the submission path now
    // refuses. An owned profile is untouched: its address is a contact detail,
    // not a pending account.
    if (!existingProvider.userId && payload.email) {
      await assertEmailFreeForAccountKind(this.prisma, payload.email, UserRole.PROVIDER);
    }

    return this.prisma.$transaction(async (tx) => {
      // A profile save replaces the categories the *saver* can see, and DRAFT
      // bindings are not among them: the form the provider submitted never
      // offered one, so an absent draft id means "I was never shown this",
      // never "remove it". Deleting them here would let any profile edit
      // silently undo an operator's release preparation — and the operator
      // would find out from a readiness count that quietly went back to zero.
      //
      // Nothing recreated below can collide with a surviving row:
      // Replace exactly what the provider can manage. A draft they signed
      // themselves up for is on their form, so a save must be able to drop it;
      // a draft an operator bound them to behind a closed enrollment is not on
      // their form, so a save must not be able to lose it.
      await tx.providerServiceCategory.deleteMany({
        where: {
          providerId: id,
          category: providerEnrollmentCategoryWhere,
        },
      });
      await tx.providerServiceArea.deleteMany({ where: { providerId: id } });

      const updated = await tx.providerProfile.update({
        where: { id },
        data: {
          businessName: payload.businessName,
          contactName: payload.contactName,
          phone: payload.phone,
          email: payload.email,
          taxType: payload.taxType,
          taxNumber: payload.taxNumber,
          city: payload.city,
          district: payload.district,
          addressNote: payload.addressNote,
          description: payload.description,
          serviceCategories: {
            create: payload.categoryIds.map((categoryId) => ({
              categoryId,
            })),
          },
          serviceAreas: {
            create: payload.serviceAreas,
          },
        },
        include: providerInclude,
      });

      /*
       * Coverage just changed, so every paid run of this business is re-judged
       * against it — in this transaction.
       *
       * A card may only claim areas the business says it works in. Narrowing
       * the profile can therefore leave a live placement advertising somewhere
       * the provider no longer serves, and leaving it up would mean collecting
       * leads for work they have said they cannot do.
       *
       * **The clock keeps running.** Stopping it would open the obvious hole:
       * narrow your areas to one street, freeze the run, widen them again when
       * it suits. `suspensionExtendsClock` says so and a CHECK makes the other
       * outcome unstorable. A provider who widens their areas again gets the
       * run back automatically, with the days that passed spent.
       */
      await this.syncShowcaseCoverage(tx, id, payload.serviceAreas);

      // The operator's screens read the bindings from the admin detail
      // endpoint, which keeps the drafts. Everybody else — the provider saving
      // their own profile — gets the same narrowed shape every other read
      // hands them.
      // Staff, not just a super admin (PR-0): an ADMIN reaching this handler
      // has already been checked for PROVIDERS_WRITE, and an operator who may
      // save a profile must see the same shape back that they saved.
      return isStaff(user)
        ? toProviderRecord(updated)
        : toOwnerProviderRecord(updated);
    });
  }

  /**
   * Suspends the runs a narrowed profile no longer backs, and resumes the ones
   * a widened profile backs again.
   *
   * The comparison is `areaCovers` — the same containment test the card form
   * and the profile form already use — applied to the *pinned* version's areas,
   * because that is what a run is actually publishing.
   *
   * Both directions are here rather than only the suspension, because a
   * one-way rule would be a trap: a provider who removed a district by accident
   * and put it straight back would find their paid run down until an operator
   * noticed.
   */
  private async syncShowcaseCoverage(
    tx: Prisma.TransactionClient,
    providerId: string,
    coverage: ReadonlyArray<{ city: string; district: string | null; neighborhood: string | null }>,
  ) {
    const placements = await tx.showcasePlacement.findMany({
      where: {
        providerId,
        status: { in: [ShowcasePlacementStatus.ACTIVE, ShowcasePlacementStatus.SUSPENDED] },
      },
      select: {
        id: true,
        status: true,
        suspendReason: true,
        pinnedVersion: {
          select: { areas: { select: { city: true, district: true, neighborhood: true } } },
        },
      },
    });

    for (const placement of placements) {
      const stillCovered = placement.pinnedVersion.areas.every((area) =>
        coverage.some((owned) => areaCovers(owned, area)),
      );

      if (!stillCovered && placement.status === ShowcasePlacementStatus.ACTIVE) {
        await this.showcasePlacements.suspend(tx, placement.id, {
          reason: ShowcasePlacementSuspendReason.AREA_NO_LONGER_COVERED,
          actorUserId: null,
        });
        continue;
      }

      if (
        stillCovered &&
        placement.status === ShowcasePlacementStatus.SUSPENDED &&
        placement.suspendReason === ShowcasePlacementSuspendReason.AREA_NO_LONGER_COVERED
      ) {
        await this.showcasePlacements.resume(tx, placement.id, {
          expectedReason: ShowcasePlacementSuspendReason.AREA_NO_LONGER_COVERED,
        });
      }
    }
  }

  async updateProviderStatus(id: string, dto: UpdateProviderStatusDto, actor: AuthUser) {
    const existing = await this.ensureProviderExists(id);
    const moderationNote = normalizeNullableString(dto.moderationNote);
    const rejection = publicRejection('provider', dto.rejectionCode);
    // The operator's own wording stays on the admin screens; what the applicant
    // reads is the standard reason behind the code (D3).
    const rejectionReason = normalizeNullableString(dto.rejectionReason) ?? rejection?.label ?? null;
    const suspensionReason = normalizeNullableString(dto.suspensionReason);

    if (dto.status === ProviderStatus.REJECTED && !rejection) {
      throw new BadRequestException('rejectionCode is required when status is REJECTED');
    }

    // PROVIDER-STATUS-001: a suspension says why, like a rejection does. The
    // reason is the operator's record — the admin screens and the status
    // history read it; nothing the provider or a customer reads carries it.
    if (dto.status === ProviderStatus.SUSPENDED && !suspensionReason) {
      throw new BadRequestException('Suspension reason is required when status is SUSPENDED');
    }

    const now = new Date();

    // Serializable, and replayed on a write conflict, since S2B2: the campaign
    // engine runs inside this transaction on a transition into APPROVED and
    // its counters are conditional updates that may collide with a concurrent
    // grant. The business rule of the status change is unchanged.
    const { updated: provider, fromStatus } = await runSerializable(
      this.prisma,
      async (tx) => {
        // ADMIN-ACTION-AUDIT-001: the status this transaction replaces, read
        // inside it, so the audit row's `fromStatus` is the value the update
        // actually overwrote even when another save landed in between.
        const before = await tx.providerProfile.findUniqueOrThrow({ where: { id }, select: { status: true } });

        const updated = await tx.providerProfile.update({
          where: { id },
          data: {
            status: dto.status,
            moderationNote,
            rejectionReason: dto.status === ProviderStatus.REJECTED ? rejectionReason : null,
            rejectionCode: dto.status === ProviderStatus.REJECTED ? dto.rejectionCode : null,
            suspensionReason: dto.status === ProviderStatus.SUSPENDED ? suspensionReason : null,
            ...(dto.status === ProviderStatus.APPROVED ? { approvedAt: now } : {}),
            ...(dto.status === ProviderStatus.REJECTED ? { rejectedAt: now } : {}),
            ...(dto.status === ProviderStatus.SUSPENDED ? { suspendedAt: now } : {}),
          },
          include: providerInclude,
        });

        // Only a real transition is a status change: re-saving the same status
        // to edit the note records nothing. The note and the reason are the
        // values this request wrote, exactly as stored.
        if (before.status !== dto.status) {
          await tx.providerStatusChange.create({
            data: {
              providerId: id,
              fromStatus: before.status,
              toStatus: dto.status,
              moderationNote: updated.moderationNote,
              rejectionReason: updated.rejectionReason,
              rejectionCode: updated.rejectionCode,
              suspensionReason: updated.suspensionReason,
              actorId: actor.id,
            },
            select: { id: true },
          });
        }

        // A link mailed while the application was under review must not outlive
        // its rejection or suspension. Same transaction as the status change, so
        // there is no window in which the new status is live and an old link
        // still is. An application moving *into* a claimable status keeps its
        // links — nothing about them became untrue.
        if (!isClaimableProviderStatus(dto.status)) {
          await this.providerClaim.invalidateActiveTokens(tx, id);
        }

        /*
         * A business that is not approved does not advertise.
         *
         * In the same transaction as the status change, so there is no window in
         * which a suspended provider's card is still on the home page. Both
         * directions are handled: leaving APPROVED takes their placements off the
         * air, and coming back puts them on again.
         *
         * The paid clock keeps running while they are off. A suspension is a
         * sanction, and banking the remaining days would reward being sanctioned;
         * `suspensionExtendsClock` says so and a CHECK constraint makes the other
         * outcome unstorable. Where a suspension turns out to have been a
         * mistake, an operator has `ADMIN_ACTION` — which does stop the clock —
         * and the compensation leaves a record.
         */
        if (dto.status !== ProviderStatus.APPROVED && existing.status === ProviderStatus.APPROVED) {
          await this.showcasePlacements.suspendLiveFor(
            tx,
            { providerId: id },
            {
              reason: ShowcasePlacementSuspendReason.PROVIDER_NOT_APPROVED,
              actorUserId: null,
              now,
            },
          );
        }

        if (dto.status === ProviderStatus.APPROVED && existing.status !== ProviderStatus.APPROVED) {
          await this.showcasePlacements.resumeSuspendedFor(
            tx,
            { providerId: id },
            ShowcasePlacementSuspendReason.PROVIDER_NOT_APPROVED,
            now,
          );

          // CMP-002 fact callback: PROVIDER_APPROVED — a genuine transition into
          // APPROVED, inside the transaction that records it and after every
          // other effect of the approval. The hook only makes the campaign
          // events durable (PENDING rows for the approval event and for every
          // eligibility set the fact completes); the evaluation itself runs
          // later, in the worker's own transaction, and can never undo this
          // approval. Only a database fault that leaves the event unwritten
          // fails this transaction (CMP-001 §8.3; S2B2 rev. 2).
          //
          // PROVIDER-STATUS-001: not on a re-activation. A suspended provider
          // approved again is not newly approved — the campaign fact already
          // happened, and lifting a sanction must not raise (or reopen) the
          // approval event a reward hangs on.
          if (!isReactivation(before.status, dto.status)) {
            await this.campaignHooks.providerApproved(tx, id);
          }
        }

        return { updated, fromStatus: before.status };
      },
      { label: 'providers.updateProviderStatus' },
    );

    // Only genuine transitions mail, judged against the status this
    // transaction actually replaced: re-saving a status to edit its note tells
    // nobody anything. Each key carries the transition's own timestamp, so the
    // database enforces the same rule independently.
    //
    // PROVIDER-STATUS-001: a re-activation is its own notice, not a second
    // "application approved"; a rejection and a suspension are notices too.
    // None carries the operator's own words; the rejection names the standard
    // reason (D3).
    if (fromStatus !== dto.status) {
      if (isReactivation(fromStatus, dto.status)) {
        await this.notify(() => this.mail.sendProviderAccountReactivated(id, now), id);
      } else if (dto.status === ProviderStatus.APPROVED) {
        await this.notify(() => this.mail.sendProviderApplicationApproved(id, now), id);
      } else if (dto.status === ProviderStatus.REJECTED) {
        await this.notify(() => this.mail.sendProviderApplicationRejected(id, now), id);
      } else if (dto.status === ProviderStatus.SUSPENDED) {
        await this.notify(() => this.mail.sendProviderAccountSuspended(id, now), id);
      }
    }

    return toProviderRecord(provider);
  }

  /**
   * H-04: a refused applicant sends the corrected application back.
   *
   * The corrections themselves are ordinary profile saves; this is the one
   * move the owner makes on their own status, and only out of REJECTED. The
   * refusal stays in the status history with its reason, and the row written
   * here names the applicant as the one who moved it. Conditional, so a second
   * click, or an operator deciding in the meantime, changes nothing.
   */
  async resubmitApplication(userId: string) {
    await runSerializable(
      this.prisma,
      async (tx) => {
        const provider = await tx.providerProfile.findFirst({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, status: true },
        });
        if (!provider) {
          throw new NotFoundException('Provider profile not found');
        }

        const moved = await tx.providerProfile.updateMany({
          where: { id: provider.id, status: ProviderStatus.REJECTED },
          data: {
            status: ProviderStatus.PENDING_REVIEW,
            moderationNote: null,
            rejectionReason: null,
            rejectionCode: null,
          },
        });
        if (moved.count !== 1) {
          throw new ConflictException({
            statusCode: HttpStatus.CONFLICT,
            error: 'Conflict',
            code: 'APPLICATION_NOT_REJECTED',
            message: 'Yalnızca onaylanmamış bir başvuru yeniden gönderilebilir.',
          });
        }

        await tx.providerStatusChange.create({
          data: {
            providerId: provider.id,
            fromStatus: ProviderStatus.REJECTED,
            toStatus: ProviderStatus.PENDING_REVIEW,
            actorId: userId,
          },
          select: { id: true },
        });
      },
      { label: 'providers.resubmitApplication' },
    );

    return this.getProviderForUser(userId);
  }

  async listMatchingRequests(providerId: string, filters: RequestDiscoveryFilters) {
    const provider = await this.getApprovedProviderForDiscovery(providerId);
    const normalizedFilters = normalizeDiscoveryFilters(filters);
    const requests = await this.prisma.serviceRequest.findMany({
      where: {
        status: ServiceRequestStatus.APPROVED,
        ...phoneVerifiedRequestFilter(),
        // The vitrin gate. An ordinary request has NULL here and is matched
        // exactly as it always was; a direct lead reserved for somebody else is
        // invisible, and one reserved for *this* provider stays visible after
        // their own offer moved it to APPROVED.
        ...directShowcaseVisibilityFilter(providerId),
        categoryId: { in: provider.serviceCategories.map((item) => item.categoryId) },
        // REL-002: the current round is OPEN and this provider has not offered
        // in it. An offer in an earlier round does not hide a later one.
        ...currentRoundOpenForProviderFilter(providerId),
        // REL-002 Faz 3: never a request this provider is excluded from.
        ...notExcludedFromRequestFilter(providerId),
        ...(normalizedFilters.categoryId ? { categoryId: normalizedFilters.categoryId } : {}),
        ...(normalizedFilters.city ? { city: { equals: normalizedFilters.city, mode: 'insensitive' } } : {}),
        ...(normalizedFilters.district
          ? { district: { equals: normalizedFilters.district, mode: 'insensitive' } }
          : {}),
        ...(normalizedFilters.urgency ? { urgency: normalizedFilters.urgency } : {}),
      },
      // QUALITY-SCORE-001: the model version leads, so a request scored by the
      // current model is never ranked below an original-model row only because
      // the original model gave bigger numbers. Once the backfill has moved
      // every row this key is a tie everywhere and the order is score, then age.
      orderBy: [{ qualityScoreVersion: 'desc' }, { qualityScore: 'desc' }, { submittedAt: 'desc' }],
      include: {
        category: {
          select: {
            id: true,
            name: true,
            slug: true,
            // SEO-004: the illustration key, which survives a slug change.
            illustrationKey: true,
            isActive: true,
            offerCreditCost: true,
          },
        },
        _count: {
          select: { answers: true },
        },
      },
    });

    return requests
      .filter((request) => matchesRequestLocation(provider.serviceAreas, request))
      .map(toProviderRequestListItem)
      .filter((request) =>
        normalizedFilters.qualityLabel ? request.qualityLabel === normalizedFilters.qualityLabel : true,
      )
      .filter((request) =>
        normalizedFilters.minQualityLabel
          ? qualityLabelAtLeast(request.qualityLabel, normalizedFilters.minQualityLabel)
          : true,
      );
  }

  async getMatchingRequest(providerId: string, requestId: string) {
    const provider = await this.getApprovedProviderForDiscovery(providerId);
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id: requestId },
      include: {
        showcaseLeadSource: {
          select: { id: true, urgencyBucket: true, slaHoursSnapshot: true, slaDueAt: true, status: true },
        },
        category: {
          select: {
            id: true,
            name: true,
            slug: true,
            // SEO-004: the illustration key, which survives a slug change.
            illustrationKey: true,
            isActive: true,
            offerCreditCost: true,
          },
        },
        answers: {
          orderBy: { createdAt: 'asc' },
          include: { question: ANSWER_QUESTION_SELECT },
        },
        // This provider's own offer **in the current round**, if any — what
        // the detail shows as "your offer". An offer from an earlier round is
        // history and does not stand in for one in this round (REL-002).
        currentRound: {
          select: {
            status: true,
            offers: {
              where: { providerId },
              select: {
                id: true,
                status: true,
                cancelledAt: true,
                priceAmount: true,
                creditCost: true,
                creditSpentTransactionId: true,
                creditRefundedTransactionId: true,
                creditRefundedAt: true,
                creditRefundReason: true,
                unviewedRefundPolicy: true,
                unviewedRefundWindowHours: true,
                unviewedRefundEligibleAt: true,
                refundBlockedAt: true,
                viewedAt: true,
                acceptedAt: true,
                submittedAt: true,
              },
              take: 1,
            },
          },
        },
        // REL-002 Faz 3: whether this provider is excluded from the request.
        providerExclusions: { where: { providerId }, select: { id: true }, take: 1 },
        // This provider's own report on the request, if any — never another
        // provider's. A report never hides the request or changes its
        // pricing; it only surfaces as `myReport` in the detail below.
        reports: {
          where: { reporterProviderId: providerId },
          select: { reason: true, createdAt: true },
          take: 1,
        },
      },
    });

    if (
      !request ||
      request.status !== ServiceRequestStatus.APPROVED ||
      // The list's round gate, on the row in hand (REL-002).
      !isCurrentRoundOpen(request) ||
      // An excluded provider is told the request does not exist (REL-002).
      request.providerExclusions.length > 0 ||
      !isRequestVisibleToProviders(request) ||
      // Same predicate as the list, applied to a row already in hand. Without
      // it, a provider who guessed a request id could read a lead addressed to
      // a competitor.
      !isRequestVisibleToDirectGate(request, providerId) ||
      !provider.serviceCategories.some((item) => item.categoryId === request.categoryId) ||
      !matchesRequestLocation(provider.serviceAreas, request)
    ) {
      throw new NotFoundException('Request not found');
    }

    const providerCreditBalance = await this.getProviderCreditBalance(providerId);
    const { currentRound, providerExclusions: _exclusions, ...rest } = request;

    return toProviderRequestDetail({ ...rest, offers: currentRound.offers }, providerCreditBalance);
  }

  /**
   * What this provider's next offer on this request would cost, and which
   * right would pay — read, never spent (CAMPAIGN-ENTITLEMENT-001).
   *
   * The direct-lead form renders it ("vitrin hakkınızdan düşecek — 0 kredi" or
   * "X kredi", and the allowance left) and posts `creditCost` back as
   * `expectedCreditCost`; `createOfferRecord` then re-resolves under its own
   * Serializable transaction and refuses a mismatch with CREDIT_COST_CHANGED.
   * Same visibility rule as the offer itself: a request this provider may not
   * act on is a 404.
   */
  async previewOfferCost(providerId: string, requestId: string) {
    await this.ensureProviderCanSeeRequest(providerId, requestId);

    return this.prisma.$transaction(
      async (tx) => {
        const request = await tx.serviceRequest.findUnique({
          where: { id: requestId },
          select: {
            directShowcaseProviderId: true,
            showcaseLeadId: true,
            currentRound: { select: { source: true } },
            category: { select: { id: true, offerCreditCost: true } },
          },
        });
        if (!request) {
          throw new NotFoundException('Request not found');
        }

        const categoryCreditCost = request.category.offerCreditCost;
        if (categoryCreditCost === null || categoryCreditCost <= 0) {
          throw new ConflictException({
            statusCode: HttpStatus.CONFLICT,
            code: CATEGORY_PRICE_UNSET_CODE,
            message: 'Bu kategori için teklif kredisi tanımlı değil.',
          });
        }

        return this.entitlements.preview(tx, {
          providerId,
          categoryId: request.category.id,
          creditCost: categoryCreditCost,
          now: new Date(),
          directShowcaseProviderId: request.directShowcaseProviderId,
          showcaseLeadId: request.showcaseLeadId,
          roundSource: request.currentRound?.source ?? null,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async createOffer(providerId: string, requestId: string, dto: CreateOfferDto) {
    const { offer, allowanceOutcome, notices } = await this.createOfferRecord(providerId, requestId, dto);

    // CAMPAIGN-ENTITLEMENT-001 observability, after the commit: a replayed or
    // refused attempt never counts, and an exhausted fallback is logged once
    // per paid offer rather than once per retry.
    if (allowanceOutcome?.kind === 'CONSUMED') {
      logOfferAllowanceEvent(this.logger, 'offer_allowance_consumed', {
        grantId: allowanceOutcome.usage.grantId,
        placementId: allowanceOutcome.usage.placementId,
        offerId: offer.id,
        ordinal: allowanceOutcome.usage.ordinal,
        quotaTotal: allowanceOutcome.usage.quotaTotal,
      });
    } else if (allowanceOutcome?.kind === 'PAID_FALLBACK') {
      logOfferAllowanceEvent(this.logger, 'offer_allowance_exhausted_fallback', {
        showcaseLeadId: allowanceOutcome.showcaseLeadId,
        offerId: offer.id,
        source: offer.entitlementSource ?? null,
      });
    }

    // Booked by the transaction that charged the credit, sent outside it: a
    // mail failure can never roll back an offer the provider has paid for.
    await this.criticalMail.deliverNow(notices);

    return offer;
  }

  /**
   * REL-002 Faz 2 closes the offer path's TOCTOU gap. Everything that decides
   * whether this provider may offer on this request — the provider is
   * APPROVED and bound to the category and area, the request is visible to
   * them (verification and vitrin gates), it is APPROVED (or their own
   * SUBMITTED direct lead), its current round is OPEN, and they have not
   * offered in that round — is decided **inside** the Serializable
   * transaction that writes the offer, on the rows that transaction reads.
   * The checks before it are only a fast answer for a stale screen.
   *
   * That is what makes "offer vs accept" safe: accept moves the request and
   * the round in its own Serializable transaction, so either this one sees the
   * round OPEN and the accept then sees (and rejects) this offer as a
   * competitor, or the two conflict and the loser is replayed against the
   * winner's state — and then refused here as a request no longer open. The
   * offer is written with `matchRoundId` = the round just checked; the
   * `(providerId, matchRoundId)` unique is the backstop against a double
   * submit, and the composite FK against a round of another request.
   */
  private async createOfferRecord(providerId: string, requestId: string, dto: CreateOfferDto) {
    await this.ensureProviderCanSeeRequest(providerId, requestId);
    const payload = normalizeOfferPayload(dto);

    try {
      return await runSerializable(
        this.prisma,
        async (tx) => {
          // The authority. Same predicate as the fast check above, on rows
          // read in this transaction; the price, the gate and the round come
          // from the same read, so the charge and the decision cannot come from
          // two different moments.
          const provider = await this.getApprovedProviderForDiscovery(providerId, tx);
          const request = await tx.serviceRequest.findUnique({
            where: { id: requestId },
            select: {
              ...providerVisibilityRequestSelect,
              showcaseLeadId: true,
              currentRoundId: true,
              currentRound: { select: { status: true, source: true } },
              category: {
                select: { id: true, slug: true, isActive: true, offerCreditCost: true },
              },
            },
          });

          if (!request || !canProviderActOnRequest(provider, request, providerId)) {
            throw new NotFoundException('Request not found');
          }

          // REL-002 Faz 3: an excluded provider never offers again — read in
          // this transaction, beside the round it would offer in. The
          // `Offer_round_open_guard` trigger refuses it at the database too.
          if (await isProviderExcluded(tx, requestId, providerId)) {
            throw new NotFoundException('Request not found');
          }

          // An APPROVED request whose round is not OPEN would be a request and
          // a round that disagree; refuse rather than attach an offer to a
          // closed round.
          if (!isCurrentRoundOpen(request)) {
            throw offerRoundClosedException();
          }

          const existingOffer = await tx.offer.findUnique({
            where: {
              providerId_matchRoundId: { providerId, matchRoundId: request.currentRoundId },
            },
            select: { id: true },
          });
          if (existingOffer) {
            throw offerAlreadySubmitted();
          }

          const category = request.category;

          // A deactivated category stops accepting new offers, including on
          // requests that were already open when it was deactivated.
          if (!category.isActive) {
            throw new ConflictException({
              statusCode: HttpStatus.CONFLICT,
              code: CATEGORY_INACTIVE_CODE,
              message: 'Bu kategori pasif durumda; yeni teklif verilemez.',
            });
          }

          const actualCreditCost = category.offerCreditCost;

          // No hidden fallback: an unpriced (or somehow non-positive) category
          // simply cannot receive offers.
          if (actualCreditCost === null || actualCreditCost <= 0) {
            throw new ConflictException({
              statusCode: HttpStatus.CONFLICT,
              code: CATEGORY_PRICE_UNSET_CODE,
              message: 'Bu kategori için teklif kredisi tanımlı değil.',
            });
          }

          /*
           * The provider's own gated direct lead — the one authority for
           * "this is a direct vitrin answer" (CAMPAIGN-ENTITLEMENT-001).
           *
           * Read off the gate, never off what paid: since allowances are
           * bounded, a direct answer may be free (a slot of the placement's
           * allowance) or paid (the slots are spent), and both must move the
           * lead to ANSWERED and the request out of SUBMITTED. Deriving this
           * from the payment source would leave a paid answer's lead OPEN and
           * let the SLA sweeper breach a lead that was answered.
           */
          const isDirectLeadOffer = request.directShowcaseProviderId === providerId;

          // expectedCreditCost is an equality check only — it never decides the
          // charge. Otherwise a client could set its own price by editing the
          // payload. On a marketplace request it is compared with the
          // category's price, here, exactly as before; on a direct lead it is
          // compared with the effective cost the resolver decides, below.
          if (
            !isDirectLeadOffer &&
            payload.expectedCreditCost !== null &&
            payload.expectedCreditCost !== actualCreditCost
          ) {
            throw creditCostChanged(payload.expectedCreditCost, actualCreditCost);
          }

          /*
           * One resolver decides what pays for this offer, in this order: an
           * active unlimited period whose snapshotted scope covers this
           * category, then an active monthly quota, then the one-time credit
           * balance, then the 402 this flow has always answered with.
           *
           * It runs *after* every other rule — the category's status and price,
           * the provider's binding to it, the area match, the one-offer-per-
           * request guard — because none of them is relaxed by holding a
           * package. An unlimited period changes what an offer costs, never who
           * may send one.
           */
          /*
           * SHOWCASE-ALLOWANCE-004: the words of a direct-lead 409. The same
           * refusal either way — the price moved — but a provider whose free
           * offers a super admin voided is told that, not that they ran out.
           */
          const directLeadCostChanged = async (expected: number | null, actual: number) => {
            const voided = await isShowcaseAllowanceVoided(tx, {
              providerId,
              directShowcaseProviderId: request.directShowcaseProviderId,
              showcaseLeadId: request.showcaseLeadId,
              roundSource: request.currentRound?.source ?? null,
            });
            return voided
              ? creditCostChanged(expected, actual, DIRECT_LEAD_ALLOWANCE_VOID_MESSAGE, { allowanceVoided: true })
              : creditCostChanged(expected, actual, DIRECT_LEAD_COST_CHANGED_MESSAGE);
          };

          let decision;
          try {
            decision = await this.entitlements.resolve(tx, {
              providerId,
              categoryId: category.id,
              creditCost: actualCreditCost,
              now: new Date(),
              directShowcaseProviderId: request.directShowcaseProviderId,
              showcaseLeadId: request.showcaseLeadId,
              roundSource: request.currentRound?.source ?? null,
            });
          } catch (error) {
            // A direct answer the form showed as free, now refused for want of
            // credit: the price changed under the provider (the last free slot
            // went to a concurrent offer). Say that first — the 402 is the
            // answer to a confirmed paid attempt, not to one shown as free.
            if (
              isDirectLeadOffer &&
              error instanceof HttpException &&
              error.getStatus() === HttpStatus.PAYMENT_REQUIRED &&
              payload.expectedCreditCost !== actualCreditCost
            ) {
              throw await directLeadCostChanged(payload.expectedCreditCost, actualCreditCost);
            }
            throw error;
          }

          /*
           * The expected-cost contract on a direct lead: never charge an answer
           * the provider was not shown the price of. The form sends the
           * effective cost it rendered — 0 for a free slot, the category price
           * otherwise. A mismatch, or a paid decision with no expectation at
           * all, is the same 409 a repriced category has always produced; the
           * provider sees the new price and submits again.
           */
          const freeAllowanceOffer = decision.source === OfferEntitlementSource.SHOWCASE_PLACEMENT;
          if (
            isDirectLeadOffer &&
            (payload.expectedCreditCost === null
              ? !freeAllowanceOffer
              : payload.expectedCreditCost !== decision.creditCost)
          ) {
            throw freeAllowanceOffer
              ? creditCostChanged(payload.expectedCreditCost, decision.creditCost)
              : await directLeadCostChanged(payload.expectedCreditCost, decision.creditCost);
          }

          const offerNumber = await this.numbering.generateDisplayNumber(
            tx,
            NumberedEntityType.OFFER,
          );

          /*
           * The refund window this offer is sold under, read now and written
           * onto the offer.
           *
           * Read inside the transaction so the value the offer records and the
           * value in force when it was created are the same read, not two with
           * a gap between them. Written as a snapshot — both the hours and the
           * exact moment — so a later change to the setting governs the next
           * offer and never this one: raising the window cannot postpone a
           * refund a provider has already been promised, and lowering it cannot
           * pay one out while the customer still has the time they were given.
           *
           * `submittedAt` is set explicitly rather than left to the column
           * default, because the eligibility moment is derived from it and the
           * two must agree exactly.
           */
          const refundWindowHours =
            await this.operationsSettings.getUnviewedOfferRefundWindowHours(tx);
          const submittedAt = new Date();
          const refundEligibleAt = new Date(
            submittedAt.getTime() + refundWindowHours * 60 * 60 * 1000,
          );

          const offer = await tx.offer.create({
            data: {
              providerId,
              requestId,
              // The round checked OPEN above, in this transaction. Read, not
              // written: concurrent offers on one round do not contend on the
              // round row.
              matchRoundId: request.currentRoundId,
              offerNumber,
              priceAmount: payload.priceAmount,
              currency: payload.currency,
              estimatedStartDate: payload.estimatedStartDate,
              estimatedCompletionDate: payload.estimatedCompletionDate,
              message: payload.message,
              warrantyNote: payload.warrantyNote,
              internalNote: payload.internalNote,
              /*
               * What this offer cost, as the resolver decided it.
               *
               * For the three package sources this is the category's price,
               * exactly as it always was — an unlimited period records the
               * price without being charged it, and that is unchanged. For an
               * answer paid by a slot of the vitrin allowance it is **zero**,
               * and the row says what actually happened; what an ordinary offer
               * would have cost is on the usage row (`listCreditCostSnapshot`).
               * A direct answer paid after the slots ran out records the
               * category price like any other paid offer.
               *
               * An immutable snapshot either way: refunds read this and never
               * the live category price, so a later repricing cannot alter a
               * historical amount.
               */
              creditCost: decision.creditCost,
              // What actually paid, recorded on the offer rather than inferred
              // later from the absence of a ledger row.
              entitlementSource: decision.source,
              entitlementId: decision.entitlementId,
              // The opt-in into the unviewed-offer refund rule, written here
              // because this is the code path that shipped with it. Every offer
              // created from now on carries the promise the provider was shown;
              // every offer that predates this line keeps the column's false
              // default and is out of scope forever.
              //
              // A free allowance offer is deliberately outside the policy. The
              // rule refunds a credit the customer never looked at; this offer
              // spent no credit, so there is nothing to give back and a policy
              // flag on it would put a refund promise on a screen that has no
              // amount behind it. A paid direct answer is an ordinary paid
              // offer and carries the policy (CAMPAIGN-ENTITLEMENT-001).
              unviewedRefundPolicy: !freeAllowanceOffer,
              submittedAt,
              ...(freeAllowanceOffer
                ? {}
                : {
                    unviewedRefundWindowHours: refundWindowHours,
                    unviewedRefundEligibleAt: refundEligibleAt,
                  }),
            },
          });

          // The charge itself: an atomic quota decrement, a ledger row, or —
          // for an unlimited period — nothing at all. A failure here throws, and
          // the whole transaction (offer included) rolls back, so a refused
          // offer can never have consumed anything.
          let consumed;
          try {
            consumed = await this.entitlements.consume(tx, decision, {
              providerId,
              offerId: offer.id,
              reason: `Offer submitted (${category.slug}, ${actualCreditCost} kredi)`,
              now: new Date(),
              offer: {
                requestId,
                matchRoundId: request.currentRoundId,
                categoryId: category.id,
                listCreditCost: actualCreditCost,
              },
            });
          } catch (error) {
            if (error instanceof ShowcaseAllowanceUnavailable) {
              // The slot went between the read and the claim — spent by a
              // concurrent offer, or the grant voided: never free and never
              // quietly charged — the price changed.
              throw await directLeadCostChanged(payload.expectedCreditCost, actualCreditCost);
            }
            throw error;
          }
          const { creditTransactionId } = consumed;

          /*
           * ── The direct lead's own transition ────────────────────────────
           *
           * A vitrin lead reaches its addressee at SUBMITTED, because nobody
           * has read it. The card owner offering on it is what moves it to
           * APPROVED, in this same transaction, and that is a deliberate choice
           * over widening `acceptRequestOffer` — the most race-sensitive guard
           * in the product, which will only ever match an APPROVED request.
           *
           * What justifies the approval is that both halves of what moderation
           * asserts are already true: an operator approved the card this lead
           * came from, and the business it was addressed to has just treated it
           * as real enough to price. The useful side effect is `approvedAt`,
           * which puts the request into the ordinary fourteen-day expiry and
           * reminder machinery instead of leaving it stranded at SUBMITTED.
           *
           * **The gate is not touched.** `directShowcaseProviderId` stays set,
           * so an APPROVED direct lead is still invisible to every other
           * business — and the fan-out that an ordinary APPROVED transition
           * would trigger is skipped for exactly that reason.
           */
          if (isDirectLeadOffer && request.status === ServiceRequestStatus.SUBMITTED) {
            // Conditional, so two offers racing here cannot both claim the
            // transition and write two `approvedAt` values.
            const approved = await tx.serviceRequest.updateMany({
              where: { id: requestId, status: ServiceRequestStatus.SUBMITTED },
              data: { status: ServiceRequestStatus.APPROVED, approvedAt: submittedAt },
            });
            // The round's offer period starts with the same approvedAt; it
            // stays a DIRECT_SHOWCASE round (the gate is kept).
            if (approved.count === 1) {
              await publishRound(tx, { roundId: request.currentRoundId, publishedAt: submittedAt });
            }
          }

          if (isDirectLeadOffer && request.showcaseLeadId) {
            // The lead is marked ANSWERED under a conditional that only matches
            // an OPEN one, which is what settles the race with the breach
            // sweeper: whoever commits first wins, and the loser changes
            // nothing.
            await this.showcaseLeads.markAnswered(tx, requestId, offer.id, submittedAt);
          }

          const updatedOffer = await tx.offer.update({
            where: { id: offer.id },
            data: { creditSpentTransactionId: creditTransactionId },
            include: providerOfferInclude,
          });

          const allowanceOutcome: AllowanceOutcome | null = consumed.allowanceUsage
            ? { kind: 'CONSUMED', usage: consumed.allowanceUsage }
            : isDirectLeadOffer && request.showcaseLeadId
              ? { kind: 'PAID_FALLBACK', showcaseLeadId: request.showcaseLeadId }
              : null;

          return {
            offer: withRefundEligibility(updatedOffer),
            allowanceOutcome,
            notices: await enqueueOfferReceived(tx, offer.id),
          };
        },
        { label: 'providers.createOffer' },
      );
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw offerAlreadySubmitted();
      }
      // The database's own refusal (M3 trigger), for a writer that got past
      // the checks above: the same 409 the application answers.
      const guarded = offerInsertGuardException(error);
      if (guarded) {
        throw guarded;
      }

      throw error;
    }
  }

  async listProviderOffers(providerId: string) {
    await this.ensureProviderExists(providerId);

    const offers = await this.prisma.offer.findMany({
      where: { providerId },
      orderBy: { submittedAt: 'desc' },
      include: providerOfferInclude,
    });

    // H-05: only for the offers this provider won, read from the round each won.
    const completedRounds = await this.prisma.serviceRequestMatchRound.findMany({
      where: {
        matchedOfferId: { in: offers.filter((offer) => offer.status === OfferStatus.ACCEPTED).map((offer) => offer.id) },
        status: MatchRoundStatus.COMPLETED,
      },
      select: { matchedOfferId: true, completedAt: true },
    });
    const completedAtByOffer = new Map(completedRounds.map((round) => [round.matchedOfferId, round.completedAt]));

    const projected = await this.withRefundSettlements(offers.map(withRefundEligibility));
    const openable = await this.openableRequestIds(providerId, offers.map((offer) => offer.requestId));
    return projected.map((offer) => ({
      ...offer,
      jobCompletedAt: completedAtByOffer.get(offer.id) ?? null,
      canOpenRequest: openable.has(offer.requestId),
    }));
  }

  /**
   * Of these requests, the ones `getMatchingRequest` would answer for this
   * provider now — the same conditions, so a link drawn from this never opens
   * a 404. The request's status alone does not say it: a request reopened
   * after a service issue is APPROVED and closed to the business it failed
   * with, and one outside the categories or areas the business serves today is
   * closed to it too.
   */
  private async openableRequestIds(providerId: string, requestIds: string[]): Promise<Set<string>> {
    if (requestIds.length === 0) return new Set();
    const provider = await this.prisma.providerProfile.findUniqueOrThrow({
      where: { id: providerId },
      include: discoveryProviderInclude,
    });
    if (provider.status !== ProviderStatus.APPROVED) return new Set();

    const requests = await this.prisma.serviceRequest.findMany({
      where: {
        id: { in: requestIds },
        status: ServiceRequestStatus.APPROVED,
        currentRound: { status: MatchRoundStatus.OPEN },
        ...notExcludedFromRequestFilter(providerId),
      },
      select: providerVisibilityRequestSelect,
    });
    return new Set(
      requests.filter((request) => canProviderActOnRequest(provider, request, providerId)).map((request) => request.id),
    );
  }

  /**
   * The net of each refunded offer's refund (CMP-004 S4), read by exact
   * reference through `creditRefundedTransactionId` in one query for the
   * whole list — the same figure the refund response and the e-mail carry.
   * Null for an offer that was never refunded. The refund of an acceptance
   * charge (BUG-OFFER-REFUND-ACCEPT-001) is read the same way, through
   * `creditRechargeRefundedTransactionId`.
   */
  private async withRefundSettlements<
    T extends { creditRefundedTransactionId: string | null; creditRechargeRefundedTransactionId: string | null },
  >(
    offers: T[],
  ): Promise<
    Array<
      T & {
        creditRefundSettlement: OfferRefundSettlement | null;
        creditRechargeRefundSettlement: OfferRefundSettlement | null;
      }
    >
  > {
    const refundIds = offers
      .flatMap((offer) => [offer.creditRefundedTransactionId, offer.creditRechargeRefundedTransactionId])
      .filter((id): id is string => id !== null);
    const settlements = await readOfferRefundSettlements(this.prisma, refundIds);
    return offers.map((offer) => ({
      ...offer,
      creditRefundSettlement: offer.creditRefundedTransactionId ? (settlements.get(offer.creditRefundedTransactionId) ?? null) : null,
      creditRechargeRefundSettlement: offer.creditRechargeRefundedTransactionId
        ? (settlements.get(offer.creditRechargeRefundedTransactionId) ?? null)
        : null,
    }));
  }

  async getProviderOffer(providerId: string, offerId: string) {
    await this.ensureProviderExists(providerId);
    const offer = await this.prisma.offer.findFirst({
      where: { id: offerId, providerId },
      include: providerOfferInclude,
    });

    if (!offer) {
      throw new NotFoundException('Offer not found');
    }

    /*
     * What the winner needs to actually do the job, and only the winner.
     *
     * A provider whose offer was accepted has to carry the work out, and the
     * two things that say what the work *is* — the customer's description and
     * the answers to the category's required questions — were reachable only
     * from the discovery screen, which stops answering once the request leaves
     * APPROVED. So the provider who won lost sight of the brief at the moment
     * they needed it.
     *
     * Decided here rather than on the screen: the status is the platform's
     * fact, not the caller's claim. Anything short of ACCEPTED gets null — a
     * losing offer, a withdrawn one, one still waiting — so no provider learns
     * anything from this that they did not already have while the request was
     * open, and a rival learns nothing at all.
     *
     * It also stays off the offers *list*, which shares `providerOfferInclude`
     * with this route: a list is a place to choose from, and it has no reason
     * to carry a brief for every row.
     */
    const acceptedWorkScope =
      offer.status === OfferStatus.ACCEPTED
        ? await this.loadAcceptedWorkScope(offer.id, offer.requestId)
        : null;

    // REL-002 Faz 3: what became of the match this offer won, read from the
    // round it won (an ACCEPTED offer of a FAILED round stays ACCEPTED). Null
    // for an offer that never won. The incident's number and reason only —
    // the customer's note reaches the provider masked, by mail (Faz 4 adds
    // the panel view).
    const wonRound =
      offer.status === OfferStatus.ACCEPTED || offer.status === OfferStatus.CANCELLED
        ? await this.prisma.serviceRequestMatchRound.findUnique({
            where: { matchedOfferId: offer.id },
            select: {
              status: true,
              completedAt: true,
              failedAt: true,
              failureIncident: { select: { incidentNumber: true, reason: true, reportedAt: true } },
            },
          })
        : null;
    const matchOutcome = wonRound ? matchOutcomeOf(wonRound.status) : null;

    const [projected] = await this.withRefundSettlements([withRefundEligibility(offer)]);
    return {
      ...projected!,
      acceptedWorkScope,
      matchOutcome,
      jobCompletedAt: wonRound?.status === MatchRoundStatus.COMPLETED ? wonRound.completedAt : null,
      canOpenRequest: (await this.openableRequestIds(providerId, [offer.requestId])).has(offer.requestId),
      matchFailure:
        wonRound?.status === MatchRoundStatus.FAILED && wonRound.failureIncident
          ? {
              failedAt: wonRound.failedAt,
              incidentNumber: wonRound.failureIncident.incidentNumber,
              reason: wonRound.failureIncident.reason,
            }
          : null,
    };
  }

  /**
   * The brief for an accepted offer: what the job is, and nothing about who it
   * is for.
   *
   * Deliberately narrower than the discovery payload. It leaves out the
   * customer's name, phone and e-mail, and it leaves out the address note and
   * neighbourhood too: whether a provider may reach the customer, and where
   * exactly, is what the contact-sharing flow decides — behind its own flag,
   * its own disclosure and its own audit row. Nothing here may become a second,
   * quieter way to answer that question, so the location it carries is the
   * city and district the offer already quoted.
   *
   * Only the required questions. The optional ones are the customer's own
   * discretion and are scored as a bonus rather than as part of the brief.
   */
  private async loadAcceptedWorkScope(offerId: string, requestId: string) {
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id: requestId },
      select: {
        matchedOfferId: true,
        currentRoundId: true,
        currentRound: { select: { status: true, matchedOfferId: true } },
        description: true,
        answers: {
          where: { question: { isRequired: true } },
          orderBy: { createdAt: 'asc' },
          select: {
            questionKey: true,
            questionLabel: true,
            questionType: true,
            value: true,
            question: ANSWER_QUESTION_SELECT,
          },
        },
      },
    });

    // REL-002: an ACCEPTED offer alone is not enough. The brief belongs to
    // the winner of the request's *current* round while that round is matched
    // or completed, and the request's projection must agree. The winner of an
    // earlier round that a later one replaced sees nothing of the later round.
    if (
      !request ||
      !isWorkScopeRound(request.currentRound.status) ||
      request.currentRound.matchedOfferId !== offerId ||
      request.matchedOfferId !== offerId
    ) {
      return null;
    }

    const offer = await this.prisma.offer.findUnique({
      where: { id: offerId },
      select: { matchRoundId: true },
    });
    if (offer?.matchRoundId !== request.currentRoundId) {
      return null;
    }

    return {
      description: request.description,
      requiredAnswers: request.answers.map(withAnswerDisplay),
    };
  }

  /**
   * Takes a provider's own live offer off the table.
   *
   * The conditional update is the whole concurrency guard: only an offer that is
   * still in {@link WITHDRAWABLE_OFFER_STATUSES} can become WITHDRAWN, so of two
   * simultaneous withdrawals exactly one updates a row and the other reaches the
   * business rule. The same clause is what a simultaneous acceptance loses
   * against — the customer path only moves offers that are not already closed —
   * so the pair can never both write a terminal state.
   *
   * No ledger row is written and neither creditCost nor
   * creditRefundedTransactionId is touched: the provider chose to walk away from
   * an offer the platform already delivered, and that spend stands. The refund
   * policy reports the same verdict for the resulting record.
   */
  async withdrawProviderOffer(providerId: string, offerId: string) {
    await this.ensureProviderExists(providerId);
    const now = new Date();

    return runSerializable(
      this.prisma,
      async (tx) => {
          const offer = await tx.offer.findFirst({
            where: { id: offerId, providerId },
            select: { id: true, requestId: true, matchRoundId: true },
          });

          // Somebody else's offer is indistinguishable from a missing one, so a
          // provider cannot probe for offer ids it does not own.
          if (!offer) {
            throw new NotFoundException('Offer not found');
          }

          const request = await getCurrentRoundOrThrow(tx, offer.requestId);

          // A matched, completed, cancelled or expired request is settled. Its
          // offers stay exactly as that lifecycle left them.
          if (request.status !== ServiceRequestStatus.APPROVED) {
            throw offerNotWithdrawableException();
          }

          // An offer of a round that is no longer the current OPEN one is
          // history (REL-002): 409 OFFER_ROUND_CLOSED.
          assertOfferRoundCurrentAndOpen(offer.matchRoundId, request);

          const withdrawn = await tx.offer.updateMany({
            where: {
              id: offerId,
              providerId,
              status: { in: [...WITHDRAWABLE_OFFER_STATUSES] },
            },
            data: {
              status: OfferStatus.WITHDRAWN,
              withdrawnAt: now,
            },
          });

          if (withdrawn.count !== 1) {
            throw offerNotWithdrawableException();
          }

          const updated = await tx.offer.findUniqueOrThrow({
            where: { id: offerId },
            include: providerOfferInclude,
          });

          return withRefundEligibility(updated);
      },
      { label: 'providers.withdrawProviderOffer' },
    );
  }

  /**
   * `serverChosenCategoryIds`, when supplied, replaces the list the body
   * carries — and skips {@link ProvidersService.ensureActiveCategories} with
   * it.
   *
   * Only the invitation flow supplies it, and both halves of that are
   * deliberate. Replacing rather than merging is what makes "which service is
   * this application for" a fact the server derives; skipping the check is
   * because that check asks whether a *provider* may select the category, and
   * the answer for a draft is no by design. What may be invited to is a
   * different and stricter question, already answered against the stored row on
   * every single use of the link — see ProviderInvitesService.resolveLiveInvite,
   * which re-reads the category's kind and status rather than trusting what
   * they were when the link was issued.
   */
  private async normalizeAndValidatePayload(
    dto: ProviderApplicationInput,
    serverChosenCategoryIds?: string[],
    /**
     * The areas the profile already holds, on an edit. Only the overlap rule
     * reads them, and only to leave a pair it did not create alone — see
     * normalizeServiceAreas. A new application passes nothing.
     */
    alreadyStoredAreas: readonly ScopedArea[] = [],
  ): Promise<NormalizedProviderPayload> {
    const categoryIds = normalizeCategoryIds(serverChosenCategoryIds ?? dto.categoryIds ?? []);
    // MATCH-001: whether any chosen category is matched on location at all.
    const categoryModels = await this.prisma.serviceCategory.findMany({
      where: { id: { in: categoryIds } },
      select: { deliveryModel: true },
    });
    const serviceAreas = normalizeServiceAreas(
      dto.serviceAreas ?? [],
      alreadyStoredAreas,
      providerNeedsServiceArea(categoryModels),
    );
    const address = normalizeBusinessAddress(dto);

    if (!serverChosenCategoryIds) {
      await this.ensureActiveCategories(categoryIds);
    }

    return {
      businessName: normalizeRequiredString(dto.businessName, 'Business name'),
      contactName: normalizeRequiredString(dto.contactName, 'Contact name'),
      phone: normalizePhone(dto.phone),
      // Folded to lower case, like User.email: the claim flow decides who may
      // take an application over by comparing the two, and a comparison between
      // a folded value and an unfolded one fails for anybody who typed a
      // capital letter.
      email: normalizeProviderEmail(dto.email),
      taxType: dto.taxType === undefined ? undefined : normalizeNullableString(dto.taxType),
      taxNumber: dto.taxNumber === undefined ? undefined : normalizeNullableString(dto.taxNumber),
      businessRegistration: requireValidBusinessRegistration(
        dto.businessRegistrationType,
        dto.businessRegistrationNumber,
      ),
      // Canonical spelling, for the same reason the service areas above get it:
      // discovery compares a request's city and district against these as text.
      city: address.city,
      district: address.district,
      addressNote: normalizeNullableString(dto.addressNote),
      description: normalizeNullableString(dto.description),
      categoryIds,
      serviceAreas,
    };
  }

  /**
   * A provider may only newly select a category enrollment is open on: a live
   * service, or a draft an operator has opened to applications. See
   * isProviderEnrollmentOpen.
   *
   * Kind matters as much as status. A GROUP is a folder and a ROUTER is a
   * question — neither describes work anybody performs, so neither may end up
   * in a provider's service list, where it would silently never match a
   * request. Providers already attached to a category that later closes keep
   * their row; only new selections are refused.
   */
  private async ensureActiveCategories(categoryIds: string[]) {
    const categories = await this.prisma.serviceCategory.findMany({
      where: { id: { in: categoryIds } },
      select: { id: true, kind: true, status: true, providerEnrollmentOpen: true },
    });

    if (categories.length !== categoryIds.length) {
      throw new BadRequestException('Category IDs must reference active categories');
    }

    if (!categories.every((category) => canBeSelectedByProviders(category))) {
      throw new BadRequestException('Category IDs must reference active categories');
    }
  }

  private async ensureProviderExists(id: string) {
    const provider = await this.prisma.providerProfile.findUnique({
      where: { id },
      // The status comes back so a caller can tell an actual transition from a
      // re-save of the state the row already had.
      select: { id: true, status: true },
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    return provider;
  }

  /**
   * Runs a notification and swallows whatever it throws.
   *
   * Every caller is past its commit point, so an escaping error could only turn
   * a completed action into a failed response. Transport failures are already
   * recorded in NotificationLog; this guards against a bug in the composing
   * code itself.
   */
  private async notify(run: () => Promise<unknown>, providerId: string) {
    try {
      await run();
    } catch (error) {
      this.logger.error(
        `Failed to send a notification for provider ${providerId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private async getProviderForUpdate(id: string) {
    const provider = await this.prisma.providerProfile.findUnique({
      where: { id },
      select: { id: true, userId: true, email: true, claimedAt: true },
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    return provider;
  }

  private async getApprovedProviderForDiscovery(
    providerId: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const provider = await client.providerProfile.findUnique({
      where: { id: providerId },
      include: discoveryProviderInclude,
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    if (provider.status !== ProviderStatus.APPROVED) {
      throw new ForbiddenException('Provider must be approved to view matching requests');
    }

    return provider;
  }

  /**
   * Whether this provider may act on this request at all.
   *
   * One clause changed for vitrin, and it is the interesting one: a request
   * reserved for **this** provider is reachable while it is still SUBMITTED.
   *
   * That is not a relaxation of moderation. A direct lead has no moderation
   * step before it reaches the business it was addressed to — the card it came
   * from is already approved, and the customer chose that business by name —
   * so waiting for APPROVED would mean the addressee could not answer a lead
   * they can already see. Everybody else still needs APPROVED, including the
   * same provider on any other request, and a released lead re-enters ordinary
   * moderation before any second business sees it.
   *
   * Returns the request's gate so the offer path can hand it to the resolver
   * without reading the row twice.
   *
   * Also the report path's gate: `RequestReportsService.createForProvider`
   * calls this directly so a report can never confirm the existence of a
   * request the caller was not shown.
   */
  async ensureProviderCanSeeRequest(providerId: string, requestId: string) {
    const provider = await this.getApprovedProviderForDiscovery(providerId);
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id: requestId },
      select: providerVisibilityRequestSelect,
    });

    if (
      !request ||
      !canProviderActOnRequest(provider, request, providerId) ||
      // REL-002 Faz 3: excluded is "does not exist" for this provider — the
      // offer path and the report path both come through here.
      (await isProviderExcluded(this.prisma, requestId, providerId))
    ) {
      throw new NotFoundException('Request not found');
    }

    return { directShowcaseProviderId: request.directShowcaseProviderId };
  }

  private async getProviderCreditBalance(providerId: string) {
    const latestTransaction = await this.prisma.providerCreditTransaction.findFirst({
      where: { providerId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { balanceAfter: true },
    });

    return latestTransaction?.balanceAfter ?? 0;
  }

  private async countMatchingApprovedRequests(providerId: string) {
    const requests = await this.listMatchingRequests(providerId, {});
    return requests.length;
  }
}

/** What became of a won match, as the provider's offer screen reads it. */
function matchOutcomeOf(status: MatchRoundStatus): 'ACTIVE' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | null {
  switch (status) {
    case MatchRoundStatus.MATCHED:
      return 'ACTIVE';
    case MatchRoundStatus.COMPLETED:
      return 'COMPLETED';
    case MatchRoundStatus.FAILED:
      return 'FAILED';
    case MatchRoundStatus.CANCELLED:
      return 'CANCELLED';
    default:
      return null;
  }
}

/** The round states in which a round's winner works on (or finished) the job. */
function isWorkScopeRound(status: MatchRoundStatus): boolean {
  return status === MatchRoundStatus.MATCHED || status === MatchRoundStatus.COMPLETED;
}

/** What discovery reads of a business: the categories it may answer in and its areas. */
const discoveryProviderInclude = {
  serviceCategories: {
    // The single choke point for discovery, request detail and offering:
    // a DRAFT binding is release preparation, not supply, so it must not
    // put an admin's smoke-test request in front of a provider or let one
    // spend a credit on it. When the category is released the same row
    // starts matching here with nothing to migrate.
    where: { category: { status: { not: ServiceCategoryStatus.DRAFT } } },
    select: { categoryId: true },
  },
  serviceAreas: {
    select: { city: true, district: true, neighborhood: true },
  },
} satisfies Prisma.ProviderProfileInclude;

/** The request columns {@link canProviderActOnRequest} reads. */
const providerVisibilityRequestSelect = {
  id: true,
  status: true,
  categoryId: true,
  city: true,
  district: true,
  neighborhood: true,
  // MATCH-001: whether the area step applies at all.
  deliveryMode: true,
  phoneVerifiedAt: true,
  directShowcaseProviderId: true,
} satisfies Prisma.ServiceRequestSelect;

/**
 * Whether this (APPROVED) provider may act on this request at all — the one
 * predicate the offer path's fast check and its in-transaction authority both
 * apply (see {@link ProvidersService.ensureProviderCanSeeRequest} for why a
 * provider's own direct lead is reachable while still SUBMITTED).
 */
function canProviderActOnRequest(
  provider: {
    serviceCategories: { categoryId: string }[];
    serviceAreas: ProviderServiceAreaLike[];
  },
  request: Prisma.ServiceRequestGetPayload<{ select: typeof providerVisibilityRequestSelect }>,
  providerId: string,
): boolean {
  const isOwnDirectLead = request.directShowcaseProviderId === providerId;

  return (
    isRequestVisibleToProviders(request) &&
    isRequestVisibleToDirectGate(request, providerId) &&
    (request.status === ServiceRequestStatus.APPROVED ||
      (isOwnDirectLead && request.status === ServiceRequestStatus.SUBMITTED)) &&
    provider.serviceCategories.some((item) => item.categoryId === request.categoryId) &&
    matchesRequestLocation(provider.serviceAreas, request)
  );
}

/** What a committed offer did with the vitrin allowance, for the post-commit event. */
type AllowanceOutcome =
  | { kind: 'CONSUMED'; usage: AllowanceUsageReceipt }
  | { kind: 'PAID_FALLBACK'; showcaseLeadId: string };

/**
 * A second offer in the same round, from the pre-check or from the unique
 * index. Same status and message as before; the code is new (G-07), so the web
 * form can say so instead of reaching its error boundary.
 */
function offerAlreadySubmitted() {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: OFFER_ALREADY_SUBMITTED_CODE,
    message: 'Provider already submitted an offer for this request',
  });
}

/** The repriced-offer 409, shared by the marketplace and direct-lead checks. */
function creditCostChanged(
  expectedCreditCost: number | null,
  actualCreditCost: number,
  message = 'Bu kategorinin teklif maliyeti güncellendi.',
  extra: { allowanceVoided?: true } = {},
) {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: CREDIT_COST_CHANGED_CODE,
    message,
    expectedCreditCost,
    actualCreditCost,
    ...extra,
  });
}

/** The direct-lead wording of the same 409: the price moved because the free slots did. */
const DIRECT_LEAD_COST_CHANGED_MESSAGE =
  'Bu teklifin maliyeti değişti: ücretsiz vitrin teklif hakkınız kalmadı. Güncel maliyeti kontrol edip yeniden gönderin.';

/**
 * SHOWCASE-ALLOWANCE-004 — the same 409 when the run's free offers were voided
 * by the platform rather than spent. Says what happened, never why.
 */
const DIRECT_LEAD_ALLOWANCE_VOID_MESSAGE =
  'Bu teklifin maliyeti değişti: bu vitrin yayınının ücretsiz teklif hakkı iptal edildi. Güncel maliyeti kontrol edip yeniden gönderin.';

const providerInclude = {
  user: {
    select: { id: true, email: true, phone: true, name: true, role: true },
  },
  serviceCategories: {
    include: {
      category: {
        // kind, status and the enrollment switch travel with every binding
        // because they are what decides which of the two lists a binding lands
        // in — see visibleServiceCategories and upcomingServiceCategories.
        // Every non-admin projection narrows this back down.
        select: {
          id: true,
          name: true,
          slug: true,
          kind: true,
          status: true,
          providerEnrollmentOpen: true,
        },
      },
    },
    orderBy: { createdAt: 'asc' },
  },
  serviceAreas: {
    orderBy: [{ city: 'asc' }, { district: 'asc' }, { neighborhood: 'asc' }],
  },
  // CMP-006 PR-C: type and mask only. The raw number is read by one audited
  // route (BusinessRegistrationService.readRaw) and by nothing that builds a
  // provider response.
  businessRegistration: businessRegistrationMaskedSelect,
} satisfies Prisma.ProviderProfileInclude;

/**
 * Every non-public provider response goes through here (CMP-006 PR-C): the
 * legacy free-text tax number leaves only masked — it is often a T.C.
 * identity number — and the registration relation becomes its view, with
 * "unspecified" for a profile that has none.
 */
function toProviderRecord<
  T extends {
    taxNumber: string | null;
    businessRegistration: { type: BusinessRegistrationType; numberMasked: string | null; updatedAt: Date } | null;
  },
>(provider: T) {
  // CMP-006 PR-D: the application channel exists for the campaign engine; no
  // provider record carries it.
  const { taxNumber, businessRegistration, applicationSourceChannel: _channel, ...rest } = provider as T & {
    applicationSourceChannel?: unknown;
  };
  return {
    ...rest,
    taxNumberMasked: maskLegacyTaxNumber(taxNumber),
    businessRegistration: registrationView(businessRegistration),
  };
}

/** The list carries no legacy tax number at all, masked or not. */
function toProviderListRecord<
  T extends {
    taxNumber: string | null;
    businessRegistration: { type: BusinessRegistrationType; numberMasked: string | null; updatedAt: Date } | null;
  },
>(provider: T) {
  const { taxNumberMasked: _legacy, ...rest } = toProviderRecord(provider);
  return rest;
}

/**
 * PROVIDER-STATUS-001: a suspended provider approved again. Its own notice,
 * and no campaign approval fact — the first approval already was one.
 */
function isReactivation(from: ProviderStatus, to: ProviderStatus): boolean {
  return from === ProviderStatus.SUSPENDED && to === ProviderStatus.APPROVED;
}

/**
 * The provider's own view of their profile: the owner branch of
 * `GET /providers/:id`, `/providers/me`, the dashboard, and the answers to the
 * provider's own create and save (PROVIDER-STATUS-001).
 *
 * An allow-list, not the operator's record minus a few keys: the moderation
 * fields — the internal note and the rejection and suspension reasons — are
 * the operator's record of a decision and stay on the admin screens, and a
 * column added to the table later stays off this shape until someone adds it
 * here on purpose. The categories are narrowed the way every non-operator
 * projection narrows them.
 */
function toOwnerProviderRecord(provider: Prisma.ProviderProfileGetPayload<{ include: typeof providerInclude }>) {
  const record = toProviderRecord(withVisibleServiceCategories(provider));
  return {
    id: record.id,
    userId: record.userId,
    businessName: record.businessName,
    contactName: record.contactName,
    phone: record.phone,
    email: record.email,
    taxType: record.taxType,
    taxNumberMasked: record.taxNumberMasked,
    city: record.city,
    district: record.district,
    addressNote: record.addressNote,
    description: record.description,
    status: record.status,
    approvedAt: record.approvedAt,
    rejectedAt: record.rejectedAt,
    // D3: the standard reason only, and only while the application stands refused.
    rejection:
      record.status === ProviderStatus.REJECTED ? publicRejection('provider', record.rejectionCode) : null,
    suspendedAt: record.suspendedAt,
    claimedAt: record.claimedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    user: record.user,
    businessRegistration: record.businessRegistration,
    serviceCategories: record.serviceCategories,
    upcomingServiceCategories: record.upcomingServiceCategories,
    serviceAreas: record.serviceAreas,
  };
}

/**
 * The binding shape everyone who is not an operator sees.
 *
 * Two jobs in one function, and they belong together: DRAFT bindings are
 * dropped, and the surviving ones are narrowed back to the exact
 * `{ id, category: { id, name, slug } }` shape every caller written before this
 * change already speaks. The narrowing is not cosmetic — `status` on a category
 * would newly tell a stranger that a service has been closed, which the public
 * catalogue does not say either.
 *
 * Applied on the way out of the service rather than in each query, so a future
 * read path that forgets it is a path that returns *more* rows than it should
 * and is caught by the leak tests, instead of one that silently omits the
 * filter in a `where` nobody reviews.
 */
type ProviderCategoryBinding = {
  id: string;
  category: {
    id: string;
    name: string;
    slug: string;
    kind: ServiceCategoryKind;
    status: ServiceCategoryStatus;
    providerEnrollmentOpen: boolean;
  };
};

function visibleServiceCategories(
  bindings: readonly ProviderCategoryBinding[],
): Array<{ id: string; category: { id: string; name: string; slug: string } }> {
  return bindings
    .filter((binding) => isLiveProviderBinding(binding.category))
    .map((binding) => ({
      id: binding.id,
      category: {
        id: binding.category.id,
        name: binding.category.name,
        slug: binding.category.slug,
      },
    }));
}

/**
 * The DRAFT half of the same bindings, in the same narrowed shape.
 *
 * Its own list rather than a flag on the one above, and that separation is the
 * contract: everything downstream — matching, offering, e-mail — reads
 * `serviceCategories`, and a draft appearing there would put a provider in
 * front of requests for a service that takes none. This list is read by a panel
 * and by nothing else.
 *
 * It exists because a provider can now make this binding themselves. Before,
 * only an operator could, so hiding it cost the provider nothing; now a
 * category that vanished the moment it was chosen would read as a bug rather
 * than as a release process.
 *
 * Which is exactly why it is bounded by enrollment rather than by DRAFT alone.
 * A draft an operator opened is one this provider could have chosen and can
 * already see on their own application form — naming it back to them discloses
 * nothing. A draft still closed to applications is the unreleased catalogue:
 * the operator bound them to it while preparing a service nobody has announced,
 * and it stays as invisible to them as it was before any of this.
 */
function upcomingServiceCategories(
  bindings: readonly ProviderCategoryBinding[],
): Array<{ id: string; category: { id: string; name: string; slug: string } }> {
  return bindings
    .filter(
      (binding) =>
        !isLiveProviderBinding(binding.category) && isProviderEnrollmentOpen(binding.category),
    )
    .map((binding) => ({
      id: binding.id,
      category: {
        id: binding.category.id,
        name: binding.category.name,
        slug: binding.category.slug,
      },
    }));
}

/**
 * The same narrowing, over a whole provider record, plus the drafts in their
 * own list.
 *
 * Used for the owner and the operator, and never for the public shape — which
 * toPublicProvider builds as its own allow-list and which carries no draft at
 * all.
 */
function withVisibleServiceCategories<
  T extends { serviceCategories: readonly ProviderCategoryBinding[] },
>(provider: T) {
  return {
    ...provider,
    serviceCategories: visibleServiceCategories(provider.serviceCategories),
    upcomingServiceCategories: upcomingServiceCategories(provider.serviceCategories),
  };
}

/**
 * Which other domains an operator's provider response may carry
 * (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001): each flag is the read
 * permission of the route that owns that data on its own.
 */
type ProviderEmbedScope = { credit: boolean; offers: boolean; packagePurchases: boolean };

function providerEmbedScope(viewer: AuthUser | null): ProviderEmbedScope {
  return {
    credit: mayEmbed(viewer, AdminPermission.FINANCE_LEDGER_READ),
    offers: mayEmbed(viewer, AdminPermission.OFFERS_READ),
    packagePurchases: mayEmbed(viewer, AdminPermission.PACKAGE_PURCHASES_READ),
  };
}

export type ProviderVisibility = 'public' | 'owner' | 'admin';

function resolveProviderVisibility(
  provider: { userId: string | null },
  user: AuthUser | null,
): ProviderVisibility {
  if (!user) {
    return 'public';
  }

  /*
   * Any staff account gets the operator's projection (PR-0).
   *
   * This is a *view* decision, not an authorization one: it widens what an
   * operator is shown, and which operators exist is decided by the route's
   * permission before this runs. Keeping it on SUPER_ADMIN would mean two
   * staff accounts holding the same read permission saw different profiles,
   * which is the drift the single permission source exists to prevent.
   */
  if (isStaff(user)) {
    // The operator's projection is the provider list's (PROVIDERS_READ): a
    // staff account without it — a support or finance role — reads this
    // public route as the public does, not as the provider screens would
    // show it (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001).
    return mayEmbed(user, AdminPermission.PROVIDERS_READ) ? 'admin' : 'public';
  }

  if (user.role === UserRole.PROVIDER && provider.userId && provider.userId === user.id) {
    return 'owner';
  }

  return 'public';
}

/**
 * The only shape an unauthenticated or unrelated caller may see.
 *
 * Deliberately omitted: the linked platform `user` object, phone, e-mail,
 * contactName, tax type/number, addressNote, and the moderation fields
 * (moderationNote, rejectionReason, approved/rejected/suspended timestamps).
 * Built as an allow-list so a future column is private until someone
 * consciously adds it here.
 */
function toPublicProvider(
  provider: Prisma.ProviderProfileGetPayload<{ include: typeof providerInclude }>,
) {
  return {
    id: provider.id,
    businessName: provider.businessName,
    city: provider.city,
    district: provider.district,
    description: provider.description,
    status: provider.status,
    createdAt: provider.createdAt,
    // Narrowed here as well as at the owner branch: this function is the
    // allow-list for the public shape, so the rule has to be readable in it.
    serviceCategories: visibleServiceCategories(provider.serviceCategories),
    serviceAreas: provider.serviceAreas,
    visibility: 'public' as const,
    // Whether the public page may be indexed (SEO-003): the rule reads the
    // full bindings and areas loaded above and answers a boolean; nothing it
    // read joins the projection.
    seoIndexable: isProviderIndexable(provider),
  };
}

function ensureProviderUpdateAccess(
  provider: { userId: string | null },
  user: AuthUser | null,
) {
  if (!user) {
    throw new ForbiddenException('Provider profile requires authentication');
  }

  /*
   * Staff: a SUPER_ADMIN, or an ADMIN the route has already checked for
   * PROVIDERS_WRITE (`@RequiresPermissionFromStaff`, RG-7 §12.3).
   *
   * This function is about *ownership* and always was; it says "an operator is
   * not bound by it". Before PR-0 "an operator" could only mean SUPER_ADMIN,
   * because no other staff kind existed — the widening here is the same rule
   * with the same meaning, not a new exemption. What decides whether a
   * particular operator may be here at all is the permission, and that has
   * already been answered by the time this runs.
   */
  if (isStaff(user)) {
    return;
  }

  if (user.role === UserRole.CUSTOMER) {
    throw new ForbiddenException('Customers cannot update provider profiles');
  }

  // Guest applications have no owner yet: an anonymous or third-party edit is
  // never allowed, and an applicant reaches their own application by claiming
  // it — which makes them the owner — not by editing it as a stranger.
  if (!provider.userId) {
    throw new ForbiddenException('Unclaimed provider profiles can only be updated by an admin');
  }

  if (user.role !== UserRole.PROVIDER || user.id !== provider.userId) {
    throw new ForbiddenException('Provider access denied');
  }
}

/**
 * Whether the application about to be written will have no owning account.
 *
 * A signed-in PROVIDER owns whatever they create; everybody else — an
 * anonymous visitor, and an operator submitting on somebody's behalf — produces
 * an application nobody owns yet, which is exactly what the claim flow hands
 * over later. The rule is stated once here because it decides two things that
 * must never disagree: whether a contact address is mandatory, and whether a
 * claim invitation is issued.
 */
function willBeUnownedApplication(user: AuthUser | null): boolean {
  return user?.role !== UserRole.PROVIDER;
}

/**
 * The one write failure an application has that is not a programming error.
 *
 * P2002 here can only be the unique index on ProviderProfile.userId — two
 * requests from the same provider account racing each other past the read in
 * {@link ProvidersService.prepareApplication}. The database is the source of
 * truth for that rule; this turns its refusal into the same 409 the read
 * produces, rather than a 500.
 */
function translateApplicationWriteError(error: unknown): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    return new ConflictException('Bu hesap için zaten bir hizmet veren profili var.');
  }

  return error;
}

/**
 * A guest application must be reachable, or nobody can ever be given it.
 *
 * Only enforced while PROVIDER_CLAIM_ENABLED is on and only for applications
 * that will have no owner: with the flag off the address stays as optional as
 * it has always been, so nothing about today's guest form changes.
 */
function requireClaimableApplicationEmail(email: string | null) {
  if (!email) {
    throw new BadRequestException({
      statusCode: HttpStatus.BAD_REQUEST,
      error: 'Bad Request',
      code: PROVIDER_EMAIL_REQUIRED_CODE,
      message: 'Başvuruyu hesabınıza bağlayabilmemiz için e-posta adresi gerekli.',
    });
  }

  if (!isValidProviderEmail(email)) {
    throw new BadRequestException({
      statusCode: HttpStatus.BAD_REQUEST,
      error: 'Bad Request',
      code: PROVIDER_EMAIL_REQUIRED_CODE,
      message: 'Geçerli bir e-posta adresi girin.',
    });
  }
}

/** A-07: the fields staff correct, in the order the form lists them. */
const PROVIDER_DETAIL_FIELDS = [
  'businessName',
  'contactName',
  'phone',
  'email',
  'city',
  'district',
  'addressNote',
  'description',
] as const;

const providerDetailSelect = {
  businessName: true,
  contactName: true,
  phone: true,
  email: true,
  city: true,
  district: true,
  addressNote: true,
  description: true,
} satisfies Prisma.ProviderProfileSelect;

/**
 * A *claimed* profile's contact address is frozen.
 *
 * The lock exists for one reason: a claim grants ownership by proving control
 * of exactly this address, and the new account's own e-mail is set equal to it
 * at that moment. Letting either side move afterwards would point a later
 * invitation — or a support conversation driven off the application — at
 * somebody who is not the owner. Admins are not exempt; the invariant protects
 * the owner, not the operator.
 *
 * `claimedAt`, not `userId`, is what that reasoning is about. A profile created
 * by a provider who was already signed in was never claimed and never had an
 * address vouched for, so freezing it would be a rule with no argument behind
 * it — and a retroactive one: such a profile may legitimately carry no address
 * at all, and the lock would leave it unable to ever gain one. Those profiles
 * keep the editing behaviour they have always had.
 *
 * Unclaimed applications also stay editable, which is the supported way to fix
 * an address that was typed wrong before a fresh invitation is issued.
 *
 * Comparison is case-insensitive, so re-submitting an unchanged legacy value is
 * not a change; clearing the address is one, and is refused like any other.
 */
function ensureContactEmailStable(
  provider: { claimedAt: Date | null; email: string | null },
  nextEmail: string | null,
) {
  if (!provider.claimedAt || sameProviderEmail(provider.email, nextEmail)) {
    return;
  }

  throw new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: PROVIDER_EMAIL_IMMUTABLE_CODE,
    message:
      'Sahiplenilmiş bir başvurunun e-posta adresi değiştirilemez. Diğer bilgileri güncelleyebilirsiniz.',
  });
}

/**
 * What a provider sees of the request its own offer sits on.
 *
 * City and district and no finer: those two are what the offer was priced
 * against and what discovery matched on, so the provider already had them. The
 * neighbourhood used to be here too, on every offer of every status, which made
 * this a second and much quieter answer to a question the contact-sharing flow
 * is supposed to own — that flow decides whether a provider learns where the
 * customer actually is, behind its own flag, its own disclosure and its own
 * audit row. Nothing rendered it, so it left silently.
 */
const providerOfferInclude = {
  request: {
    select: {
      id: true,
      requestNumber: true,
      city: true,
      district: true,
      budgetMin: true,
      budgetMax: true,
      preferredDate: true,
      preferredDateEnd: true,
      urgency: true,
      qualityScore: true,
      status: true,
      category: {
        select: { id: true, name: true, slug: true },
      },
    },
  },
} satisfies Prisma.OfferInclude;

function normalizeCategoryIds(categoryIds: string[]) {
  if (!Array.isArray(categoryIds) || categoryIds.length === 0) {
    throw new BadRequestException('At least one categoryId is required');
  }

  const normalized = categoryIds.map((categoryId) => normalizeRequiredString(categoryId, 'Category ID'));
  const uniqueIds = new Set(normalized);

  if (uniqueIds.size !== normalized.length) {
    throw new BadRequestException('Duplicate categoryIds are not allowed');
  }

  return normalized;
}

/**
 * The business address, in the canonical spelling of the shipped location list.
 *
 * The DTO already refused a pair that does not exist; this is what stops
 * "istanbul" and "İstanbul" from becoming two different places on a screen that
 * lists providers by city.
 */
function normalizeBusinessAddress(dto: Pick<CreateProviderDto, 'city' | 'district'>) {
  const resolved = resolveLocation({
    city: normalizeRequiredString(dto.city, 'City'),
    district: normalizeRequiredString(dto.district, 'District'),
  });

  if (!resolved) {
    throw new BadRequestException(
      'Seçilen il ve ilçe birlikte geçerli bir adres oluşturmuyor.',
    );
  }

  return { city: resolved.city, district: resolved.district };
}

/**
 * Every service area an application carries, canonical, scoped and checked
 * against each other.
 *
 * Three refusals, and they are three different mistakes:
 *
 *  - an area that names no real place — discovery compares these against a
 *    request as plain text, so an area at a place that does not exist is an
 *    area that matches nothing, silently and forever;
 *  - the same area twice, which the three partial unique indexes refuse at the
 *    database as well;
 *  - an area already covered by a wider one in the same list, or a wider one
 *    added over areas it swallows. "İstanbul geneli" plus "İstanbul/Kadıköy" is
 *    not richer coverage than "İstanbul geneli" alone — it is the same coverage
 *    with a row that can only ever mislead whoever reads the profile next.
 *
 * `alreadyStored` is what the provider's profile holds right now, and it exists
 * so the third refusal only ever refuses something *new*. A profile that came
 * out of the migration holding an overlapping pair keeps it — the migration
 * deletes nothing — and its owner must be able to open that form, change a
 * phone number and save. So an overlap whose both halves are already stored is
 * let through untouched, and the provider removes it from the list when they
 * decide to, with the remove button beside it. Creating a profile passes
 * nothing here, so nothing is grandfathered into a new one.
 *
 * The scope is decided here and nowhere else, from the levels that resolved.
 */
function normalizeServiceAreas(
  serviceAreas: ProviderServiceAreaDto[],
  alreadyStored: readonly ScopedArea[] = [],
  /**
   * MATCH-001: false only for a provider whose every category is REMOTE —
   * no request they can match reads an area, so none is demanded. Any
   * ON_SITE or HYBRID category keeps the rule exactly as it was.
   */
  required = true,
) {
  if (!Array.isArray(serviceAreas)) {
    throw new BadRequestException('En az bir hizmet bölgesi eklemelisiniz.');
  }
  if (serviceAreas.length === 0) {
    if (required) {
      throw new BadRequestException('En az bir hizmet bölgesi eklemelisiniz.');
    }
    return [];
  }

  const normalized = serviceAreas.map((area) => {
    // Canonical, because discovery matches these against a request's own
    // canonical city and district as text. A district left out still means the
    // whole province, exactly as it did before.
    const resolved = resolveArea({
      city: normalizeRequiredString(area.city, 'Service area city'),
      district: normalizeNullableString(area.district),
      neighborhood: normalizeNullableString(area.neighborhood),
    });

    if (!resolved) {
      throw new BadRequestException(
        'Seçilen hizmet bölgesi geçerli bir il/ilçe/mahalle birleşimi değil.',
      );
    }

    return resolved;
  });

  assertNewAreasAreDistinctAndUncovered(normalized, alreadyStored);

  return normalized.map(toServiceAreaRow);
}

/**
 * The pairwise check behind the two "you already have this" refusals.
 *
 * Quadratic on purpose: the list is the areas one business ticked on one form,
 * and a message that names the offending pair is worth far more here than an
 * index would be.
 *
 * The duplicate check is absolute — the same area written twice in one payload
 * is a row the database would refuse anyway, and no stored profile can hold one
 * because the migration stops rather than create a table that does. The overlap
 * check is not: a pair both of whose halves are already stored is a pair this
 * save did not create, and refusing it would lock its owner out of their own
 * profile until they worked out which of their rows the API disliked.
 */
function assertNewAreasAreDistinctAndUncovered(
  areas: readonly ScopedArea[],
  alreadyStored: readonly ScopedArea[],
) {
  const isStored = (area: ScopedArea) =>
    alreadyStored.some((stored) => areaCovers(stored, area) && areaCovers(area, stored));

  for (const [i, first] of areas.entries()) {
    for (const second of areas.slice(i + 1)) {
      if (areaCovers(first, second) && areaCovers(second, first)) {
        throw new BadRequestException(
          `Aynı hizmet bölgesini iki kez ekleyemezsiniz: ${describeArea(first)}.`,
        );
      }

      const overlaps = areaCovers(first, second) || areaCovers(second, first);
      if (!overlaps || (isStored(first) && isStored(second))) {
        continue;
      }

      const [wider, narrower] = areaCovers(first, second) ? [first, second] : [second, first];
      throw new BadRequestException(
        `${describeArea(wider)} zaten ${describeArea(narrower)} bölgesini kapsıyor. İkisini birlikte ekleyemezsiniz.`,
      );
    }
  }
}

function normalizeOptionalStatus(value: string | undefined) {
  const normalized = normalizeNullableString(value);
  if (!normalized) {
    return null;
  }

  if (!Object.values(ProviderStatus).includes(normalized as ProviderStatus)) {
    throw new BadRequestException('Invalid provider status filter');
  }

  return normalized as ProviderStatus;
}

function normalizeOptionalOwnership(value: string | undefined): ProviderOwnershipFilter | null {
  const normalized = normalizeNullableString(value)?.toLowerCase();
  if (!normalized) {
    return null;
  }

  if (normalized !== 'claimed' && normalized !== 'unclaimed') {
    throw new BadRequestException('ownership must be claimed or unclaimed');
  }

  return normalized;
}

/**
 * QUALITY-SCORE-001: the numeric minimum is refused, not translated. A
 * threshold a provider chose against the original scale means something else
 * on the current one, and mapping it to a label behind their back would hide
 * requests they never asked to hide (or show ones they did). The label filter
 * says what it means on every scale.
 */
export const QUALITY_SCORE_FILTER_RETIRED_CODE = 'QUALITY_SCORE_FILTER_RETIRED';

function normalizeDiscoveryFilters(filters: RequestDiscoveryFilters) {
  if (normalizeNullableString(filters.minQualityScore)) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: QUALITY_SCORE_FILTER_RETIRED_CODE,
      message: 'Sayısal kalite filtresi kaldırıldı. Talepleri kalite etiketiyle filtreleyin.',
    });
  }

  return {
    categoryId: normalizeNullableString(filters.categoryId),
    city: normalizeNullableString(filters.city),
    district: normalizeNullableString(filters.district),
    qualityLabel: normalizeOptionalQualityLabel(filters.qualityLabel, 'qualityLabel'),
    minQualityLabel: normalizeOptionalQualityLabel(filters.minQualityLabel, 'minQualityLabel'),
    urgency: normalizeNullableString(filters.urgency),
  };
}

function normalizeOptionalQualityLabel(value: string | undefined, field: string): QualityLabel | null {
  const normalized = normalizeNullableString(value)?.toUpperCase();

  if (!normalized) {
    return null;
  }

  if (normalized !== 'LOW' && normalized !== 'MEDIUM' && normalized !== 'HIGH') {
    throw new BadRequestException(`${field} must be LOW, MEDIUM, or HIGH`);
  }

  return normalized;
}

/**
 * Provider-side visibility gate for unverified requests.
 *
 * While REQUIRE_PHONE_VERIFICATION is false this is a no-op, so requests that
 * predate phone verification — every existing row — keep behaving exactly as
 * before. When it is true, an unverified request is invisible to providers, and
 * the check is applied in the list query, the detail lookup and the offer path
 * alike: hiding it in the UI only would still leave the id guessable.
 */
export type OfferBlockedReason = 'CATEGORY_INACTIVE' | 'CATEGORY_PRICE_UNSET';

/**
 * Derives what the provider UI needs to decide whether an offer can be made and
 * what it would cost. Mirrors the checks createOffer performs inside its
 * transaction, so the screen never invites an action the API would reject.
 *
 * `offerCreditCost` is null exactly when offering is impossible, and
 * `offerBlockedReason` says which rule blocks it.
 */
function resolveOfferPricing(category: { isActive: boolean; offerCreditCost: number | null }): {
  offerCreditCost: number | null;
  canOffer: boolean;
  offerBlockedReason: OfferBlockedReason | null;
} {
  if (!category.isActive) {
    return { offerCreditCost: null, canOffer: false, offerBlockedReason: 'CATEGORY_INACTIVE' };
  }

  if (category.offerCreditCost === null || category.offerCreditCost <= 0) {
    return { offerCreditCost: null, canOffer: false, offerBlockedReason: 'CATEGORY_PRICE_UNSET' };
  }

  return { offerCreditCost: category.offerCreditCost, canOffer: true, offerBlockedReason: null };
}

function toProviderRequestListItem(
  request: Prisma.ServiceRequestGetPayload<{
    include: {
      category: {
        select: { id: true; name: true; slug: true; isActive: true; offerCreditCost: true };
      };
      _count: { select: { answers: true } };
    };
  }>,
) {
  const pricing = resolveOfferPricing(request.category);

  return {
    id: request.id,
    requestNumber: request.requestNumber,
    category: request.category,
    ...pricing,
    city: request.city,
    district: request.district,
    neighborhood: request.neighborhood,
    // MATCH-001: REMOTE requests are shown as "Uzaktan" next to the place.
    deliveryMode: request.deliveryMode,
    budgetMin: request.budgetMin,
    budgetMax: request.budgetMax,
    preferredDate: request.preferredDate,
    preferredDateEnd: request.preferredDateEnd,
    urgency: request.urgency,
    qualityScore: request.qualityScore,
    qualityLabel: requestQualityLabel(request),
    submittedAt: request.submittedAt,
    createdAt: request.createdAt,
    answersCount: request._count.answers,
  };
}

function toProviderRequestDetail(
  request: Prisma.ServiceRequestGetPayload<{
    include: {
      category: {
        select: { id: true; name: true; slug: true; isActive: true; offerCreditCost: true };
      };
      answers: { include: { question: { select: { options: true } } } };
      offers: {
        where: { providerId: string };
        select: {
          id: true;
          status: true;
          cancelledAt: true;
          priceAmount: true;
          creditCost: true;
          creditSpentTransactionId: true;
          creditRefundedTransactionId: true;
          creditRefundedAt: true;
          creditRefundReason: true;
          unviewedRefundPolicy: true;
          unviewedRefundWindowHours: true;
          unviewedRefundEligibleAt: true;
          refundBlockedAt: true;
          viewedAt: true;
          acceptedAt: true;
          submittedAt: true;
        };
        take: 1;
      };
      reports: {
        where: { reporterProviderId: string };
        select: { reason: true; createdAt: true };
        take: 1;
      };
    };
  }>,
  providerCreditBalance: number,
) {
  const pricing = resolveOfferPricing(request.category);

  return {
    id: request.id,
    requestNumber: request.requestNumber,
    category: request.category,
    ...pricing,
    city: request.city,
    district: request.district,
    neighborhood: request.neighborhood,
    // U-01: the address note is not here. Every eligible provider reads this
    // before offering, and the note can say exactly where the customer lives.
    // Only its existence is told; the text opens to the accepted offer's owner
    // in the contact-sharing payload (ContactSharingService).
    hasAddressNote: Boolean(request.addressNote?.trim()),
    deliveryMode: request.deliveryMode,
    budgetMin: request.budgetMin,
    budgetMax: request.budgetMax,
    preferredDate: request.preferredDate,
    preferredDateEnd: request.preferredDateEnd,
    urgency: request.urgency,
    description: request.description,
    qualityScore: request.qualityScore,
    qualityLabel: requestQualityLabel(request),
    qualityScoreBreakdown: request.qualityScoreBreakdown,
    submittedAt: request.submittedAt,
    createdAt: request.createdAt,
    existingOffer: request.offers[0] ? withRefundEligibility(request.offers[0]) : null,
    providerCreditBalance,
    myReport: request.reports[0] ?? null,
    answers: request.answers.map((answer) => ({
      id: answer.id,
      questionKey: answer.questionKey,
      questionLabel: answer.questionLabel,
      questionType: answer.questionType,
      value: answer.value,
      displayValue: answerDisplayValue(answer.value, answer.question.options),
      createdAt: answer.createdAt,
    })),
  };
}

function withRefundEligibility<T extends RefundPolicyOfferShape>(offer: T) {
  // Two internal fields are dropped rather than reworded.
  //
  // rejectionReason: COMPETITOR_ACCEPTED tells the provider that somebody else
  // won, which is exactly what the provider must not learn.
  //
  // creditRefundReason: for a manual refund this is the operations code an
  // administrator filed the case under — "CUSTOMER_UNREACHABLE",
  // "PLATFORM_ERROR" — which is an internal judgement about a case, not
  // something the provider is owed an explanation in. What stays is the fact
  // and its date: refundEligibility reports "Kredi iade edildi", and
  // creditRefundedAt says when.
  const { rejectionReason, creditRefundReason, ...visible } = offer;
  void rejectionReason;
  void creditRefundReason;

  return {
    ...visible,
    refundEligibility: calculateRefundEligibility(offer),
    closureNotice: closureNoticeFor(offer),
  };
}

/**
 * What a provider is told about an offer the platform closed, and nothing
 * about why the request went.
 *
 * `CANCELLED` has two writers: `rejectRequestInTransaction` (the request was
 * taken off the market) and `cancelServiceRequest` (the request was
 * cancelled). Which one it was is read from what they wrote — the refund
 * reason each cascade stamps, the acceptance the offer carries, or the
 * request's own status when the caller loaded it — never inferred. Whether the
 * credit came back is likewise read from the refund reason: a period-package or
 * vitrin-lead offer closes with no ledger row and must not be told one exists,
 * and an accepted offer whose refund an operator withheld is told so.
 */
function closureNoticeFor(offer: {
  status: OfferStatus;
  creditRefundReason?: string | null;
  acceptedAt?: Date | string | null;
  request?: { status?: ServiceRequestStatus } | null;
}): string | null {
  // The credit is not mentioned: the refund line beside this says where it stands.
  if (offer.status === OfferStatus.EXPIRED) return 'Talebin süresi dolduğu için teklifiniz kapandı.';
  if (offer.status !== OfferStatus.CANCELLED) return null;
  if (offer.creditRefundReason === REQUEST_CANCELLED_REFUND_REASON) {
    return 'Talep iptal edildi. Harcanan teklif krediniz iade edildi.';
  }
  if (offer.creditRefundReason === REQUEST_REMOVED_REFUND_REASON) {
    return 'Talep yayından kaldırıldı. Harcanan teklif krediniz iade edildi.';
  }
  // Only a cancel closes an accepted offer; a removal never meets one.
  if (offer.acceptedAt) {
    return offer.creditRefundReason
      ? 'Talep iptal edildi.'
      : 'Talep iptal edildi. Bu teklif için harcanan kredi iade edilmedi.';
  }
  return offer.request?.status === ServiceRequestStatus.CANCELLED ? 'Talep iptal edildi.' : 'Talep yayından kaldırıldı.';
}

type RefundPolicyOfferShape = {
  status: OfferStatus;
  cancelledAt?: Date | string | null;
  submittedAt: Date | string | null;
  viewedAt: Date | string | null;
  creditCost: number;
  creditSpentTransactionId: string | null;
  creditRefundedTransactionId: string | null;
  creditRefundedAt: Date | string | null;
  // Required: a provider screen that renders a refund verdict must state
  // whether the offer is inside the policy at all.
  unviewedRefundPolicy: boolean;
  // Required for the same reason: without it an offer an administrator has
  // already decided would read to its provider as "Görüntülenme bekleniyor",
  // which is a refund promise the worker will not keep.
  refundBlockedAt: Date | string | null;
  // Required for the same reason again: the window and the moment are what the
  // screen quotes back to the provider, and a projection that forgets them
  // would report an in-policy offer as having no refund schedule at all.
  unviewedRefundWindowHours: number | null;
  unviewedRefundEligibleAt: Date | string | null;
  rejectionReason?: OfferRejectionReason | null;
  creditRefundReason?: string | null;
};

async function getProviderCreditBalanceInTransaction(
  tx: Prisma.TransactionClient,
  providerId: string,
) {
  const latestTransaction = await tx.providerCreditTransaction.findFirst({
    where: { providerId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { balanceAfter: true },
  });

  return latestTransaction?.balanceAfter ?? 0;
}

function normalizeOfferPayload(dto: CreateOfferDto) {
  // priceAmount is stored in minor units (e.g. kuruş for TRY). The DTO already
  // enforces @IsInt + @Min(100); this is the defence-in-depth check.
  const priceAmount = dto.priceAmount;
  if (!Number.isInteger(priceAmount) || priceAmount < 100) {
    throw new BadRequestException(
      'priceAmount must be a positive integer in minor units (kuruş) and at least 100 (1,00).',
    );
  }

  const message = normalizeRequiredString(dto.message, 'Message');
  // REL-002 §6.1: both dates required, ISO days, start ≥ today (Istanbul),
  // end ≥ start, within the shared horizon. One helper, one set of codes.
  const { estimatedStartDate, estimatedCompletionDate } = validateOfferSchedule(dto);

  return {
    priceAmount,
    // Carried through untouched: it is compared against the live category price
    // inside the transaction and is never used as the charged amount.
    expectedCreditCost: dto.expectedCreditCost ?? null,
    currency: normalizeNullableString(dto.currency) ?? 'TRY',
    estimatedStartDate,
    estimatedCompletionDate,
    message,
    warrantyNote: normalizeNullableString(dto.warrantyNote),
    internalNote: normalizeNullableString(dto.internalNote),
  };
}

function normalizeNullableString(value: string | null | undefined) {
  if (value === undefined || value === null) {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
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

/**
 * The business's contact number, stored in canonical E.164 like every other
 * number the platform keeps (CONTACT-PHONE-DATA-HYGIENE-001). The canonicaliser
 * is the platform's one `normalizePhoneNumber`, through the wrapper that turns
 * its refusal into a sentence the person at the form can act on. This is
 * contact data, not an identity: no uniqueness is asked of it.
 */
function normalizePhone(value: string) {
  return canonicalAccountPhone(normalizeRequiredString(value, 'Phone'));
}
