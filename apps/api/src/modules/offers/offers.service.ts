import { creditBalanceLimitExceeded, fitsCreditLedger } from '../../common/credit-limits';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AdminPermission,
  CreditTransactionType,
  MatchRoundStatus,
  OfferEntitlementSource,
  OfferRefundBlockReason,
  OfferRejectionReason,
  OfferStatus,
  Prisma,
  PromoConsumptionSource,
  ProviderStatus,
  ServiceRequestStatus,
  UserRole,
} from '@prisma/client';
import { parseAdminDateRange } from '../../common/admin-date-range';
import { parseAdminTextSearch } from '../../common/admin-search';
import { isProviderExcluded } from '../../common/provider-request-matching';
import { runSerializable } from '../../common/serializable-transaction';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { mayEmbed } from '../auth/embedded-permissions';
import {
  debitWallet,
  readUnsweptExpiredPromoCredits,
  restorePromoConsumptionsForRefund,
  WalletDebitRefused,
} from '../credits/promo-credit-ledger';
import { OFFER_RECHARGE_REFERENCE_TYPE } from '../credits/offer-ledger-reference';
import { summarizeOfferRefundSettlement, type SettledShareForSettlement } from '../credits/offer-refund-settlement';
import {
  contactDisclosureRequiredException,
  contactDisclosureSupersededException,
  readContactSharingConfig,
} from '../contact-sharing/contact-sharing.config';
import { CriticalMailOutbox, enqueueCreditRefunded, enqueueMatchNotices, enqueueOfferNotSelected } from '../notifications/critical-mail-outbox.service';
import { ProviderReviewsService } from '../provider-reviews/provider-reviews.service';
import { CustomerOfferActionDto } from './dto/customer-offer-action.dto';
import { RefundOfferCreditDto } from './dto/refund-offer-credit.dto';
import {
  ADMIN_OFFER_ACTIONS,
  CUSTOMER_ACTIONABLE_OFFER_STATUSES,
  CUSTOMER_UNACTIONABLE_OFFER_STATUSES,
  isAdminSettableOfferStatus,
  offerAcceptInsufficientCreditException,
  offerActionNotAllowedException,
  offerClosedException,
  offerExpiredException,
  requestNotAcceptingException,
  offerStatusNotSettableException,
} from './offer-transitions';
import { OFFER_IMPRESSIONS_MAX, stampCustomerViews, viewStampableWhere } from './offer-view';
import {
  customerVisibleOfferWhere,
  isHideableOfferStatus,
  isOfferHiddenFromCustomer,
  providerUnavailableException,
} from './provider-availability';
import {
  ManualRefundReasonCode,
  RefundRecommendedAction,
  calculateRefundEligibility,
  isManualRefundReasonCode,
  manualRefundStoredReason,
  refundRecommendationWhere,
  viewedInPolicyWhere,
} from './refund-policy';
import { OFFER_LIST_DEFAULT_PAGE_SIZE } from './dto/list-offers-query.dto';
import { joinedOfferSearchWhere, resolveOfferSearchWhere } from './offer-search';
import {
  assertOfferRoundCurrentAndOpen,
  getCurrentRound,
  getCurrentRoundOrThrow,
  providerExcludedException,
  transitionRoundToMatched,
} from '../match-rounds/match-round-transitions';

/**
 * How long the offer list's read may hold its transaction. The list was one
 * batch transaction, which Prisma does not time out; resolving the search
 * first makes it an interactive one, whose default (5 s) a search broad enough
 * to fall back to its joins could reach on a large table. It only reads.
 */
const OFFER_LIST_TRANSACTION_TIMEOUT_MS = 30_000;

type OfferListFilters = {
  q?: string;
  status?: string;
  providerId?: string;
  requestId?: string;
  categoryId?: string;
  categorySlug?: string;
  city?: string;
  submittedFrom?: string;
  submittedTo?: string;
  refundAction?: RefundRecommendedAction;
  page?: number;
  pageSize?: number;
};

@Injectable()
export class OffersService {
  private readonly logger = new Logger(OffersService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CriticalMailOutbox) private readonly criticalMail: CriticalMailOutbox,
    @Inject(ProviderReviewsService) private readonly reviews: ProviderReviewsService,
  ) {}

  /**
   * The operator's offer list (OFFERS_READ). Each row is projected by
   * {@link toAdminOffer}; the free-text search reaches only the columns the
   * caller may read, so a phone number it may not see cannot be confirmed by
   * whether a search for it returns a row.
   *
   * Paged by the database (ADMIN-SEARCH-PAGINATION-001): `items` is one page,
   * newest first, and `total` counts every match. `summary` carries the
   * screen's figures over the match before the refund filter. `context` names
   * the pinned provider and request (ADMIN-PINNED-LABEL-001), see
   * {@link readPinnedOfferContext}.
   */
  async listOffers(filters: OfferListFilters, viewer: AuthUser | null = null) {
    const scope = offerEmbedScope(viewer);
    const status = normalizeOptionalOfferStatus(filters.status);
    const providerId = normalizeNullableString(filters.providerId);
    const requestId = normalizeNullableString(filters.requestId);
    const categoryId = normalizeNullableString(filters.categoryId);
    const categorySlug = normalizeNullableString(filters.categorySlug);
    const city = normalizeNullableString(filters.city);
    // A `YYYY-MM-DD` end is an Istanbul day, a timestamp an instant (TIMEZONE-001).
    const submittedRange = parseAdminDateRange(
      filters.submittedFrom,
      filters.submittedTo,
      'submittedFrom',
      'submittedTo',
    );
    const search = await parseAdminTextSearch(this.prisma, filters.q);

    const requestFilter: Prisma.ServiceRequestWhereInput = {};
    if (categoryId) {
      requestFilter.categoryId = categoryId;
    }
    if (categorySlug) {
      requestFilter.category = { slug: categorySlug };
    }
    if (city) {
      requestFilter.city = { contains: city, mode: 'insensitive' };
    }

    const filterWhere: Prisma.OfferWhereInput = {
      ...(status ? { status } : {}),
      ...(providerId ? { providerId } : {}),
      ...(requestId ? { requestId } : {}),
      ...(submittedRange ? { submittedAt: submittedRange } : {}),
      ...(Object.keys(requestFilter).length > 0 ? { request: { is: requestFilter } } : {}),
    };

    // ADMIN-SEARCH-PAGINATION-001: one page of the match, counted and read by
    // the database. The refund filter is part of the query (it was applied by
    // the screen to the whole list), and the screen's figures — every offer
    // the other filters match, how many of them the rule would refund, how
    // many the customer opened, how many are new and unopened — are counted
    // over the same WHERE. One `now` for the filter and every row's verdict,
    // and one snapshot, so the counts, the page and the badges agree.
    const now = new Date();
    const page = filters.page ?? 1;
    const pageSize = filters.pageSize ?? OFFER_LIST_DEFAULT_PAGE_SIZE;
    const [matching, fullRefund, viewed, newUnviewed, rows, context] = await this.prisma.$transaction(
      async (tx) => {
        // OFFERS-SEARCH-OPT-001: the search's provider and request matches are
        // resolved to ids on this transaction, so they come from the same
        // snapshot as every count and the page below. A provider or request
        // filter has already narrowed the list to that one's offers, read by
        // its index; the search is then cheapest as a join over those few
        // rows, and resolving it would read the other tables for nothing.
        const where: Prisma.OfferWhereInput = !search
          ? filterWhere
          : providerId || requestId
            ? { AND: [filterWhere, joinedOfferSearchWhere(search, scope)] }
            : { AND: [filterWhere, await resolveOfferSearchWhere(tx, search, scope)] };
        const listWhere: Prisma.OfferWhereInput = filters.refundAction
          ? { AND: [where, refundRecommendationWhere(filters.refundAction, now)] }
          : where;

        // One statement at a time: a transaction holds one connection.
        return [
          await tx.offer.count({ where }),
          await tx.offer.count({ where: { AND: [where, refundRecommendationWhere('FULL_REFUND', now)] } }),
          await tx.offer.count({ where: { AND: [where, viewedInPolicyWhere] } }),
          await tx.offer.count({ where: { AND: [where, { status: OfferStatus.SUBMITTED, viewedAt: null }] } }),
          await tx.offer.findMany({
            where: listWhere,
            // The id breaks ties, so a page boundary never falls between two
            // offers submitted in the same millisecond.
            orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
            include: offerInclude,
          }),
          await readPinnedOfferContext(tx, providerId, requestId),
        ] as const;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: OFFER_LIST_TRANSACTION_TIMEOUT_MS },
    );

    // Every match is either recommended for a refund or not.
    const total =
      filters.refundAction === 'FULL_REFUND'
        ? fullRefund
        : filters.refundAction === 'NO_REFUND'
          ? matching - fullRefund
          : matching;

    return {
      items: rows.map((offer) => toAdminOffer(withRefundEligibility(offer, now), scope)),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      hasNextPage: page * pageSize < total,
      summary: { matching, fullRefund, viewed, newUnviewed },
      context,
    };
  }

  /** The operator's offer page (OFFERS_READ), projected by {@link toAdminOffer}. */
  async getOffer(id: string, viewer: AuthUser | null = null) {
    const offer = await this.prisma.offer.findUnique({
      where: { id },
      include: offerInclude,
    });

    if (!offer) {
      throw new NotFoundException('Offer not found');
    }

    // CAMPAIGN-ENTITLEMENT-001: which vitrin slot paid for this offer, when one
    // did. The offer's own payment fact, beside `entitlementSource`; read for
    // the detail page only, so the list's projection is unchanged.
    const allowanceUsage = await this.prisma.offerAllowanceUsage.findUnique({
      where: { offerId: id },
      select: {
        ordinal: true,
        listCreditCostSnapshot: true,
        consumedAt: true,
        grant: { select: { quotaTotal: true, showcasePlacementId: true } },
      },
    });

    return {
      ...toAdminOffer(withRefundEligibility(offer), offerEmbedScope(viewer)),
      offerAllowance: allowanceUsage
        ? {
            ordinal: allowanceUsage.ordinal,
            quotaTotal: allowanceUsage.grant.quotaTotal,
            listCreditCostSnapshot: allowanceUsage.listCreditCostSnapshot,
            consumedAt: allowanceUsage.consumedAt,
            placementId: allowanceUsage.grant.showcasePlacementId,
          }
        : null,
    };
  }

  /**
   * The admin offer screen's status control.
   *
   * It no longer writes `Offer.status`. It used to, unconditionally and for all
   * eight states, which made it a second execution path for rules that live in
   * one place: an ACCEPTED written here left the request unmatched, the
   * competing offers open, no ContactRevealEvent on file and nobody told; a
   * REJECTED written here skipped the "your offer was not selected" message
   * entirely. Two doors to one state change, one of them with no guards behind
   * it, is the bypass this method exists to close.
   *
   * What it does instead is name an action and hand it to
   * {@link updateRequestOfferAction} — the same method the customer screen
   * calls, which SUPER_ADMIN is already permitted to call through the
   * service-request route. So the authority here is unchanged and the cascade,
   * the concurrency guards and the message matrix are the production ones.
   *
   * Statuses outside {@link ADMIN_OFFER_ACTIONS} are refused with a 400 rather
   * than silently ignored; see that map for why each one is absent.
   *
   * The response stays the admin projection it has always been, re-read after
   * the transition, so the endpoint's contract does not change.
   */
  async updateOfferStatus(id: string, status: OfferStatus, user: AuthUser | null = null) {
    if (!isAdminSettableOfferStatus(status)) {
      throw offerStatusNotSettableException(status);
    }

    const offer = await this.ensureOfferExists(id);

    await this.updateRequestOfferAction(
      offer.requestId,
      id,
      { action: ADMIN_OFFER_ACTIONS[status] },
      user,
    );

    return this.getOffer(id, user);
  }

  /**
   * An administrator gives one offer's credit back by hand.
   *
   * This is an operations tool and not the product's refund policy. The policy
   * is the unviewed-offer refund rule, it is what providers are promised, and
   * the worker performs it without being asked; nothing customer- or
   * provider-facing mentions this endpoint. It exists for what an automatic
   * rule cannot see — a request that turned out to be invalid, a customer who
   * could never be reached, a platform mistake — and it deliberately does not
   * consult {@link calculateRefundEligibility}: asking the automatic policy for
   * permission would defeat the point of having a manual remedy, and the
   * "override the recommendation" checkbox that used to sit here was
   * ceremony around a decision the operator had already made.
   *
   * What it does insist on is a record. The ledger row, the offer's refund
   * columns and a ManualOfferRefundAudit naming the operator, the moment, the
   * offer, the amount, the operations reason and any note all commit in one
   * transaction, so a hand-made refund with nobody's name on it cannot exist.
   *
   * It cannot double-pay with the worker in either order: both write through
   * {@link refundOfferCreditInTransaction}, whose conditional UPDATE refuses an
   * offer that already carries a refund, and both land on the same partial
   * unique index on the ledger. The audit table's UNIQUE on `offerId` is a
   * third bar, specific to this path.
   */
  async refundOfferCredit(id: string, dto: RefundOfferCreditDto, user: AuthUser) {
    const { notices, ...result } = await this.refundOfferCreditRecord(id, dto, user);

    // After the commit. The notice was booked with the refund, and every figure
    // in it is read back from the ledger row the refund wrote. The operations
    // reason and the operator's note stay in the admin surfaces.
    await this.criticalMail.deliverNow(notices);

    return result;
  }

  private refundOfferCreditRecord(id: string, dto: RefundOfferCreditDto, user: AuthUser) {
    const reasonCode = normalizeManualRefundReasonCode(dto.reasonCode);
    const note = normalizeOptionalNote(dto.note);

    return runSerializable(
      this.prisma,
      async (tx) => {
        const offer = await tx.offer.findUnique({
          where: { id },
          select: {
            id: true,
            requestId: true,
            providerId: true,
            creditCost: true,
            creditSpentTransactionId: true,
            creditRefundedTransactionId: true,
            creditRefundedAt: true,
          },
        });

        if (!offer) {
          throw new NotFoundException('Offer not found');
        }

        // REL-002 Faz 3: a failed match's winner is not refunded by offer,
        // whatever else is true of it (checked first so the operator is told
        // why, not that "the credit was already refunded").
        if (await isFailedMatchWinner(tx, offer.id)) {
          throw failedMatchNotRefundableException();
        }

        // The two things a manual refund still cannot do: invent a credit that
        // was never spent, and pay one that has already come back.
        if (!offer.creditSpentTransactionId || offer.creditCost <= 0) {
          throw new BadRequestException('Offer has no credit spend to refund');
        }

        if (offer.creditRefundedTransactionId || offer.creditRefundedAt) {
          throw new ConflictException('Offer credit already refunded');
        }

        const { refundTransaction, balanceAfter, settlement } = await refundOfferCreditInTransaction(
          tx,
          offer,
          manualRefundStoredReason(reasonCode),
          { enforceUnviewedPolicy: false, createdById: user.id },
        );

        await createManualRefundAudit(tx, {
          offerId: offer.id,
          providerId: offer.providerId,
          creditAmount: offer.creditCost,
          reasonCode,
          note,
          performedById: user.id,
          creditTransactionId: refundTransaction.id,
        });

        const updatedOffer = await tx.offer.findUnique({
          where: { id: offer.id },
          include: offerInclude,
        });

        if (!updatedOffer) {
          throw new NotFoundException('Offer not found');
        }

        // The offer as the offer page shows it to this caller, and the
        // provider's balance after the refund only to a caller who may read
        // the ledger: OFFER_REFUND_MANUAL writes one movement, it does not
        // open the wallet.
        const scope = offerEmbedScope(user);
        return {
          offer: toAdminOffer(withRefundEligibility(updatedOffer), scope),
          ...(scope.ledger ? { balance: balanceAfter } : {}),
          refundTransaction,
          /** The net of everything this refund wrote — the same figure the e-mail and the web report. */
          settlement,
          notices: await enqueueCreditRefunded(tx, refundTransaction.id, offer.requestId),
        };
      },
      { label: 'offers.refundOfferCredit' },
    );
  }

  /**
   * Runs a notification and swallows whatever it throws. Every caller is past
   * its commit point, so an escaping error could only turn a completed action
   * into a failed response.
   */
  private async notify(run: () => Promise<unknown>, subject: string) {
    try {
      await run();
    } catch (error) {
      this.logger.error(
        `Failed to send a notification for ${subject}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  async listRequestOffers(requestId: string, user: AuthUser | null = null) {
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id: requestId },
      select: { id: true, customerId: true, currentRoundId: true },
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    ensureCustomerCanAccessRequest(request.customerId, user);

    // The current round's offers (REL-002 §3.4). With one round per request
    // this is every offer; an earlier round's offers are history and get
    // their own read-only section when a second round exists (Faz 3).
    // PROVIDER-STATUS-001: a live offer of a provider that is not approved is
    // not on the list (or the comparison built from it).
    const offers = await this.prisma.offer.findMany({
      where: { requestId, matchRoundId: request.currentRoundId, AND: [customerVisibleOfferWhere()] },
      orderBy: { submittedAt: 'desc' },
      include: {
        provider: {
          select: {
            id: true,
            businessName: true,
            city: true,
            district: true,
          },
        },
      },
    });

    // One read for every provider on the request. Null below the public
    // threshold and null for everybody while the switch is off — the service
    // decides both, so this card and the vitrin card can never disagree.
    const summaries = await this.reviews.publicSummariesForProviders([
      ...new Set(offers.map((offer) => offer.providerId)),
    ]);

    return offers.map((offer) => ({
      id: offer.id,
      offerNumber: offer.offerNumber,
      provider: { ...offer.provider, reviewSummary: summaries.get(offer.providerId) ?? null },
      status: offer.status,
      priceAmount: offer.priceAmount,
      currency: offer.currency,
      estimatedStartDate: offer.estimatedStartDate,
      estimatedCompletionDate: offer.estimatedCompletionDate,
      message: offer.message,
      warrantyNote: offer.warrantyNote,
      creditCost: offer.creditCost,
      creditRefundedAt: offer.creditRefundedAt,
      submittedAt: offer.submittedAt,
      // Whether the customer opened it. The list needs this for one sentence:
      // an offer they read and the provider then withdrew is told to them as
      // a cancellation, not filed away as history they never saw.
      viewedAt: offer.viewedAt,
    }));
  }

  async getRequestOffer(requestId: string, offerId: string, user: AuthUser | null = null) {
    const offer = await this.getRequestOfferOrThrow(requestId, offerId, user);
    return this.withProviderReviewSummary(toCustomerOfferDetail(offer));
  }

  /**
   * The provider's public rating on the customer's offer detail — the same
   * value the preview list carries, read the same way, so the two customer
   * surfaces agree. Called after every write has committed: the summary is a
   * read of somebody else's rows and has no place inside an offer's
   * transaction.
   */
  private async withProviderReviewSummary<T extends { provider: { id: string } }>(detail: T) {
    const summaries = await this.reviews.publicSummariesForProviders([detail.provider.id]);
    return {
      ...detail,
      provider: { ...detail.provider, reviewSummary: summaries.get(detail.provider.id) ?? null },
    };
  }

  /**
   * The single point at which an offer becomes "viewed".
   *
   * This endpoint — POST /service-requests/:requestId/offers/:offerId/view — is
   * one of the three writers of `Offer.viewedAt` a customer can reach, beside
   * the list/compare impression report ({@link recordRequestOfferImpressions})
   * and the customer's own action on the offer. All three share one stamp rule
   * (`viewStampableWhere`, OFFER-VIEW-001), because `viewedAt` is now the whole
   * refund policy: an offer with a timestamp here keeps its credit forever, one
   * without it is paid back once its own refund window has elapsed. So
   * everything about this method is about not writing that timestamp by
   * accident.
   *
   * Who counts is decided by {@link isCustomerViewer}, not by the access guard.
   * `getRequestOfferOrThrow` also admits a SUPER_ADMIN, deliberately, so support
   * can read a customer's screen — but an admin reading it is not the customer
   * looking at the offer, and a support ticket must not cost a provider a
   * refund. Nothing else stamps it either: listing offers, the provider's own
   * panel and every admin projection are reads.
   *
   * The stamp itself is a conditional UPDATE on `viewedAt IS NULL`, so of any
   * number of simultaneous opens exactly one row-write wins and the recorded
   * first view is the first one — a re-open, a refresh or a double-submitted
   * request changes nothing.
   */
  async markRequestOfferViewed(requestId: string, offerId: string, user: AuthUser | null = null) {
    const existingOffer = await this.getRequestOfferOrThrow(requestId, offerId, user);

    if (isCustomerViewer(existingOffer.request.customerId, user)) {
      // Conditional writes rather than one read-then-write: the row was read
      // outside any transaction and is already stale. The `where` carries the
      // whole stamp rule (OFFER-VIEW-001), so a concurrent open cannot move a
      // timestamp that is already set, a rival the customer's acceptance
      // closed stays unviewed (A-1), and a look after the refund moment does
      // not take back a matured refund (A-2).
      await stampCustomerViews(this.prisma, { id: offerId, requestId }, new Date());
    }

    const offer = await this.prisma.offer.findUniqueOrThrow({
      where: { id: offerId },
      include: customerOfferInclude,
    });

    return this.withProviderReviewSummary(toCustomerOfferDetail(offer));
  }

  /**
   * OFFER-VIEW-001: the offers whose price and content the customer's list or
   * comparison screen actually showed — at least half visible, for a second,
   * in the foreground tab, as the web client measures it.
   *
   * Opening the list is not a view of every offer on it; only the cards the
   * client reports are stamped, and only under the same server-side rule as a
   * detail open (`viewStampableWhere`): no stamp yet, still a live choice, the
   * refund moment not yet reached. Ids outside this request's current round,
   * or not stampable, are skipped silently — the answer is a count, never a
   * per-id verdict that could be probed.
   *
   * Only the request's own signed-in customer writes. A SUPER_ADMIN may read
   * the screen and is answered `recorded: 0`; a request with no linked account
   * has no owner to report for and records nothing either.
   */
  async recordRequestOfferImpressions(requestId: string, offerIds: string[], user: AuthUser | null = null) {
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id: requestId },
      select: { id: true, customerId: true, currentRoundId: true },
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    ensureCustomerCanAccessRequest(request.customerId, user);

    const ids = [...new Set(offerIds)].slice(0, OFFER_IMPRESSIONS_MAX);
    if (!request.customerId || !isCustomerViewer(request.customerId, user) || ids.length === 0) {
      return { recorded: 0 };
    }

    const recorded = await stampCustomerViews(
      this.prisma,
      { id: { in: ids }, requestId, matchRoundId: request.currentRoundId },
      new Date(),
    );

    return { recorded };
  }

  async updateRequestOfferAction(
    requestId: string,
    offerId: string,
    dto: CustomerOfferActionDto,
    user: AuthUser | null = null,
  ) {
    const existingOffer = await this.getRequestOfferOrThrow(requestId, offerId, user);

    // An offer a request cascade closed (removal or cancel) lost a race with
    // that cascade, or is read from a stale screen: a state conflict, 409 —
    // the same answer the loser of an acceptance/cancel race gets from the
    // conditional writes below. So is one that expired with its request.
    // A withdrawn offer keeps its 400.
    if (existingOffer.status === OfferStatus.CANCELLED) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'OFFER_CLOSED',
        message: 'Bu teklif, talep kapatıldığı için kapatıldı; işlem yapılamaz.',
      });
    }
    if (existingOffer.status === OfferStatus.EXPIRED) {
      throw offerExpiredException();
    }
    if (isCustomerUnactionable(existingOffer.status)) {
      throw new BadRequestException('Bu teklif geri çekildi; işlem yapılamaz.');
    }

    const status = customerActionToStatus(dto.action);

    // Rejecting an offer that is already rejected is the one repeat that
    // answers 200: the decision the caller asked for is the one on file. It
    // writes nothing and sends nothing — `rejectedAt`, the admin refund block
    // and the "not selected" message all belong to the first rejection.
    if (existingOffer.status === OfferStatus.REJECTED && status === OfferStatus.REJECTED) {
      return this.withProviderReviewSummary(toCustomerOfferDetail(existingOffer));
    }

    // A fast answer for the common stale screen, and nothing more: the read
    // above was taken outside any transaction. What actually refuses a
    // decided offer is the status list every write below carries in its own
    // `where` clause.
    if (!isCustomerActionable(existingOffer.status)) {
      throw offerActionNotAllowedException(existingOffer.status);
    }

    // Acting on an offer implies having read it — but only when it is the
    // customer acting. A SUPER_ADMIN reaches this same method through the admin
    // status control, and an admin's decision is not the customer's view, so it
    // must not close a provider's refund window. Same predicate the view
    // endpoint uses, for the same reason.
    const customerViewer = isCustomerViewer(existingOffer.request.customerId, user);

    /*
     * An administrator deciding on the customer's behalf settles the credit,
     * and is recorded as its own fact.
     *
     * The provider's credit bought an outcome on this request, and an accept or
     * a reject *is* that outcome — delivered through the admin panel rather
     * than by the customer clicking, but delivered. Refunding it once the
     * window elapsed would pay for something the platform did.
     *
     * It is not written as a `viewedAt`, which would be the cheap way to get
     * the same refusal: the customer did not open the offer, and a database
     * that says they did misleads the provider's panel, the admin timeline and
     * every reader afterwards. A separate column costs one migration and keeps
     * both facts true.
     *
     * Only ACCEPT and REJECT qualify. SHORTLIST decides nothing — the offer is
     * still live and the customer may yet open it — and an admin merely reading
     * the screen is not a decision at all.
     */
    const adminDecision =
      user?.role === UserRole.SUPER_ADMIN &&
      (status === OfferStatus.ACCEPTED || status === OfferStatus.REJECTED);

    if (status === OfferStatus.ACCEPTED) {
      const accepted = await this.acceptRequestOffer(requestId, offerId, customerViewer, adminDecision, {
        accepted: dto.contactDisclosureAccepted === true,
        version: dto.contactDisclosureVersion?.trim().toLowerCase() || null,
      });

      // Both halves of the match, then the offers the cascade closed: booked by
      // the accept transaction, sent now that it has committed.
      await this.criticalMail.deliverNow(accepted.notices);

      return this.withProviderReviewSummary(accepted.detail);
    }

    const now = new Date();

    // Conditional, because the status read above is already stale by the time
    // this runs: the provider may have withdrawn the offer, or an acceptance
    // may have matched the request to it, in between. The clause repeats the
    // guard rather than trusting the read, so a withdrawal or an acceptance
    // and a shortlist/reject cannot both land — Postgres re-evaluates it
    // against the committed row once any competing writer lets go of it.
    //
    // REL-002 Faz 2: and only while the offer's round is the request's
    // current, OPEN round — read in the same Serializable transaction as the
    // write, so a round that closes (an acceptance, an expiry, a cancel)
    // cannot slip between the check and the update. An offer of a closed or
    // earlier round is history: 409 OFFER_ROUND_CLOSED.
    let notices: string[] = [];
    const updated = await runSerializable(
      this.prisma,
      async (tx) => {
        notices = [];
        const offerRound = await tx.offer.findUniqueOrThrow({
          where: { id: offerId },
          select: { status: true, matchRoundId: true, providerId: true },
        });
        // An offer that is already decided keeps its own, more specific
        // answer — classified below from the row as it is now.
        if (!isCustomerActionable(offerRound.status)) {
          return { count: 0 };
        }
        // PROVIDER-STATUS-001: read again in this Serializable transaction, so
        // a suspension committed after the read above refuses this write
        // rather than racing it.
        if (await this.isHiddenFromCustomer(tx, offerRound)) {
          throw providerUnavailableException();
        }
        const current = await getCurrentRound(tx, requestId);
        if (current) {
          assertOfferRoundCurrentAndOpen(offerRound.matchRoundId, current);
        }

        // The stamp first, while the offer still holds the status the stamp
        // rule asks for, and under that rule's own `where` (OFFER-VIEW-001):
        // a first look only, and never once the offer's refund moment has
        // passed (A-2). Same transaction as the status write below.
        if (customerViewer) {
          await tx.offer.updateMany({
            where: { id: offerId, ...viewStampableWhere(now) },
            data: { viewedAt: now },
          });
        }

        const written = await tx.offer.updateMany({
          where: {
            id: offerId,
            status: { in: [...CUSTOMER_ACTIONABLE_OFFER_STATUSES] },
          },
          data: {
            status,
            // In the same conditional UPDATE as the status it belongs to, so
            // the decision and the fact that it settled the credit either both
            // land or neither does.
            ...(adminDecision ? adminDecisionRefundBlock(now) : {}),
            // A hand-rejected offer deliberately gets no rejectionReason: the
            // enum records why the platform closed an offer, and nothing closed
            // this one. It no longer affects refunds either way — under the
            // current rule only `viewedAt` and `refundBlockedAt` do.
            ...(status === OfferStatus.REJECTED ? { rejectedAt: now } : {}),
          },
        });
        // A hand-rejected offer earns the same message the cascade sends. A
        // shortlisted one does not: nothing has been decided yet.
        if (written.count === 1 && status === OfferStatus.REJECTED) {
          notices = await enqueueOfferNotSelected(tx, [offerId]);
        }
        return written;
      },
      { label: 'offers.updateRequestOfferAction' },
    );

    if (updated.count !== 1) {
      // Classify the refusal from the row as it is now. Nothing was written,
      // so there is nothing to undo whichever branch applies.
      const current = await this.prisma.offer.findUnique({
        where: { id: offerId },
        select: { status: true },
      });

      if (current?.status === OfferStatus.REJECTED && status === OfferStatus.REJECTED) {
        // A concurrent rejection of the same offer got there first: the same
        // idempotent answer as a sequential repeat, and no second message.
        const offer = await this.prisma.offer.findUniqueOrThrow({
          where: { id: offerId },
          include: customerOfferInclude,
        });
        return this.withProviderReviewSummary(toCustomerOfferDetail(offer));
      }

      if (current?.status === OfferStatus.ACCEPTED || current?.status === OfferStatus.REJECTED) {
        throw offerActionNotAllowedException(current.status);
      }

      throw current?.status === OfferStatus.EXPIRED ? offerExpiredException() : offerClosedException();
    }

    const offer = await this.prisma.offer.findUniqueOrThrow({
      where: { id: offerId },
      include: customerOfferInclude,
    });

    await this.criticalMail.deliverNow(notices);

    return this.withProviderReviewSummary(toCustomerOfferDetail(offer));
  }

  /**
   * Accepting an offer matches the request to it and closes every competing
   * offer, in one Serializable transaction.
   *
   * REL-002 Faz 2: the round is the unit being matched. Inside the
   * transaction the offer must belong to the request's **current** round and
   * that round must be OPEN — an offer of an earlier or already-decided round
   * is refused with 409 OFFER_ROUND_CLOSED before anything is written. Then
   * the round (OPEN → MATCHED, naming the winner and its provider) and the
   * request projection (APPROVED → MATCHED) move together, each by a write
   * conditional on its expected state; only the current round's competitors
   * are closed, and the reveal is the current round's.
   *
   * The request transition is the concurrency guard: only an APPROVED request
   * with no match yet, still on this round, can become MATCHED, so of two
   * simultaneous accepts exactly one updates a row and the other gets a 409.
   * runSerializable retries the write conflict Postgres raises for the loser,
   * so the replay reaches that business rule instead of leaking a 500. The
   * partial unique index Offer_one_accepted_per_round is the database-level
   * backstop.
   *
   * When contact sharing is on, the same transaction also carries the reveal:
   * the customer's confirmation of the current disclosure version is required
   * and recorded, and the audit row is written before the transaction commits.
   * All of it therefore succeeds together or not at all — there is no matched
   * request whose contact details are open without a record of why, and no
   * recorded consent for a match that did not happen.
   *
   * An offer whose credit was refunded is charged again in the same
   * transaction ({@link chargeRefundedOfferOnAcceptInTransaction}); a provider
   * who cannot pay turns the whole acceptance into a 409 with nothing written.
   */
  private acceptRequestOffer(
    requestId: string,
    offerId: string,
    customerViewer: boolean,
    adminDecision: boolean,
    disclosure: { accepted: boolean; version: string | null },
  ) {
    const now = new Date();
    const contactSharing = readContactSharingConfig();

    return runSerializable(
      this.prisma,
      async (tx) => {
        if (contactSharing.enabled) {
          // A client that confirms wording this deployment has since replaced is
          // sent back to read the current text, rather than having its answer
          // filed against a version it never saw. Checked before the stored
          // acceptance so a stale screen gets the accurate message.
          if (disclosure.accepted && disclosure.version && disclosure.version !== contactSharing.disclosureVersion) {
            throw contactDisclosureSupersededException();
          }

          // Read inside the transaction, before anything is written. Either the
          // customer confirmed on the accept screen just now, or the request
          // already carries an acceptance of this exact version from when it was
          // submitted. Without one of the two the request is not matched at all,
          // because matching is what opens the details.
          const stored = await tx.serviceRequest.findUnique({
            where: { id: requestId },
            select: { contactDisclosureVersion: true, contactDisclosureAcceptedAt: true },
          });

          const alreadyOnFile =
            Boolean(stored?.contactDisclosureAcceptedAt) &&
            stored?.contactDisclosureVersion === contactSharing.disclosureVersion;

          if (!disclosure.accepted && !alreadyOnFile) {
            throw contactDisclosureRequiredException();
          }

          if (disclosure.accepted && !alreadyOnFile) {
            // Recorded from configuration, never from the client, and inside the
            // accept transaction — so a consent on file always belongs to a
            // match that really happened.
            await tx.serviceRequest.update({
              where: { id: requestId },
              data: {
                contactDisclosureVersion: contactSharing.disclosureVersion,
                contactDisclosureAcceptedAt: now,
              },
            });
          }
        }

        // The round the offer belongs to must be the request's current, OPEN
        // round. Read in this transaction, before anything is written.
        const current = await getCurrentRoundOrThrow(tx, requestId);
        const target = await tx.offer.findUnique({
          where: { id: offerId },
          select: { requestId: true, providerId: true, matchRoundId: true },
        });
        if (!target || target.requestId !== requestId) {
          throw new NotFoundException('Offer not found');
        }
        // REL-002 Faz 3, defense in depth: an excluded provider cannot offer
        // in a later round (offer transaction + trigger), so this never
        // matches in practice — but an acceptance of theirs must not either.
        if (await isProviderExcluded(tx, requestId, target.providerId)) {
          throw providerExcludedException();
        }
        // PROVIDER-STATUS-001: a provider that is not approved takes no new
        // work, so its offer is not accepted — by the customer or an operator.
        // Read in this Serializable transaction, before anything is written: a
        // suspension and an acceptance racing each other cannot both commit.
        const targetProvider = await tx.providerProfile.findUniqueOrThrow({
          where: { id: target.providerId },
          select: { status: true },
        });
        if (targetProvider.status !== ProviderStatus.APPROVED) {
          throw providerUnavailableException();
        }
        if (current.status === ServiceRequestStatus.APPROVED && current.matchedOfferId === null) {
          // Only an open request can reach the round check; a matched or
          // closed request keeps its long-standing answer below.
          assertOfferRoundCurrentAndOpen(target.matchRoundId, current);
        }
        const roundId = current.currentRoundId;

        const matched = await tx.serviceRequest.updateMany({
          where: {
            id: requestId,
            status: ServiceRequestStatus.APPROVED,
            matchedOfferId: null,
            currentRoundId: roundId,
          },
          data: {
            status: ServiceRequestStatus.MATCHED,
            matchedOfferId: offerId,
            matchedAt: now,
          },
        });

        if (matched.count !== 1) {
          throw requestNotAcceptingException(current.status, current.matchedOfferId !== null);
        }

        // The round matches in the same transaction, with the same offer and
        // the same matchedAt; conditional on OPEN with no winner. A refusal
        // further down rolls it back with the request transition.
        await transitionRoundToMatched(tx, {
          roundId,
          offerId,
          providerId: target.providerId,
          matchedAt: now,
        });

        // Conditional for the same reason the request transition above is: a
        // provider may be withdrawing this very offer in a parallel Serializable
        // transaction, or the customer or an admin may be rejecting it. Only
        // one of the clauses can match, so the request can never end up
        // matched to an offer that was pulled or rejected — the loser's
        // transaction, request transition included, rolls back whole.
        const acceptedUpdate = await tx.offer.updateMany({
          where: {
            id: offerId,
            status: { in: [...CUSTOMER_ACTIONABLE_OFFER_STATUSES] },
          },
          data: {
            status: OfferStatus.ACCEPTED,
            acceptedAt: now,
            // Inside the accept transaction, so an admin's acceptance and the
            // credit it settles commit together with the match itself.
            ...(adminDecision ? adminDecisionRefundBlock(now) : {}),
          },
        });

        if (acceptedUpdate.count !== 1) {
          // Thrown from inside the transaction, so the request transition
          // above is rolled back with it: no MATCHED request is left pointing
          // at an offer that was not accepted.
          const current = await tx.offer.findUnique({
            where: { id: offerId },
            select: { status: true },
          });
          if (current?.status === OfferStatus.ACCEPTED || current?.status === OfferStatus.REJECTED) {
            throw offerActionNotAllowedException(current.status);
          }
          throw current?.status === OfferStatus.EXPIRED ? offerExpiredException() : offerClosedException();
        }

        // The customer's acceptance implies having read the offer. Its own
        // conditional write, so a view already on file keeps its first
        // timestamp; deliberately without the refund-moment clause of
        // `viewStampableWhere` — see there for why an acceptance always stamps.
        if (customerViewer) {
          await tx.offer.updateMany({
            where: { id: offerId, viewedAt: null },
            data: { viewedAt: now },
          });
        }

        // BUG-OFFER-REFUND-ACCEPT-001: an offer whose credit came back is
        // charged again before the match can commit. After the conditional
        // UPDATE above on purpose — that UPDATE is what makes this the one
        // transaction that accepts the offer — and a refusal here rolls the
        // whole acceptance back, consent and request transition included.
        await chargeRefundedOfferOnAcceptInTransaction(tx, offerId, now);

        // Only offers still in play are closed. WITHDRAWN, CANCELLED, EXPIRED
        // and any already REJECTED offer are terminal and left untouched.
        //
        // Read before the update, inside the same Serializable transaction, so
        // the list is exactly the set this cascade closed — the providers who
        // are then told they were not selected, and nobody else. A provider who
        // withdrew is not in it, which is the one mistake that message must not
        // make.
        // The current round's competitors only — never an earlier round's
        // offers, which that round's own outcome already settled.
        const closing = await tx.offer.findMany({
          where: {
            requestId,
            matchRoundId: roundId,
            id: { not: offerId },
            status: {
              in: [OfferStatus.SUBMITTED, OfferStatus.VIEWED, OfferStatus.SHORTLISTED],
            },
          },
          select: { id: true },
        });

        await tx.offer.updateMany({
          where: {
            requestId,
            matchRoundId: roundId,
            id: { in: closing.map((entry) => entry.id) },
            status: {
              in: [OfferStatus.SUBMITTED, OfferStatus.VIEWED, OfferStatus.SHORTLISTED],
            },
          },
          data: {
            status: OfferStatus.REJECTED,
            rejectedAt: now,
            rejectionReason: OfferRejectionReason.COMPETITOR_ACCEPTED,
          },
        });

        const accepted = await tx.offer.findUniqueOrThrow({
          where: { id: offerId },
          include: customerOfferInclude,
        });

        if (contactSharing.enabled) {
          // The reveal belongs to the round this acceptance just matched — the
          // accepted offer's own round (checked above).
          await createContactRevealEvent(tx, {
            roundId,
            requestId,
            offerId,
            providerId: accepted.providerId,
            customerUserId: accepted.request.customerId,
            revealedAt: now,
            disclosureVersion: contactSharing.disclosureVersion,
          });
        }

        return {
          detail: toCustomerOfferDetail(accepted),
          notices: [
            ...(await enqueueMatchNotices(tx, offerId)),
            ...(await enqueueOfferNotSelected(
              tx,
              closing.map((entry) => entry.id),
            )),
          ],
        };
      },
      { label: 'offers.acceptRequestOffer' },
    );
  }

  private async ensureOfferExists(id: string) {
    const offer = await this.prisma.offer.findUnique({
      where: { id },
      // `requestId` comes back so an admin action can be routed onto the
      // canonical request-scoped path without the caller having to know it.
      select: { id: true, requestId: true, viewedAt: true },
    });

    if (!offer) {
      throw new NotFoundException('Offer not found');
    }

    return offer;
  }

  private async getRequestOfferOrThrow(requestId: string, offerId: string, user: AuthUser | null = null) {
    const offer = await this.prisma.offer.findFirst({
      where: { id: offerId, requestId },
      include: customerOfferInclude,
    });

    if (!offer) {
      throw new NotFoundException('Offer not found');
    }

    ensureCustomerCanAccessRequest(offer.request.customerId, user);

    // PROVIDER-STATUS-001: after the access check, so the refusal tells a
    // stranger nothing. The detail, the view and every action come through
    // here; the actions read the provider again inside their transactions.
    if (await this.isHiddenFromCustomer(this.prisma, offer)) {
      throw providerUnavailableException();
    }

    return offer;
  }

  /** Whether this offer is hidden from the customer because its provider is not approved. */
  private async isHiddenFromCustomer(
    client: Pick<Prisma.TransactionClient, 'providerProfile'>,
    offer: { status: OfferStatus; providerId: string },
  ) {
    if (!isHideableOfferStatus(offer.status)) {
      return false;
    }
    const provider = await client.providerProfile.findUnique({
      where: { id: offer.providerId },
      select: { status: true },
    });
    return provider ? isOfferHiddenFromCustomer(offer.status, provider.status) : false;
  }
}

/**
 * Writes the one audit row that says a match opened both sides' details.
 *
 * Inside the caller's transaction, so a failure here rolls the whole accept
 * back: a matched request without its event would be exactly the state this
 * feature must never produce. The unique index on roundId is what makes that
 * true even against a concurrent writer — the loser's insert fails and takes its
 * own accept down with it, rather than adding a second reveal. Since REL-002
 * M2 the uniques are `roundId` and `offerId`: one reveal per match round, so a
 * later round's match gets its own row and an earlier one's stays as history.
 */
async function createContactRevealEvent(
  tx: Prisma.TransactionClient,
  event: {
    roundId: string;
    requestId: string;
    offerId: string;
    providerId: string;
    customerUserId: string | null;
    revealedAt: Date;
    disclosureVersion: string;
  },
) {
  try {
    await tx.contactRevealEvent.create({ data: event });
  } catch (error) {
    // A unique violation means somebody already revealed this round or this
    // offer. Reported as the business rule it is, so the caller sees a 409
    // instead of a leaked Prisma error.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'CONTACT_REVEAL_ALREADY_EXISTS',
        message: 'Bu talep için iletişim paylaşımı zaten kayıtlı.',
      });
    }

    throw error;
  }
}

function ensureCustomerCanAccessRequest(customerId: string | null, user: AuthUser | null) {
  if (!customerId) {
    return;
  }

  if (!user) {
    throw new ForbiddenException('Customer-owned request requires authentication');
  }

  if (user.role === UserRole.SUPER_ADMIN) {
    return;
  }

  if (user.role !== UserRole.CUSTOMER || user.id !== customerId) {
    throw new ForbiddenException('Customer request access denied');
  }
}

/**
 * Whether this caller opening this offer counts as *the customer* seeing it.
 *
 * Narrower than {@link ensureCustomerCanAccessRequest} on purpose. That guard
 * answers "may this request be read at all" and admits a SUPER_ADMIN so support
 * can look; this one answers "did the customer look", which is the fact the
 * refund policy turns on. A provider, an admin and any other role are reads, not
 * views.
 *
 * A request with no linked account is opened through its own link and has no
 * signed-in owner to compare against, so the link-holder is the customer — but
 * only while they are anonymous or signed in as a customer. An admin following
 * the same link is still an admin.
 */
function isCustomerViewer(customerId: string | null, user: AuthUser | null): boolean {
  if (customerId) {
    return user?.role === UserRole.CUSTOMER && user.id === customerId;
  }

  return user === null || user.role === UserRole.CUSTOMER;
}

function withRefundEligibility<T extends RefundPolicyOfferShape>(offer: T, now = new Date()) {
  return {
    ...offer,
    refundEligibility: calculateRefundEligibility(offer, now),
  };
}

type RefundPolicyOfferShape = {
  submittedAt: Date | string | null;
  viewedAt: Date | string | null;
  creditCost: number;
  creditSpentTransactionId: string | null;
  creditRefundedTransactionId: string | null;
  creditRefundedAt: Date | string | null;
  // Required, not optional: every projection that renders a refund verdict has
  // to state whether the offer is inside the policy, and a caller that forgot
  // the column should fail to compile rather than quietly report an offer as
  // out of scope.
  unviewedRefundPolicy: boolean;
  // Required for the same reason: a projection that renders a refund verdict
  // has to state which window the offer was sold under, and a caller that
  // forgot the columns should fail to compile rather than quietly report the
  // offer as having no schedule.
  unviewedRefundWindowHours: number | null;
  unviewedRefundEligibleAt: Date | string | null;
  refundBlockedAt: Date | string | null;
  entitlementSource?: OfferEntitlementSource | null;
};

/**
 * Gives one offer's credit back, inside the caller's transaction.
 *
 * Three things happen together or not at all: the OFFER_REFUND ledger row, the
 * offer's refund columns, and — because the caller holds the transaction — the
 * decision that led here. There is no window in which a provider's balance has
 * moved but the offer does not say so, or the reverse.
 *
 * Paying twice is prevented three times over, which for money is the right
 * number:
 *
 *  1. The conditional UPDATE below matches only an offer that is still unviewed
 *     and still unrefunded, so a customer who opens the offer between the
 *     worker's read and its write takes the refund away rather than racing it.
 *  2. The caller runs Serializable, so two workers cannot both observe an
 *     unrefunded offer.
 *  3. `ProviderCreditTransaction_one_refund_per_offer` — a partial UNIQUE index
 *     on ("referenceId") WHERE type = 'OFFER_REFUND' — makes a second refund row
 *     for one offer impossible in the database itself. This is the guarantee
 *     that does not depend on any code above it being right, and it is reported
 *     as the 409 it is rather than leaking a Prisma error.
 *
 * `storedReason` is written verbatim into the ledger and onto the offer. The
 * automatic path passes {@link UNVIEWED_OFFER_REFUND_REASON} and nothing else,
 * so the admin ledger shows exactly `UNVIEWED_OFFER_48H`; the manual path
 * passes `MANUAL_ADMIN_REFUND:<CODE>`, so a report can always separate the
 * policy's cost from operations' — see {@link manualRefundStoredReason}.
 *
 * `enforceUnviewedPolicy` is what the two callers disagree about, and only
 * that. The worker must re-check the policy against the committed row; the
 * administrator's operations tool must not, because a manual remedy that asks
 * the automatic rule for permission is not a remedy. Both keep the clauses that
 * protect the money — there is a spend, and it has not already come back.
 */
export const FAILED_MATCH_NOT_REFUNDABLE_CODE = 'FAILED_MATCH_NOT_REFUNDABLE';

/**
 * 409 for any refund of an offer whose match failed on a customer service
 * issue (REL-002 Faz 3 §10). The acceptance was real and stays paid; an
 * exceptional compensation is a separate, audited ManualCreditOperation
 * (ADMIN_GRANT) so reports can tell it from the refund policy.
 */
export function failedMatchNotRefundableException() {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: FAILED_MATCH_NOT_REFUNDABLE_CODE,
    message:
      'Bu eşleşme hizmet aksaklığı bildirimiyle kapandı; teklif bazlı iade yapılamaz. Gerekiyorsa manuel kredi telafisi (kredi yükleme) kullanın.',
  });
}

/** Whether the offer won a round that FAILED. One probe of the round's matchedOfferId unique. */
export async function isFailedMatchWinner(
  client: Pick<Prisma.TransactionClient, 'serviceRequestMatchRound'>,
  offerId: string,
): Promise<boolean> {
  const failed = await client.serviceRequestMatchRound.count({
    where: { matchedOfferId: offerId, status: MatchRoundStatus.FAILED },
  });
  return failed > 0;
}

async function assertNotFailedMatchWinner(tx: Prisma.TransactionClient, offerId: string): Promise<void> {
  if (await isFailedMatchWinner(tx, offerId)) {
    throw failedMatchNotRefundableException();
  }
}

export async function refundOfferCreditInTransaction(
  tx: Prisma.TransactionClient,
  offer: {
    id: string;
    providerId: string;
    creditCost: number;
    /**
     * The OFFER_SPEND row this offer was charged with — the same column the
     * conditional UPDATE below already requires to be set. It is what a
     * refund reads its promo-lot shares through (CMP-002 S2B1); a caller
     * passes the committed value and never guesses one.
     */
    creditSpentTransactionId: string | null;
  },
  storedReason: string,
  options: { enforceUnviewedPolicy?: boolean; createdById?: string | null } = {},
) {
  const enforceUnviewedPolicy = options.enforceUnviewedPolicy ?? true;
  // REL-002 Faz 3: the accepted offer of a FAILED round is never refunded —
  // by the worker, by a cancel or by hand. One bar for every refund path.
  await assertNotFailedMatchWinner(tx, offer.id);
  const now = new Date();
  const currentBalance = await getProviderCreditBalanceInTransaction(tx, offer.providerId);
  // API-HARDENING-001: the refund row is the highest balance this function
  // writes (any promo forfeit that follows is a debit), so the bound is judged
  // here, before anything is written. The refusal rolls the caller's whole
  // transaction back — the worker skips the offer and tries it again on a
  // later scan; a removal or cancel is refused whole rather than half-done.
  if (!fitsCreditLedger(currentBalance, offer.creditCost)) {
    throw creditBalanceLimitExceeded(currentBalance);
  }
  const refundTransaction = await createRefundLedgerRow(tx, {
    providerId: offer.providerId,
    offerId: offer.id,
    creditCost: offer.creditCost,
    balanceAfter: currentBalance + offer.creditCost,
    storedReason,
    createdById: options.createdById ?? null,
  });

  const updated = await tx.offer.updateMany({
    where: {
      id: offer.id,
      // True for both callers: an offer with no spend has nothing to give back,
      // and one already refunded must never be paid twice — whichever path got
      // there first.
      creditRefundedTransactionId: null,
      creditRefundedAt: null,
      creditSpentTransactionId: { not: null },
      creditCost: { gt: 0 },
      // The automatic policy, restated as a WHERE clause so it is re-checked
      // against the committed row and not against whatever the worker read a
      // moment ago. Status is deliberately absent: under this policy an
      // unviewed offer is refundable however it ended. `refundBlockedAt` sits
      // beside `viewedAt` because eligibility must never rest on `viewedAt`
      // alone.
      ...(enforceUnviewedPolicy
        ? {
            unviewedRefundPolicy: true,
            viewedAt: null,
            refundBlockedAt: null,
            // The offer's own eligibility moment, re-checked against the
            // committed row. `lte` never matches NULL, so an in-policy offer
            // carrying no schedule cannot be paid by this path at all.
            unviewedRefundEligibleAt: { lte: new Date() },
          }
        : {}),
    },
    data: {
      creditRefundedTransactionId: refundTransaction.id,
      creditRefundedAt: new Date(),
      creditRefundReason: storedReason,
    },
  });

  if (updated.count !== 1) {
    throw new ConflictException('Offer credit is no longer eligible for refund');
  }

  /*
   * Where the credit lands (CMP-002 S2B1). The refund row above is the whole
   * `creditCost`, exactly as before; what a promo lot paid of that cost goes
   * back into the lot if the lot is still valid, and is taken out of the
   * wallet again through a CAMPAIGN_EXPIRE / CAMPAIGN_REVOKE row if it is
   * not, so an expired or revoked promotion cannot come back as paid credit.
   * An offer that no lot paid for — every offer while the campaign engine is
   * off — has no share here, and this is one empty read.
   */
  return settleRefundPromoShares(tx, {
    providerId: offer.providerId,
    spendTransactionId: offer.creditSpentTransactionId,
    refundTransaction,
    now,
    createdById: options.createdById ?? null,
  });
}

/**
 * Where a refunded charge's credit lands, and the settlement that reports it —
 * shared by the first refund and by the refund of an acceptance charge.
 */
async function settleRefundPromoShares<T extends { id: string; amount: number; balanceAfter: number }>(
  tx: Prisma.TransactionClient,
  input: {
    providerId: string;
    spendTransactionId: string | null;
    refundTransaction: T;
    now: Date;
    createdById: string | null;
  },
) {
  const { refundTransaction } = input;
  const promo = input.spendTransactionId
    ? await restorePromoConsumptionsForRefund(tx, {
        providerId: input.providerId,
        spendTransactionId: input.spendTransactionId,
        refundTransactionId: refundTransaction.id,
        now: input.now,
        createdById: input.createdById,
      })
    : null;

  /*
   * The settlement (CMP-004 S4): the net of the refund row and the forfeit
   * rows above, summarised once from what this transaction wrote. The
   * forfeit rows are re-read by id inside the same transaction so the
   * summary carries their `balanceAfter`; a reader outside the transaction
   * arrives at the identical figure through `readOfferRefundSettlements`.
   */
  const forfeitRows =
    promo && promo.forfeited.length > 0
      ? await tx.providerCreditTransaction.findMany({
          where: { id: { in: promo.forfeited.map((share) => share.transactionId) } },
          select: { id: true, type: true, balanceAfter: true, createdAt: true },
        })
      : [];
  const forfeitRowById = new Map(forfeitRows.map((row) => [row.id, row]));
  const shares: SettledShareForSettlement[] = promo
    ? [
        ...promo.refunded.map((share) => ({
          status: 'REFUNDED' as const,
          refundedCredits: share.credits,
          forfeitedCredits: 0,
          forfeitTransaction: null,
        })),
        ...promo.forfeited.map((share) => ({
          status: 'FORFEITED' as const,
          refundedCredits: 0,
          forfeitedCredits: share.credits,
          forfeitTransaction: forfeitRowById.get(share.transactionId) ?? null,
        })),
      ]
    : [];
  const settlement = summarizeOfferRefundSettlement(refundTransaction, shares);

  return {
    refundTransaction,
    /** The wallet after everything this refund wrote — the figure a caller reports. */
    balanceAfter: promo?.balanceAfter ?? refundTransaction.balanceAfter,
    promo,
    settlement,
  };
}

async function createRefundLedgerRow(
  tx: Prisma.TransactionClient,
  entry: {
    providerId: string;
    offerId: string;
    creditCost: number;
    balanceAfter: number;
    storedReason: string;
    createdById: string | null;
  },
) {
  try {
    return await tx.providerCreditTransaction.create({
      data: {
        providerId: entry.providerId,
        type: CreditTransactionType.OFFER_REFUND,
        amount: entry.creditCost,
        balanceAfter: entry.balanceAfter,
        reason: entry.storedReason,
        referenceType: 'Offer',
        referenceId: entry.offerId,
        // NULL for the worker, which acts on nobody's behalf, and the operator's
        // id for a manual refund. The ledger alone therefore says whether a
        // person or the policy moved this credit.
        createdById: entry.createdById,
      },
    });
  } catch (error) {
    // The partial unique index fired: this offer already has a refund row. The
    // insert failed, so nothing was paid — the caller gets the same 409 the
    // application-level guards produce, and the transaction rolls back.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException('Offer credit already refunded');
    }

    throw error;
  }
}

/**
 * The ledger reason of the OFFER_SPEND an acceptance writes for an offer whose
 * credit had been refunded. A code, like the refund reasons, so the provider's
 * history can label it and a report can count it apart from submit-time spends.
 */
export const OFFER_ACCEPT_RECHARGE_REASON = 'OFFER_ACCEPTED_AFTER_REFUND';


/**
 * Charges a refunded offer's `creditCost` again, inside the accept transaction
 * (BUG-OFFER-REFUND-ACCEPT-001).
 *
 * The 48-hour rule pays an unviewed offer back; nothing stops the customer
 * from accepting it afterwards, and an acceptance is exactly the outcome the
 * credit buys. So an accepted offer is always a paid one: if its credit came
 * back, the acceptance takes it again, or the acceptance does not happen.
 *
 * What stays untouched is the history. The OFFER_SPEND the offer was
 * submitted with, the OFFER_REFUND that paid it back, the promo shares that
 * refund settled and the offer's own refund columns all remain as written —
 * they are true facts about what happened before. The charge is a new
 * OFFER_SPEND row ({@link OFFER_RECHARGE_REFERENCE_TYPE}, referenceId = the
 * offer, reason {@link OFFER_ACCEPT_RECHARGE_REASON}), recorded on the offer as
 * `creditRechargeTransactionId`.
 *
 * Paid exactly as a submit-time spend is paid: the one-time balance, less any
 * promo credit whose lot has expired but has not been swept (a dead lot never
 * buys anything), drawn through the canonical wallet debit waterfall of
 * {@link debitWallet} (CAMPAIGN-CREDIT-POLICY-001). Not enough of it and the caller
 * gets a 409 with nothing written; the throw rolls back the request
 * transition, the consent, the competing rejections and the reveal with it.
 *
 * Charged at most once per offer. The acceptance is one-shot — the caller's
 * conditional UPDATE moves the offer out of the actionable states, ACCEPTED is
 * terminal, and the whole thing runs Serializable — so a retry, a double
 * submit or a concurrent accept reaches that 409 rather than this function
 * twice. Below that, `creditRechargeTransactionId` is written by a conditional
 * UPDATE on NULL, and "ProviderCreditTransaction_one_recharge_per_offer"
 * refuses a second charge row in the database itself.
 *
 * Offers that were never refunded, and offers no one-time credit paid for
 * (period packages, the vitrin owner's own lead), have nothing to take back
 * and are left alone.
 */
async function chargeRefundedOfferOnAcceptInTransaction(tx: Prisma.TransactionClient, offerId: string, now: Date) {
  const offer = await tx.offer.findUniqueOrThrow({
    where: { id: offerId },
    select: {
      id: true,
      providerId: true,
      creditCost: true,
      creditRefundedTransactionId: true,
      creditRechargeTransactionId: true,
    },
  });

  if (offer.creditRefundedTransactionId === null || offer.creditCost <= 0) {
    return null;
  }
  if (offer.creditRechargeTransactionId !== null) {
    throw new ConflictException('Offer credit was already charged on acceptance');
  }

  const balance = await getProviderCreditBalanceInTransaction(tx, offer.providerId);
  const unsweptExpired = await readUnsweptExpiredPromoCredits(tx, offer.providerId, now);
  if (balance - unsweptExpired < offer.creditCost) {
    throw offerAcceptInsufficientCreditException();
  }

  // The charge and its promo shares through the shared wallet debit
  // (CAMPAIGN-CREDIT-POLICY-001): the same canonical waterfall a submit-time
  // spend uses, so a recharge is paid exactly as the first charge would be.
  let spend;
  try {
    ({ transaction: spend } = await debitWallet(tx, {
      providerId: offer.providerId,
      amount: offer.creditCost,
      purpose: PromoConsumptionSource.OFFER_SPEND,
      now,
      ledger: {
        reason: OFFER_ACCEPT_RECHARGE_REASON,
        referenceType: OFFER_RECHARGE_REFERENCE_TYPE,
        referenceId: offer.id,
        createdById: null,
      },
    }));
  } catch (error) {
    if (error instanceof WalletDebitRefused) {
      throw offerAcceptInsufficientCreditException();
    }
    // "ProviderCreditTransaction_one_recharge_per_offer" fired: charged already.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException('Offer credit was already charged on acceptance');
    }
    throw error;
  }

  const recorded = await tx.offer.updateMany({
    where: { id: offer.id, creditRechargeTransactionId: null, creditRefundedTransactionId: { not: null } },
    data: { creditRechargeTransactionId: spend.id, creditRechargedAt: now },
  });
  if (recorded.count !== 1) {
    throw new ConflictException('Offer credit was already charged on acceptance');
  }

  return spend;
}

/**
 * Gives the acceptance charge back, inside the caller's transaction — today
 * only the cancel of a matched request with REFUND calls it.
 *
 * The twin of {@link refundOfferCreditInTransaction} for the second charge: the
 * same OFFER_REFUND row type and the same promo settlement (a share of a
 * still-valid lot goes back into the lot, an expired or revoked one is
 * forfeited), but referenced as {@link OFFER_RECHARGE_REFERENCE_TYPE} so the
 * first refund's partial unique index is not in its way and the ledger still
 * says which charge each refund answers.
 *
 * At most once: the conditional UPDATE matches only an offer that carries an
 * acceptance charge not yet refunded, the caller runs Serializable, and
 * "ProviderCreditTransaction_one_recharge_refund_per_offer" refuses a second
 * row in the database itself.
 */
export async function refundOfferRechargeInTransaction(
  tx: Prisma.TransactionClient,
  offer: { id: string; providerId: string; creditCost: number; creditRechargeTransactionId: string | null },
  storedReason: string,
  options: { createdById?: string | null } = {},
) {
  if (offer.creditRechargeTransactionId === null) {
    throw new ConflictException('Offer has no acceptance charge to refund');
  }
  await assertNotFailedMatchWinner(tx, offer.id);
  const now = new Date();
  const currentBalance = await getProviderCreditBalanceInTransaction(tx, offer.providerId);
  if (!fitsCreditLedger(currentBalance, offer.creditCost)) {
    throw creditBalanceLimitExceeded(currentBalance);
  }

  let refundTransaction;
  try {
    refundTransaction = await tx.providerCreditTransaction.create({
      data: {
        providerId: offer.providerId,
        type: CreditTransactionType.OFFER_REFUND,
        amount: offer.creditCost,
        balanceAfter: currentBalance + offer.creditCost,
        reason: storedReason,
        referenceType: OFFER_RECHARGE_REFERENCE_TYPE,
        referenceId: offer.id,
        createdById: options.createdById ?? null,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException('Offer acceptance charge already refunded');
    }
    throw error;
  }

  const updated = await tx.offer.updateMany({
    where: {
      id: offer.id,
      creditRechargeTransactionId: offer.creditRechargeTransactionId,
      creditRechargeRefundedTransactionId: null,
      creditCost: { gt: 0 },
    },
    data: { creditRechargeRefundedTransactionId: refundTransaction.id, creditRechargeRefundedAt: now },
  });
  if (updated.count !== 1) {
    throw new ConflictException('Offer acceptance charge is no longer eligible for refund');
  }

  return settleRefundPromoShares(tx, {
    providerId: offer.providerId,
    spendTransactionId: offer.creditRechargeTransactionId,
    refundTransaction,
    now,
    createdById: options.createdById ?? null,
  });
}

/**
 * Writes the audit row for a manual refund, inside the caller's transaction.
 *
 * Not optional and not "best effort": an operations action that moves money
 * without a record of who took it and why is exactly what this table exists to
 * make impossible. A failure here rolls the refund back with it.
 *
 * The UNIQUE on `offerId` doubles as a per-offer guard, so two administrators
 * pressing the button at the same moment cannot both succeed even if every
 * other check somehow passed.
 */
async function createManualRefundAudit(
  tx: Prisma.TransactionClient,
  entry: {
    offerId: string;
    providerId: string;
    creditAmount: number;
    reasonCode: ManualRefundReasonCode;
    note: string | null;
    performedById: string;
    creditTransactionId: string;
  },
) {
  try {
    return await tx.manualOfferRefundAudit.create({ data: entry });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException('Offer credit already refunded');
    }

    throw error;
  }
}

/**
 * The columns that record "an administrator decided on the customer's behalf".
 *
 * One helper rather than two literals, because the timestamp and the reason are
 * a single fact and a row carrying one without the other would be unreadable.
 */
function adminDecisionRefundBlock(now: Date) {
  return {
    refundBlockedAt: now,
    refundBlockedReason: OfferRefundBlockReason.ADMIN_CUSTOMER_DECISION,
  } satisfies Prisma.OfferUpdateManyMutationInput;
}

function normalizeManualRefundReasonCode(value: unknown): ManualRefundReasonCode {
  if (typeof value !== 'string' || !isManualRefundReasonCode(value.trim())) {
    throw new BadRequestException('Invalid refund reason code');
  }

  return value.trim() as ManualRefundReasonCode;
}

function normalizeOptionalNote(value: string | null | undefined) {
  if (value === undefined || value === null) {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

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

const offerInclude = {
  provider: {
    select: {
      id: true,
      businessName: true,
      contactName: true,
      phone: true,
      email: true,
      city: true,
      district: true,
      status: true,
    },
  },
  request: {
    select: {
      id: true,
      requestNumber: true,
      customerId: true,
      city: true,
      district: true,
      neighborhood: true,
      status: true,
      qualityScore: true,
      customerName: true,
      customerPhone: true,
      customerEmail: true,
      category: {
        select: { id: true, name: true, slug: true },
      },
      customer: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
        },
      },
    },
  },
} satisfies Prisma.OfferInclude;

/**
 * The pinned provider's and request's names for the list's header
 * (ADMIN-PINNED-LABEL-001).
 *
 * The screen used to take them from a row of the page, so a page with no row —
 * a refund filter that matched nothing, a page past the last — showed the raw
 * id. They are read here from any one offer of the pinned provider or request,
 * whatever the other filters and the page: one indexed `LIMIT 1` each, never
 * the list. Read through an offer, the fields are the identity every row of
 * that pin already carries to an OFFERS_READ reader (see {@link toAdminOffer}),
 * and a provider or request without an offer — or an unknown id — answers
 * null, so a pin reveals no name the list itself would not.
 */
async function readPinnedOfferContext(
  tx: Prisma.TransactionClient,
  providerId: string | null,
  requestId: string | null,
) {
  const provider = providerId
    ? ((
        await tx.offer.findFirst({
          where: { providerId },
          select: { provider: { select: { id: true, businessName: true } } },
        })
      )?.provider ?? null)
    : null;
  const request = requestId
    ? ((
        await tx.offer.findFirst({
          where: { requestId },
          select: {
            request: {
              select: { id: true, requestNumber: true, city: true, district: true, category: { select: { name: true } } },
            },
          },
        })
      )?.request ?? null)
    : null;
  return { provider, request };
}

/**
 * Which other domains an operator's offer response may carry
 * (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001).
 */
type OfferEmbedScope = {
  /** The provider's contact person, phone and e-mail: the provider list's (PROVIDERS_READ). */
  providerContact: boolean;
  /** The request's own columns past its identity, its owner's contact snapshot among them (REQUESTS_READ). */
  requestDetail: boolean;
  /** The customer account behind the request (CUSTOMERS_READ). */
  customerAccount: boolean;
  /** The provider's balance (FINANCE_LEDGER_READ). */
  ledger: boolean;
};

function offerEmbedScope(viewer: AuthUser | null): OfferEmbedScope {
  return {
    providerContact: mayEmbed(viewer, AdminPermission.PROVIDERS_READ),
    requestDetail: mayEmbed(viewer, AdminPermission.REQUESTS_READ),
    customerAccount: mayEmbed(viewer, AdminPermission.CUSTOMERS_READ),
    ledger: mayEmbed(viewer, AdminPermission.FINANCE_LEDGER_READ),
  };
}

type AdminOfferRow = Prisma.OfferGetPayload<{ include: typeof offerInclude }> & {
  refundEligibility: ReturnType<typeof calculateRefundEligibility>;
};

/**
 * One offer as an operator holding OFFERS_READ sees it.
 *
 * The offer's own columns travel whole. Of the provider and the request it
 * was made on, the identity travels — ids, the business name, the request
 * number, category, city, district and status: what makes the offer readable
 * as "this business's offer on that request". The rest belongs to another
 * read permission and is absent from the body without it: the provider's
 * contact (PROVIDERS_READ), the request's detail and its owner's contact
 * snapshot (REQUESTS_READ), the customer account (CUSTOMERS_READ).
 * `request.customerId` is the reference, not the account; the status action
 * needs to know whether the request has an owner (see `updateOfferStatus`).
 */
function toAdminOffer(offer: AdminOfferRow, scope: OfferEmbedScope) {
  const { provider, request, ...rest } = offer;
  const { contactName, phone, email, ...providerIdentity } = provider;
  const {
    neighborhood,
    qualityScore,
    customerName,
    customerPhone,
    customerEmail,
    customer,
    ...requestIdentity
  } = request;

  return {
    ...rest,
    provider: {
      ...providerIdentity,
      ...(scope.providerContact ? { contactName, phone, email } : {}),
    },
    request: {
      ...requestIdentity,
      ...(scope.requestDetail
        ? { neighborhood, qualityScore, customerName, customerPhone, customerEmail }
        : {}),
      ...(scope.customerAccount ? { customer } : {}),
    },
  };
}

const customerOfferInclude = {
  provider: {
    select: {
      // The id is what the public rating and the public review list are keyed
      // on; it is already public on every vitrin card.
      id: true,
      businessName: true,
      city: true,
      district: true,
    },
  },
  request: {
    select: {
      customerId: true,
    },
  },
} satisfies Prisma.OfferInclude;

/**
 * The customer's view of an offer.
 *
 * It carries neither `refundEligibility` nor `creditRefundReason` — the latter
 * is an operations code an administrator filed a case under, and a customer has
 * no business reading the platform's internal judgement of it.
 *
 * It deliberately carries no `refundEligibility`. Under the 48-hour policy that
 * verdict says, in effect, "leave this unopened and the provider gets their
 * credit back" — a reason for a customer not to look at an offer, published on
 * the very screen where they are meant to look at it. The provider is told the
 * policy because it is their money; the customer is not, because it is not
 * their decision to make.
 */
function toCustomerOfferDetail(
  offer: Prisma.OfferGetPayload<{ include: typeof customerOfferInclude }>,
) {
  return {
    id: offer.id,
    requestId: offer.requestId,
    provider: offer.provider,
    status: offer.status,
    priceAmount: offer.priceAmount,
    currency: offer.currency,
    estimatedStartDate: offer.estimatedStartDate,
    estimatedCompletionDate: offer.estimatedCompletionDate,
    message: offer.message,
    warrantyNote: offer.warrantyNote,
    creditCost: offer.creditCost,
    creditRefundedAt: offer.creditRefundedAt,
    submittedAt: offer.submittedAt,
    viewedAt: offer.viewedAt,
    acceptedAt: offer.acceptedAt,
    rejectedAt: offer.rejectedAt,
  };
}

function isCustomerActionable(status: OfferStatus) {
  return (CUSTOMER_ACTIONABLE_OFFER_STATUSES as readonly OfferStatus[]).includes(status);
}

function isCustomerUnactionable(status: OfferStatus) {
  return (CUSTOMER_UNACTIONABLE_OFFER_STATUSES as readonly OfferStatus[]).includes(status);
}

function customerActionToStatus(action: CustomerOfferActionDto['action']) {
  if (action === 'SHORTLIST') {
    return OfferStatus.SHORTLISTED;
  }

  if (action === 'REJECT') {
    return OfferStatus.REJECTED;
  }

  if (action === 'ACCEPT') {
    return OfferStatus.ACCEPTED;
  }

  throw new BadRequestException('Invalid offer action');
}

function normalizeOptionalOfferStatus(value: string | undefined) {
  const normalized = normalizeNullableString(value);
  if (!normalized) {
    return null;
  }

  if (!Object.values(OfferStatus).includes(normalized as OfferStatus)) {
    throw new BadRequestException('Invalid offer status filter');
  }

  return normalized as OfferStatus;
}

function normalizeNullableString(value: string | null | undefined) {
  if (value === undefined || value === null) {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}
