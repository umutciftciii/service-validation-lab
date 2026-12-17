import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  canonicalAccountPhone,
  customerIdentityConflictException,
  findAccountByPhone,
  uniqueViolationField,
} from '../../common/account-identity';
import type { AuditPageQueryDto } from '../../common/admin-audit';
import { readRecordAudit, recordAudit, statusChange } from '../../common/record-audit';
import { publicRejection } from '../../common/rejection-reasons';
import { matchesAdminSearch, parseAdminSearch } from '../../common/admin-search';
import { assertNoContactDetails } from '../../common/contact-guard';
import { isPhoneVerificationRequired } from '../phone-verification/phone-verification.constants';
import { equivalentPhoneSpellings, normalizePhoneNumber } from '../phone-verification/phone.util';
import { AdminPermission, CancelWinnerRefundDecision, CustomerOrigin, MatchRoundStatus, NumberedEntityType, OfferEntitlementSource, OfferStatus, Prisma, QuestionConditionMatchMode, RecordAuditAction, RecordAuditEntity, RequestDeliveryMode, ServiceRequestQuestion, ServiceRequestQuestionSystemField, ServiceRequestQuestionType, ServiceRequestReportResolution, ServiceRequestCancelActor, ServiceRequestStatus, ShowcaseLeadCloseReason, UserRole } from '@prisma/client';
import { resolveRequestDeliveryMode } from '../../common/delivery-mode';
import { assertNeighborhoodForOnSite } from '../../common/request-neighborhood-rule';
import { runSerializable } from '../../common/serializable-transaction';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { mayEmbed, mayEmbedStaffEmail, staffActorSelect } from '../auth/embedded-permissions';
import {
  CONTACT_DISCLOSURE_REQUIRED_CODE,
  readContactSharingConfig,
} from '../contact-sharing/contact-sharing.config';
import { CategoriesService, RoutingResolution } from '../categories/categories.service';
import { CustomerActivationService } from '../customer-activation/customer-activation.service';
import { CriticalMailOutbox, enqueueJobCompleted, enqueueRequestRejected } from '../notifications/critical-mail-outbox.service';
import { RequestPublishOutbox } from '../notifications/request-publish-outbox.service';
import { ReviewInvitationOutbox } from '../notifications/review-invitation-outbox.service';
import { TransactionalMailService } from '../notifications/transactional-mail.service';
import { MarketplacePublishSettingsService } from '../operations-settings/marketplace-publish-settings.service';
import { ServiceIssueSettingsService } from '../operations-settings/service-issue-settings.service';
import { customerServiceIssueView } from '../service-issues/service-issue-view';
import { resolveLocation } from '../locations/turkey-locations';
import { NumberingService } from '../numbering/numbering.service';
import { refundOfferCreditInTransaction, refundOfferRechargeInTransaction } from '../offers/offers.service';
import { REQUEST_CANCELLED_REFUND_REASON, REQUEST_REMOVED_REFUND_REASON } from '../offers/refund-policy';
import { customerVisibleOfferWhere } from '../offers/provider-availability';
import { hasPermission } from '../auth/admin-permissions';
import {
  enqueueRequestCancellationNotices,
  RequestCancellationOutbox,
} from '../notifications/request-cancellation-outbox.service';
import { answerableQuestionWhere } from '../questions/answerable-question-types';
import { resolveVisibleQuestionIds } from '../questions/question-visibility';
import { ShowcaseLeadLifecycleService } from '../showcase/showcase-lead-lifecycle.service';
import { RequestDraftsService } from '../request-drafts/request-drafts.service';
import {
  getCurrentRoundOrThrow,
  publishRound,
  roundPublicationFor,
  transitionRoundToCancelled,
  transitionRoundToCompleted,
} from '../match-rounds/match-round-transitions';
import {
  hasSystemFieldValue,
  SystemFieldRequestValues,
  systemFieldLabel,
} from '../questions/question-system-fields';
import {
  SERVICE_REQUEST_MAX_OPEN_PER_PHONE,
  SERVICE_REQUEST_MAX_PER_PHONE_PER_DAY,
} from './service-requests.constants';
import { CreateServiceRequestAnswerDto, CreateServiceRequestDto } from './dto/create-service-request.dto';
import { UpdateServiceRequestStatusDto } from './dto/update-service-request-status.dto';
import { normalizePreferredDateRange } from './preferred-date-range';
import { loadRequestReach } from './request-reach';
import {
  QUALITY_SCORE_BACKFILL_PENDING_CODE,
  QUALITY_SCORE_VERSION,
  type QualityLabel,
  qualityTips,
  requestQualityLabel,
  resolveQualitySignals,
  scoreRequestQuality,
  scoreStoredRequest,
  storedRequestQualityInclude,
} from './request-quality';

/**
 * Returned when a signed-in customer's own account carries no complete contact
 * triple, so the default "use my account details" path has nothing to use.
 *
 * A code rather than a message match: the web form reads it to explain what is
 * missing instead of showing a raw validation error.
 */
export const ACCOUNT_CONTACT_INCOMPLETE_CODE = 'ACCOUNT_CONTACT_INCOMPLETE';

/**
 * Returned when a request creation is refused because the provided phone and
 * email belong to two different customers.
 */

type QuestionOption = {
  key: string;
  label: string;
};

/**
 * A question with everything answer validation needs: the question row itself
 * plus the visibility rules that decide whether it was ever on screen.
 */
type QuestionForValidation = ServiceRequestQuestion & {
  conditions: {
    sourceQuestionId: string;
    expectedValues: string[];
    matchMode: QuestionConditionMatchMode;
  }[];
};

type ValidatedAnswer = {
  questionId: string;
  questionKey: string;
  questionLabel: string;
  questionType: string;
  value: Prisma.InputJsonValue;
};

/**
 * What a caller other than the public form needs to add to a request.
 *
 * Only the vitrin lead path passes one, and everything in it is about the same
 * single fact: this request came from one business's card and, for now, belongs
 * to that business alone.
 *
 * `onCreated` runs inside the creation transaction. That is the point of it —
 * the lead row, the SLA it freezes and the verification it redeems all have to
 * commit with the request or not at all.
 */
export type ServiceRequestCreationContext = {
  /** The one provider allowed to see this request. */
  directShowcaseProviderId?: string;
  /**
   * The category the request has to land in, when the caller already knows
   * it. A vitrin lead is written to one card, and the card is for one service:
   * the body still names the category (it is the marketplace body), but the
   * category the routing walk arrives at has to be the card's own — otherwise a
   * klima card would take a request the business is shown as boya badana.
   * Absent on the public form, where the body's category is the whole answer.
   */
  requiredCategoryId?: string;
  /**
   * When the customer proved control of the number, established *before* the
   * request existed. See `PhoneVerificationService.sendStandaloneCode`.
   */
  phoneVerifiedAt?: Date;
  /**
   * The draft token the browser carried (see RequestDraftsService). Consumed
   * inside the creation transaction so "the request exists" and "the draft is
   * used up" are one fact; a draft protected for another account is skipped.
   */
  draftToken?: string | null;
  /** The card id a vitrin draft was keyed on. Absent on the public form. */
  draftCardId?: string | null;
  onCreated?: (
    tx: Prisma.TransactionClient,
    request: {
      id: string;
      customerId: string | null;
      /**
       * Whether the request was born proven by the owning account's own proof
       * (`User.phoneVerifiedAt`) rather than by anything the caller passed.
       * The vitrin path reads this to know it has no standalone code to redeem.
       */
      inheritedPhoneProof: boolean;
    },
  ) => Promise<void>;
};

/**
 * The only statuses the moderation endpoint writes: the three answers of the
 * moderation screen. Every other status belongs to a path with rules of its
 * own, and written from here it skipped them:
 *
 * - DRAFT and SUBMITTED are the customer's — a draft becomes SUBMITTED by being
 *   posted. Written by an operator they reopened what another rule closed:
 *   REJECTED or EXPIRED → SUBMITTED → APPROVED put a closed request back on the
 *   market through the one source the IN_REVIEW/APPROVED guard trusts, and
 *   MATCHED or COMPLETED → SUBMITTED left an accepted offer attached to a
 *   request the removal cascade would then close as if no contract existed.
 * - CANCELLED belongs to POST /service-requests/:id/cancel, which refuses a
 *   finished request and closes the vitrin lead with it.
 * - MATCHED belongs to the offer-accept cascade, EXPIRED to the expiry
 *   scheduler, and COMPLETED to the dedicated lifecycle endpoint — each of
 *   them writes timestamps and runs invariants the moderation screen knows
 *   nothing about.
 *
 * Refused before anything is read or written, whatever the request's state.
 */
const moderationTargetStatuses = new Set<ServiceRequestStatus>([
  ServiceRequestStatus.IN_REVIEW,
  ServiceRequestStatus.APPROVED,
  ServiceRequestStatus.REJECTED,
]);

/** Machine-readable code for a status the moderation endpoint never writes. */
export const REQUEST_STATUS_NOT_MODERATION_TARGET_CODE = 'REQUEST_STATUS_NOT_MODERATION_TARGET';

function notModerationTargetException(to: ServiceRequestStatus) {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: REQUEST_STATUS_NOT_MODERATION_TARGET_CODE,
    message: `${to} bir moderasyon durumu değildir; moderasyon yalnız incelemeye alır, onaylar veya reddeder. İptal için iptal ucunu kullanın.`,
  });
}

/**
 * The moderation targets that put a request (back) on the review/publish path,
 * and the only states they may start from.
 *
 * IN_REVIEW and APPROVED are the two "keep going" answers of the moderation
 * screen. Written over a MATCHED, COMPLETED, REJECTED, CANCELLED or EXPIRED
 * request they would reopen something another rule closed — a matched request
 * published again with its match still attached, a refused request back on the
 * market without the removal being undone, an expired one given a fresh
 * window — and over a DRAFT they would skip submission. So both targets are
 * accepted only from the three states that are still in moderation's hands,
 * and only while no offer has been accepted.
 *
 * The check is made by the write itself (see `updateServiceRequestStatus`),
 * inside the same Serializable transaction as the fan-out booking, so a status
 * that changes underneath the save refuses it rather than being overwritten.
 */
const reviewTargetStatuses = new Set<ServiceRequestStatus>([
  ServiceRequestStatus.IN_REVIEW,
  ServiceRequestStatus.APPROVED,
]);

const reviewSourceStatuses = [
  ServiceRequestStatus.SUBMITTED,
  ServiceRequestStatus.IN_REVIEW,
  ServiceRequestStatus.APPROVED,
] as const;

/** Machine-readable code for a save whose `expectedCurrentStatus` no longer holds. */
export const REQUEST_STATUS_CHANGED_CODE = 'REQUEST_STATUS_CHANGED';

function requestStatusChangedException(expected: ServiceRequestStatus, actual: ServiceRequestStatus) {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: REQUEST_STATUS_CHANGED_CODE,
    message: `Talep bu sırada ${expected} durumundan ${actual} durumuna geçti; işlem eski duruma göre verildiği için uygulanmadı.`,
    expectedStatus: expected,
    currentStatus: actual,
  });
}

/** Machine-readable code for a moderation save the request's state no longer allows. */
export const REQUEST_STATUS_TRANSITION_NOT_ALLOWED_CODE = 'REQUEST_STATUS_TRANSITION_NOT_ALLOWED';

function requestTransitionNotAllowedException(
  from: ServiceRequestStatus,
  to: ServiceRequestStatus,
) {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: REQUEST_STATUS_TRANSITION_NOT_ALLOWED_CODE,
    message: `${from} durumundaki talep ${to} durumuna alınamaz; yalnız yeni, incelemedeki veya yayındaki talep incelemeye alınabilir ya da onaylanabilir.`,
  });
}

/**
 * Whether a moderation save is the one that takes a marketplace request live:
 * a move *into* APPROVED (not a re-save of it) on a request no single vitrin
 * business holds.
 */
function isPublishingTransition(
  from: ServiceRequestStatus,
  to: ServiceRequestStatus,
  directShowcaseProviderId: string | null,
): boolean {
  return (
    to === ServiceRequestStatus.APPROVED &&
    from !== ServiceRequestStatus.APPROVED &&
    directShowcaseProviderId === null
  );
}

/** A request in one of these states has finished; nothing may move it again. */
const terminalStatuses = new Set<ServiceRequestStatus>([
  ServiceRequestStatus.COMPLETED,
  ServiceRequestStatus.CANCELLED,
  ServiceRequestStatus.EXPIRED,
  ServiceRequestStatus.REJECTED,
]);

/** The shortest reason a withheld winner refund may carry. */
export const CANCEL_WITHHOLD_REASON_MIN_LENGTH = 10;

function cancelStateChangedException() {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: 'REQUEST_CANCEL_STATE_CHANGED',
    message: 'Talep bu sayfa açıldıktan sonra değişti; iptal uygulanmadı.',
  });
}

/** Offers still in play: a cancel closes them. */
export const CANCEL_CLOSED_OFFER_STATUSES: ReadonlySet<OfferStatus> = new Set([
  OfferStatus.SUBMITTED,
  OfferStatus.VIEWED,
  OfferStatus.SHORTLISTED,
]);

/**
 * What a cancel does to an offer that is not the accepted one — the
 * "kazanamayan" set, fixed here and pinned by request-cancellation.spec.ts
 * (K4, PR #118). The same rule before and after an acceptance, and whatever
 * was decided about the winner's credit.
 *
 * - SUBMITTED, VIEWED, SHORTLISTED: still in play. Closed (CANCELLED) and their
 *   spent credit refunded.
 * - REJECTED, for any reason — by the acceptance's cascade
 *   (COMPETITOR_ACCEPTED) or by hand (the customer, or an operator on their
 *   behalf): the rejection stays on the record, the offer stays REJECTED, and
 *   its spent credit is refunded. The request the credit was spent on was
 *   called off, so no rejection "used" it.
 * - WITHDRAWN (the provider took it back) and EXPIRED: their own policies
 *   decide their credit; a cancel neither closes nor refunds them.
 * - CANCELLED (already closed by an earlier cascade): untouched.
 * - ACCEPTED on an offer that is not the request's match cannot exist (one
 *   accepted per request); untouched if it ever did.
 *
 * "Refunded" always means: a one-time credit was spent and has not already
 * come back (see isRefundableOneTimeSpend) — through the same
 * `refundOfferCreditInTransaction` every other refund uses, so an offer
 * already refunded by the unviewed worker or by hand is never paid again.
 */
export function cancelLoserOfferRule(offer: { status: OfferStatus }): { close: boolean; refund: boolean } {
  if (CANCEL_CLOSED_OFFER_STATUSES.has(offer.status)) {
    return { close: true, refund: true };
  }
  if (offer.status === OfferStatus.REJECTED) {
    return { close: false, refund: true };
  }
  return { close: false, refund: false };
}

/** A one-time credit was spent on this offer and has not come back yet. */
function isRefundableOneTimeSpend(offer: {
  entitlementSource: OfferEntitlementSource | null;
  creditSpentTransactionId: string | null;
  creditCost: number;
  creditRefundedTransactionId: string | null;
}): boolean {
  return (
    offer.entitlementSource === OfferEntitlementSource.ONE_TIME_CREDIT &&
    offer.creditSpentTransactionId !== null &&
    offer.creditCost > 0 &&
    offer.creditRefundedTransactionId === null
  );
}

/**
 * The charge an acceptance took for an offer whose first charge had been
 * refunded (BUG-OFFER-REFUND-ACCEPT-001), not yet given back.
 */
function isRefundableAcceptanceRecharge(offer: {
  creditCost: number;
  creditRechargeTransactionId: string | null;
  creditRechargeRefundedTransactionId: string | null;
}): boolean {
  return (
    offer.creditRechargeTransactionId !== null &&
    offer.creditRechargeRefundedTransactionId === null &&
    offer.creditCost > 0
  );
}

@Injectable()
export class ServiceRequestsService {
  private readonly logger = new Logger(ServiceRequestsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(CustomerActivationService)
    private readonly customerActivation: CustomerActivationService,
    @Inject(TransactionalMailService) private readonly mail: TransactionalMailService,
    @Inject(CategoriesService) private readonly categories: CategoriesService,
    @Inject(ShowcaseLeadLifecycleService)
    private readonly showcaseLeads: ShowcaseLeadLifecycleService,
    @Inject(RequestDraftsService) private readonly drafts: RequestDraftsService,
    @Inject(MarketplacePublishSettingsService)
    private readonly publishSettings: MarketplacePublishSettingsService,
    @Inject(RequestPublishOutbox) private readonly publishOutbox: RequestPublishOutbox,
    @Inject(ReviewInvitationOutbox) private readonly reviewInvitations: ReviewInvitationOutbox,
    @Inject(RequestCancellationOutbox) private readonly cancellationNotices: RequestCancellationOutbox,
    @Inject(ServiceIssueSettingsService) private readonly serviceIssueSettings: ServiceIssueSettingsService,
    @Inject(CriticalMailOutbox) private readonly criticalMail: CriticalMailOutbox,
  ) {}

  /**
   * Creates a request from the public form, or from a vitrin card.
   *
   * `context` is how the second one differs, and it is deliberately the only
   * difference. Everything else — routing, the category's own questions, the
   * answer validation, the quality score, the contact resolution and the
   * customer account behind a guest submission — is identical, because a direct
   * lead **is** an ordinary service request. What makes it a lead is a
   * visibility gate on the row and a `ShowcaseLead` beside it, not a different
   * kind of request.
   *
   * That is why this method was extended rather than copied. A second creation
   * path would be a second place for the quality score, the router walk and the
   * contact rules to be got right, and the first time they drifted apart the
   * lead would be the one with the bug.
   */
  async createServiceRequest(
    dto: CreateServiceRequestDto,
    user: AuthUser | null = null,
    context: ServiceRequestCreationContext = {},
  ) {
    if (user && user.role === UserRole.PROVIDER) {
      throw new ForbiddenException('Providers cannot create customer service requests');
    }

    const categorySlug = normalizeRequiredString(dto.categorySlug, 'Category slug');
    // The client posts the option keys it was shown; the API alone turns them
    // into a category. An unrouted request sends no selections and the walk
    // returns the entry category itself, which is exactly the behaviour every
    // client written before routing existed relies on.
    const routing = await this.categories.walkRouting(
      categorySlug,
      (dto.routerSelections ?? []).map((selection) => ({
        questionKey: normalizeRequiredString(selection.questionKey, 'Question key'),
        optionKey: normalizeRequiredString(selection.optionKey, 'Option key'),
      })),
      user?.role === UserRole.SUPER_ADMIN,
    );

    if (routing.pendingRouterQuestionKey !== null) {
      throw new BadRequestException(
        `Yönlendirme tamamlanmadı: ${routing.pendingRouterQuestionKey} sorusu yanıtlanmalı.`,
      );
    }

    if (context.requiredCategoryId && routing.category.id !== context.requiredCategoryId) {
      throw new BadRequestException('Bu talep yalnız kartın hizmet kategorisinde gönderilebilir.');
    }

    const category = await this.prisma.serviceCategory.findUniqueOrThrow({
      where: { id: routing.category.id },
      include: {
        questions: {
          // The questions the form shows — a type nobody can answer is neither
          // asked for nor owed (M-01).
          where: { isActive: true, ...answerableQuestionWhere },
          orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
          include: {
            conditions: {
              select: { sourceQuestionId: true, expectedValues: true, matchMode: true },
            },
          },
        },
      },
    });

    // MATCH-001: the request's delivery mode, decided once from the category
    // the request really lands on (the routed leaf) and stored as its
    // snapshot. A HYBRID category without a choice is refused here.
    const deliveryMode = resolveRequestDeliveryMode(category.deliveryModel, dto.deliveryMode);

    // One clock for the whole creation: the range rule's "today" and every
    // timestamp written below read the same instant.
    const now = new Date();
    // Two calendar days in Istanbul, or none; see the rule's own file.
    const preferredDateRange = normalizePreferredDateRange(dto, now);
    const disclosure = resolveContactDisclosure(dto);
    // The DTO already refused an impossible triple; this turns the accepted one
    // into the canonical spelling the rest of the product compares against —
    // provider service areas are matched on city and district as plain strings,
    // so "istanbul" and "İstanbul" must not become two different places.
    const location = resolveLocation({
      city: normalizeRequiredString(dto.city, 'City'),
      district: normalizeRequiredString(dto.district, 'District'),
      neighborhood: normalizeNullableString(dto.neighborhood),
    });

    if (!location) {
      throw new BadRequestException(
        'Seçilen il, ilçe ve mahalle birlikte geçerli bir adres oluşturmuyor.',
      );
    }

    // SERVICE-AREA-001: a new ON_SITE request names its neighbourhood (the
    // HYBRID choice decides, REMOTE is never asked). The vitrin lead path asks
    // the same rule first and arrives here too. A district the shipped list
    // has no neighbourhood for is let through district-wide, and said so.
    if (assertNeighborhoodForOnSite({ deliveryMode, ...location }) === 'DISTRICT_HAS_NO_NEIGHBORHOODS') {
      this.logger.warn(
        `ON_SITE request accepted without a neighbourhood: no neighbourhood is listed for ` +
          `${location.district} / ${location.city} (category ${category.slug})`,
      );
    }

    // Who the offers will be shared with. For a signed-in customer on the
    // default path this reads the account row and nothing else — the body's own
    // contact fields are not consulted at all, so a forged one cannot become
    // the stored contact of a request that belongs to that account.
    const contact = await this.resolveContactDetails(dto, user);

    const requestData = {
      ...contact,
      city: location.city,
      district: location.district,
      neighborhood: location.neighborhood,
      addressNote: normalizeNullableString(dto.addressNote),
      ...normalizeBudgetRange(dto.budgetMin, dto.budgetMax),
      ...preferredDateRange,
      urgency: normalizeNullableString(dto.urgency),
      description: normalizeNullableString(dto.description),
    };

    // Refused before anything else touches these values: a request that
    // publishes straight to providers must not carry a way to reach the
    // customer off-platform in the two free-text fields it controls
    // directly. The vitrin lead path goes through this same method, so it is
    // covered without a second check.
    assertNoContactDetails('description', requestData.description);
    assertNoContactDetails('addressNote', requestData.addressNote);

    // Answers are validated after the request fields are normalised, because a
    // system-bound question is a rule *about* those fields: "this category
    // requires a neighbourhood", "this one requires a budget". The bound
    // question never produces an answer row — the value stays in the column
    // provider matching and pricing already read.
    const answers = validateAnswers(category.questions, dto.answers ?? [], requestData, deliveryMode);

    // QUALITY-SCORE-001: the same calculator the admin recalculation runs,
    // over the same form — the whole active form, bound questions and
    // conditions included, so visibility resolves exactly as it just did in
    // validateAnswers. Router steps are not passed: they grade the route, not
    // how completely this category's form was filled in.
    const quality = scoreRequestQuality(
      resolveQualitySignals({ ...requestData, questions: category.questions, answers }),
    );

    // Read once per creation, outside the transaction: the switch is an
    // operations decision that changes rarely, and a request that raced a
    // toggle lands on whichever side it read — both sides are valid states.
    //
    // Three things have to agree for a request to be born live. The switch is
    // on; the request is a marketplace one (a vitrin lead is reserved for a
    // single business and is published by its own flow, never here); and the
    // number is either not gated or already proven. A gated, unproven request
    // waits at SUBMITTED for `PhoneVerificationService.verifyCode`, which
    // publishes it in the same transaction that stamps the proof — that is
    // the one case whose receipt tells the customer to verify rather than to
    // wait for an operator.
    //
    // Whether the number is proven is decided *inside* the transaction below,
    // because one of its sources is the owning account's own proof
    // (`User.phoneVerifiedAt`), and that has to be read under the same
    // snapshot as everything else this request is built from: a number
    // changed a moment earlier must not lend its old proof to this request.
    const autoPublish =
      (await this.publishSettings.isAutoPublishEnabled()) && !context.directShowcaseProviderId;
    const gateOn = isPhoneVerificationRequired();

    const request = await runSerializable(
      this.prisma,
      async (tx) => {
      // Per-phone budget, ahead of everything else in the transaction: a
      // customer (or an attacker cycling identities behind one number)
      // should not be able to spend the rest of this work — routing,
      // quality scoring, the customer row itself — only to be refused at the
      // very end. Counted by phone rather than by account because a guest
      // checkout has no account yet, and because the limit is about how many
      // requests one real phone number is allowed to have in flight,
      // regardless of which session created them.
      //
      // Counted across every spelling of the number: new rows are E.164, but
      // a request stored before that keeps its digits-only snapshot, and an
      // exact-text count would let those slip out of the budget.
      const phoneWindowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const phoneSpellings = { in: equivalentPhoneSpellings(requestData.customerPhone) };
      const [recentByPhone, openByPhone] = await Promise.all([
        tx.serviceRequest.count({
          where: {
            customerPhone: phoneSpellings,
            submittedAt: { gte: phoneWindowStart },
            status: { in: [ServiceRequestStatus.SUBMITTED, ServiceRequestStatus.APPROVED] },
          },
        }),
        tx.serviceRequest.count({
          where: { customerPhone: phoneSpellings, status: ServiceRequestStatus.APPROVED },
        }),
      ]);
      if (
        recentByPhone >= SERVICE_REQUEST_MAX_PER_PHONE_PER_DAY ||
        openByPhone >= SERVICE_REQUEST_MAX_OPEN_PER_PHONE
      ) {
        throw new HttpException(
          {
            statusCode: 429,
            error: 'Too Many Requests',
            code: 'REQUEST_RATE_LIMITED',
            message:
              'Bu telefon numarasıyla kısa sürede çok fazla talep açıldı. Lütfen daha sonra tekrar deneyin.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      const customerId = await resolveCustomerForCreate(tx, requestData, user);
      const requestNumber = await this.numbering.generateDisplayNumber(
        tx,
        NumberedEntityType.SERVICE_REQUEST,
      );

      // The proof this request is born with, if any: the account's own proof
      // of the very number this request is stored with, or what the caller
      // established before the request existed (the vitrin's standalone
      // code — whose `onCreated` reads the first answer to know whether it
      // still has a code to redeem). Never anything for a guest or an
      // alternate contact.
      const inheritedPhoneProof = await accountProofCoversRequest(
        tx,
        user,
        dto,
        requestData.customerPhone,
      );
      const phoneVerifiedAt = inheritedPhoneProof ? now : (context.phoneVerifiedAt ?? null);
      // Three things have to agree for a request to be born live (see above),
      // the third being a number that is either not gated or proven.
      const publishAtCreate = autoPublish && (!gateOn || phoneVerifiedAt !== null);

      const created = await tx.serviceRequest.create({
        data: {
          categoryId: category.id,
          // Only when routing actually moved the request. NULL keeps meaning
          // "the entry was the category", which is what every unrouted request
          // — past and present — carries.
          entryCategoryId:
            routing.entryCategory.id === category.id ? null : routing.entryCategory.id,
          customerId,
          requestNumber,
          // Born live when the operations switch says so. One INSERT, one state:
          // approvedAt is the same instant as submittedAt, and moderatedAt stays
          // NULL because no person approved this — that pair is how a row says
          // "auto-published" without a column for it.
          submittedAt: now,
          ...(publishAtCreate ? { status: ServiceRequestStatus.APPROVED, approvedAt: now } : {}),
          ...requestData,
          deliveryMode,
          ...disclosure,
          // The visibility gate. NULL on every request from the public form,
          // which is what keeps the marketplace's behaviour exactly as it was:
          // an ordinary request goes to every matching provider, and nothing
          // about matching, fan-out or offer pricing reads this column when it
          // is null.
          ...(context.directShowcaseProviderId
            ? { directShowcaseProviderId: context.directShowcaseProviderId }
            : {}),
          // Proven at birth, when it is: by the vitrin path's standalone code
          // (a lead reaches a business having already proved its number,
          // because there is no operator in that flow to catch what a false
          // number would cost), or by the account's own proof of this number.
          ...(phoneVerifiedAt ? { phoneVerifiedAt } : {}),
          qualityScore: quality.score,
          qualityScoreBreakdown: quality.breakdown,
          qualityScoreVersion: quality.version,
          answers: {
            // The router steps are stored alongside the leaf's own answers.
            // They are real answers to real questions, and a provider pricing a
            // routed request needs to see the choice that put it in front of
            // them. Quality scoring above deliberately ignores them: it grades
            // how completely the customer filled in *this* category's form.
            create: [...routerAnswerRows(routing.routerAnswers), ...answers],
          },
        },
        include: {
          category: {
            select: { id: true, name: true, slug: true },
          },
          answers: {
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      // The draft the browser carried, consumed in the same transaction that
      // wrote the request: "the request exists" and "the draft is used up"
      // become one fact, and a draft protected for another account is
      // skipped rather than blocking this submission.
      await this.drafts.consumeInTransaction(
        tx,
        context.draftToken ?? null,
        {
          formType: context.directShowcaseProviderId ? 'SHOWCASE_LEAD' : 'MARKETPLACE',
          categorySlug,
          cardId: context.draftCardId ?? null,
        },
        created.customerId,
      );

      // The vitrin lead, its SLA and the verification it redeemed, all inside
      // the transaction that created the request. A request carrying a
      // `directShowcaseProviderId` with no lead beside it would be a request
      // one business can see and nobody can explain.
      if (context.onCreated) {
        await context.onCreated(tx, {
          id: created.id,
          customerId: created.customerId,
          inheritedPhoneProof,
        });
      }

      // The fan-out this publication owes, written down in the same
      // transaction: "the request is live" and "its notifications are owed"
      // commit together or not at all. Nothing is sent here.
      if (publishAtCreate) {
        await this.publishOutbox.enqueue(tx, created.id, now);
      }

      // Round 1 was born with the request (REL-002 M2 birth trigger): OPEN,
      // published from `approvedAt` when the request is born live. A vitrin
      // lead's hook above marked it DIRECT_SHOWCASE when it attached the lead.

      return created;
      },
      { label: 'serviceRequests.create' },
    );

    // A guest request creates a password-less customer account behind the
    // scenes. Mail them a claim link straight away, otherwise they can never
    // reach the offers on their own request.
    //
    // Best-effort on purpose: the request is already committed, so a
    // notification problem must not surface as a failed submission.
    if (request.customerId) {
      try {
        // The link lands them on this request's own offer screen once the
        // password is set — the API's safe-path check filters the value, and
        // the screen itself re-checks ownership through the session.
        await this.customerActivation.issueForAutoCreatedCustomer(request.customerId, {
          redirectTo: `/requests/${request.id}/offers`,
        });
      } catch (error) {
        this.logger.error(
          `Failed to issue activation link for request ${request.id}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }

    if (request.status === ServiceRequestStatus.APPROVED) {
      // Live already: the customer is told "yayında", not "alındı". The
      // intents are committed; delivery is fired and not awaited, so the
      // response never waits on a mail provider.
      this.publishOutbox.deliverSoon();
    } else {
      // The receipt for the request the visitor just submitted. After the
      // commit and best-effort, for the same reason the activation link above
      // is: the request exists, and a mail problem must not surface as a
      // failed submission. `nextStep` tells the customer what the request is
      // waiting for — their own verification, or an operator.
      const awaitsVerification = autoPublish && gateOn && request.phoneVerifiedAt === null;
      await this.notify(
        () =>
          this.mail.sendRequestReceived(request.id, {
            nextStep: awaitsVerification ? 'verify' : 'review',
          }),
        request.id,
      );
    }

    return withQualityLabel(request);
  }

  /**
   * Moves a waiting marketplace request to APPROVED and books its fan-out, in
   * the caller's transaction. Conditional on SUBMITTED and on an open gate, so
   * two callers cannot both publish and a vitrin lead cannot be published by
   * anything but its own flow. Returns whether this call was the one.
   */
  async publishRequestInTransaction(
    tx: Prisma.TransactionClient,
    requestId: string,
    now: Date,
  ): Promise<boolean> {
    const moved = await tx.serviceRequest.updateMany({
      where: {
        id: requestId,
        status: ServiceRequestStatus.SUBMITTED,
        directShowcaseProviderId: null,
      },
      data: { status: ServiceRequestStatus.APPROVED, approvedAt: now },
    });

    if (moved.count !== 1) {
      return false;
    }

    // The round's offer period starts with the same instant (REL-002).
    const current = await getCurrentRoundOrThrow(tx, requestId);
    await publishRound(tx, { roundId: current.currentRoundId, publishedAt: now });
    await this.publishOutbox.enqueue(tx, requestId, now);
    return true;
  }

  /**
   * The name, telephone number and e-mail address the request is stored with.
   *
   * There are two sources and the caller never chooses between them — the
   * session does:
   *
   * - A signed-in customer who did not ask for anything else gets their own
   *   account's details, read here from the User row rather than taken from the
   *   token or from the body. Whatever `customerName`, `customerPhone` and
   *   `customerEmail` arrived with the request is discarded, which is what makes
   *   a forged default contact impossible rather than merely unlikely.
   * - Everybody else — a visitor with no session, an admin posting on the public
   *   endpoint, and a signed-in customer who ticked "different contact person" —
   *   supplies all three in the body, under exactly the rules they always were.
   *
   * An alternate contact belongs to the request alone: ownership is decided
   * separately by {@link resolveCustomerForCreate}, which still hands a
   * signed-in customer's request to that customer.
   *
   * Public because the vitrin lead path needs the same answer *before* it
   * creates the request: the proof of the telephone number has to be looked up
   * for the number the request will be stored with, and for a signed-in
   * customer that is the account's, not whatever the body carried.
   */
  async resolveContactDetails(
    dto: CreateServiceRequestDto,
    user: AuthUser | null,
  ): Promise<{ customerName: string; customerPhone: string; customerEmail: string }> {
    const usesAccountContact = user?.role === UserRole.CUSTOMER && dto.useAlternateContact !== true;

    if (!usesAccountContact) {
      return {
        customerName: normalizeRequiredString(dto.customerName, 'Customer name'),
        customerPhone: normalizePhone(dto.customerPhone),
        customerEmail: normalizeRequiredEmail(dto.customerEmail),
      };
    }

    const account = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { name: true, phone: true, email: true },
    });

    const name = normalizeNullableString(account?.name);
    const phone = normalizeNullableString(account?.phone);
    const email = normalizeNullableString(account?.email);

    // An account may legitimately be missing any of the three — every column is
    // nullable, and a customer created by an older flow may never have been
    // asked. Refusing here is deliberate: the alternative is inventing a contact
    // for a request whose whole purpose is to be answered.
    if (!name || !phone || !email) {
      throw new BadRequestException({
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
        code: ACCOUNT_CONTACT_INCOMPLETE_CODE,
        message:
          'Hesabınızda ad soyad, telefon ve e-posta bilgilerinin tamamı bulunmuyor. ' +
          'Talep oluşturmak için bu bilgileri tamamlayın veya farklı bir iletişim kişisi tanımlayın.',
      });
    }

    return {
      customerName: name,
      customerPhone: normalizePhone(phone),
      customerEmail: normalizeRequiredEmail(email),
    };
  }

  /**
   * The operator's request list (REQUESTS_READ). The request's own columns —
   * the contact its owner typed into it among them — are this route's; the
   * customer *account* behind it is CUSTOMERS_READ's and is carried only for a
   * caller holding that, absent otherwise (`customerId` stays: it is the
   * request's own reference, not the account).
   *
   * `q` is the operator's free-text box, searched over the request's own
   * columns only — never the embedded account — with `customerPhone` matched
   * in every stored spelling of a whole number (ADMIN-SEARCH-NORMALIZATION-001).
   * In memory, as the list was always searched, for the Turkish case folding.
   */
  async listServiceRequests(viewer: AuthUser | null = null, q?: string) {
    const search = parseAdminSearch(q);
    const customerAccount = mayEmbed(viewer, AdminPermission.CUSTOMERS_READ);
    const requests = await this.prisma.serviceRequest.findMany({
      orderBy: { submittedAt: 'desc' },
      include: {
        category: {
          select: { id: true, name: true, slug: true },
        },
        ...(customerAccount
          ? { customer: { select: { id: true, email: true, phone: true, name: true } } }
          : {}),
        _count: {
          select: { offers: true },
        },
      },
    });

    const matching = search
      ? requests.filter((request) =>
          matchesAdminSearch(search, {
            text: [request.customerName, request.customerEmail, request.category.name, request.city, request.district],
            phone: [request.customerPhone],
          }),
        )
      : requests;

    return matching.map(({ _count, ...request }) => ({
      ...withQualityLabel(request),
      offersCount: _count.offers,
    }));
  }

  async listCustomerServiceRequests(customerId: string) {
    const requests = await this.prisma.serviceRequest.findMany({
      where: { customerId },
      orderBy: { submittedAt: 'desc' },
      select: customerRequestSelect,
    });

    return requests.map(toCustomerServiceRequest);
  }

  /**
   * One request, read by the customer who owns it.
   *
   * The success screen renders the request's real state from this — not from
   * a flag in its own URL — so the answer has to be safe to point any id at.
   * `where: { id, customerId }` makes another customer's request and a request
   * that does not exist the same 404: the caller learns nothing from the
   * difference. Same include, same mapper as the list, so the two screens can
   * never disagree about a status, a reference or a vitrin lead.
   */
  async getCustomerServiceRequest(customerId: string, id: string) {
    const request = await this.prisma.serviceRequest.findFirst({
      where: { id, customerId },
      select: customerRequestDetailSelect,
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    const { answers, categoryId, currentRound, ...row } = request;
    const [matching, reachState] = await Promise.all([
      this.customerMatchingView(id, customerId, row.status),
      // G-10: read under the same ownership the row above was — `where: { id,
      // customerId }` — and returned as a state alone: never a count, an id
      // or a name of any business. A failure here never takes the page down:
      // the field is left out, which every screen reads as "unknown" and words
      // neutrally.
      loadRequestReach(this.prisma, { ...row, categoryId, currentRound }).catch((error: unknown) => {
        this.logger.warn(
          `Request reach for ${id} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }),
    ]);
    return {
      ...toCustomerServiceRequest(row),
      answers: answers.map(toCustomerAnswer),
      ...(reachState ? { reach: { state: reachState } } : {}),
      ...matching,
    };
  }

  /**
   * REL-002 Faz 3 — the owner's view of the request's matching history and
   * of the service-issue action, computed here so the screen never judges a
   * date itself.
   *
   * - `currentRound`: where the request stands.
   * - `rounds[]`: every round, oldest first, with the matched business's
   *   name (already the customer's to know), the round's dates and, for a
   *   FAILED round, the customer's own report (number, reason, when). Never
   *   the provider's response, and never anything about another round's
   *   offers.
   * - `serviceIssue`: whether a report can be made now, with which reasons,
   *   when the next one opens, and why not when it cannot.
   */
  private async customerMatchingView(requestId: string, customerId: string, status: ServiceRequestStatus) {
    const [enabled, request] = await Promise.all([
      this.serviceIssueSettings.isEnabled(),
      this.prisma.serviceRequest.findUniqueOrThrow({
        where: { id: requestId },
        select: {
          matchedOfferId: true,
          currentRoundId: true,
          matchRounds: {
            orderBy: { roundNumber: 'asc' },
            select: {
              id: true,
              roundNumber: true,
              status: true,
              source: true,
              openedBy: true,
              openedAt: true,
              publishedAt: true,
              expiresAt: true,
              matchedAt: true,
              failedAt: true,
              completedAt: true,
              cancelledAt: true,
              expiredAt: true,
              matchedOffer: {
                select: {
                  id: true,
                  estimatedStartDate: true,
                  estimatedCompletionDate: true,
                  provider: { select: { businessName: true } },
                },
              },
              failureIncident: {
                select: { incidentNumber: true, reason: true, reportedAt: true, customerUserId: true },
              },
              messageThread: { select: { id: true, customerUserId: true } },
            },
          },
        },
      }),
    ]);

    const rounds = request.matchRounds.map((round) => ({
      id: round.id,
      roundNumber: round.roundNumber,
      status: round.status,
      source: round.source,
      openedBy: round.openedBy,
      isCurrent: round.id === request.currentRoundId,
      openedAt: round.openedAt,
      publishedAt: round.publishedAt,
      expiresAt: round.expiresAt,
      matchedAt: round.matchedAt,
      failedAt: round.failedAt,
      completedAt: round.completedAt,
      cancelledAt: round.cancelledAt,
      expiredAt: round.expiredAt,
      provider: round.matchedOffer ? { businessName: round.matchedOffer.provider.businessName } : null,
      offerId: round.matchedOffer?.id ?? null,
      issue:
        round.failureIncident && round.failureIncident.customerUserId === customerId
          ? {
              incidentNumber: round.failureIncident.incidentNumber,
              reason: round.failureIncident.reason,
              reportedAt: round.failureIncident.reportedAt,
              // What the customer is told about their report (REL-002
              // decision 6: never the provider's side of it).
              status: 'RECORDED' as const,
            }
          : null,
      // The conversation of that round, read-only once it ended.
      messageThreadId:
        round.messageThread && round.messageThread.customerUserId === customerId ? round.messageThread.id : null,
    }));

    const current = request.matchRounds.find((round) => round.id === request.currentRoundId)!;
    const currentRound = {
      id: current.id,
      roundNumber: current.roundNumber,
      status: current.status,
      openedAt: current.openedAt,
      publishedAt: current.publishedAt,
      expiresAt: current.expiresAt,
      matchedAt: current.matchedAt,
      failedAt: current.failedAt,
    };

    return {
      currentRound,
      rounds,
      serviceIssue: customerServiceIssueView({
        enabled,
        status,
        matchedOfferId: request.matchedOfferId,
        current: {
          id: current.id,
          roundNumber: current.roundNumber,
          status: current.status,
          matchedOfferId: current.matchedOffer?.id ?? null,
          schedule: {
            start: current.matchedOffer?.estimatedStartDate ?? null,
            end: current.matchedOffer?.estimatedCompletionDate ?? null,
          },
        },
        now: new Date(),
      }),
    };
  }

  /** The operator's request page (REQUESTS_READ); the account block as in {@link listServiceRequests}. */
  /**
   * REL-002: the request's match rounds, oldest first — an internal,
   * read-only history for support (REQUESTS_READ). Ids, states and the
   * round clock: the winner is named by offer and provider id, never by
   * contact details. Faz 3 adds, per FAILED round, the service incident
   * behind it (the customer's reason and note as written — staff read it
   * raw — and its status), and the request's provider exclusions.
   */
  /**
   * REL-002 — the request's full round timeline for the admin detail
   * (REQUESTS_READ), oldest round first.
   *
   * Per round: its clock and outcome, the failure incident with its effective
   * decision, the exclusion it wrote, whether it had a message thread (and
   * whether that thread is still writable), and — Faz 5 — the staff opening
   * that created it (Round 4+: who, when and the internal note). Whether the
   * winner's offer carried no promised days is a flag, never the dates.
   *
   * Cross-domain blocks follow `mayEmbed`: the winner's business and offer
   * are OFFERS_READ's, the contact-reveal fact CONTACT_REVEAL_READ's, the
   * opener's e-mail ADMIN_USERS_READ's — absent, not null, without them.
   */
  async listMatchRoundsForAdmin(id: string, viewer: AuthUser | null = null) {
    const offersBlock = mayEmbed(viewer, AdminPermission.OFFERS_READ);
    const revealBlock = mayEmbed(viewer, AdminPermission.CONTACT_REVEAL_READ);
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        currentRoundId: true,
        matchRounds: {
          orderBy: { roundNumber: 'asc' },
          select: {
            id: true,
            roundNumber: true,
            status: true,
            source: true,
            openedBy: true,
            openedAt: true,
            publishedAt: true,
            expiresAt: true,
            reminderSentAt: true,
            matchedAt: true,
            matchedOfferId: true,
            matchedProviderId: true,
            completedAt: true,
            cancelledAt: true,
            expiredAt: true,
            failedAt: true,
            matchedOffer: {
              select: {
                id: true,
                offerNumber: true,
                estimatedStartDate: true,
                estimatedCompletionDate: true,
                provider: { select: { id: true, businessName: true } },
              },
            },
            failureIncident: {
              select: {
                id: true,
                incidentNumber: true,
                providerId: true,
                offerId: true,
                reason: true,
                customerNote: true,
                eligibilityBasis: true,
                promisedStartDate: true,
                promisedEndDate: true,
                status: true,
                reportedAt: true,
                effectiveAdjudication: { select: { decision: true, kind: true, createdAt: true } },
              },
            },
            messageThread: { select: { id: true } },
            contactReveal: { select: { id: true, createdAt: true } },
            openedByOpening: {
              take: 1,
              select: {
                id: true,
                note: true,
                createdAt: true,
                fromRoundId: true,
                openedByAdmin: staffActorSelect(viewer),
              },
            },
            _count: { select: { offers: true } },
          },
        },
        providerExclusions: {
          orderBy: { createdAt: 'asc' },
          select: { providerId: true, sourceRoundId: true, incidentId: true, reason: true, createdAt: true },
        },
      },
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    const live = new Set<MatchRoundStatus>([MatchRoundStatus.OPEN, MatchRoundStatus.MATCHED]);
    return {
      requestId: request.id,
      requestStatus: request.status,
      currentRoundId: request.currentRoundId,
      exclusions: request.providerExclusions,
      rounds: request.matchRounds.map(
        ({ _count, matchedOffer, failureIncident, messageThread, contactReveal, openedByOpening, ...round }) => {
          const opening = openedByOpening[0] ?? null;
          const { effectiveAdjudication, ...incident } = failureIncident ?? { effectiveAdjudication: null };
          return {
            ...round,
            isCurrent: round.id === request.currentRoundId,
            offerCount: _count.offers,
            // A winner whose offer promised no days cannot be reported
            // through the service-issue flow (REL-002 decision 1): support only.
            winnerScheduleMissing: matchedOffer
              ? matchedOffer.estimatedStartDate === null || matchedOffer.estimatedCompletionDate === null
              : null,
            ...(offersBlock
              ? {
                  matchedProvider: matchedOffer?.provider ?? null,
                  matchedOffer: matchedOffer
                    ? {
                        id: matchedOffer.id,
                        offerNumber: matchedOffer.offerNumber,
                        estimatedStartDate: matchedOffer.estimatedStartDate,
                        estimatedCompletionDate: matchedOffer.estimatedCompletionDate,
                      }
                    : null,
                }
              : {}),
            failureIncident: failureIncident
              ? {
                  ...incident,
                  effectiveDecision: effectiveAdjudication?.decision ?? null,
                  corrected: effectiveAdjudication?.kind === 'CORRECTION',
                }
              : null,
            thread: messageThread
              ? { id: messageThread.id, mode: live.has(round.status) ? ('ACTIVE' as const) : ('READ_ONLY' as const) }
              : null,
            ...(revealBlock ? { contactRevealed: contactReveal !== null } : {}),
            opening: opening
              ? {
                  id: opening.id,
                  fromRoundId: opening.fromRoundId,
                  note: opening.note,
                  createdAt: opening.createdAt,
                  openedBy: opening.openedByAdmin,
                }
              : null,
          };
        },
      ),
    };
  }

  async getServiceRequest(id: string, viewer: AuthUser | null = null) {
    const customerAccount = mayEmbed(viewer, AdminPermission.CUSTOMERS_READ);
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id },
      include: {
        category: {
          // MATCH-001: the category's model today, beside the request's own
          // `deliveryMode` snapshot — they may differ, and the snapshot wins.
          select: { id: true, name: true, slug: true, deliveryModel: true },
        },
        ...(customerAccount
          ? { customer: { select: { id: true, email: true, phone: true, name: true } } }
          : {}),
        // The cancellation record (PR #118), for the admin detail only: who
        // cancelled, what was decided about the winner's credit and why.
        cancellation: {
          select: {
            actorKind: true,
            actor: { select: { id: true, name: true, email: true, role: true } },
            previousStatus: true,
            acceptedOfferId: true,
            winnerRefundDecision: true,
            withholdReason: true,
            closedOfferIds: true,
            refundedOfferIds: true,
            createdAt: true,
          },
        },
        answers: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    // Who cancelled is the cancellation's own fact (id, name, role); their
    // address is not. A staff actor's e-mail is the staff directory's
    // (ADMIN_USERS_READ), a customer's is the account's (CUSTOMERS_READ, as the
    // `customer` block above) — API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002.
    const { cancellation } = request;
    if (cancellation) {
      const { email, ...actor } = cancellation.actor;
      const actorEmail =
        cancellation.actorKind === ServiceRequestCancelActor.STAFF ? mayEmbedStaffEmail(viewer) : customerAccount;
      return withQualityLabel({
        ...request,
        cancellation: { ...cancellation, actor: actorEmail ? { ...actor, email } : actor },
      });
    }

    return withQualityLabel(request);
  }

  /** Who moved this request, when, and why (A-02), newest first. */
  async getServiceRequestHistory(id: string, query: AuditPageQueryDto | undefined, viewer: AuthUser) {
    await this.ensureRequestExists(id);
    return readRecordAudit(this.prisma, RecordAuditEntity.SERVICE_REQUEST, id, query, viewer);
  }

  async updateServiceRequestStatus(
    id: string,
    dto: UpdateServiceRequestStatusDto,
    user?: AuthUser | null,
    options: {
      /**
       * Extra source states the caller has already justified. Only
       * {@link reopenAfterRemoval} passes one (REJECTED, for a request a report
       * took down); the moderation endpoint never does.
       */
      allowAdditionalSources?: readonly ServiceRequestStatus[];
    } = {},
  ) {
    if (!moderationTargetStatuses.has(dto.status)) {
      throw notModerationTargetException(dto.status);
    }

    const existing = await this.ensureRequestExists(id);
    const moderationNote = normalizeNullableString(dto.moderationNote);
    const rejection = publicRejection('request', dto.rejectionCode);
    // The operator's own wording stays on the admin screens; what the customer
    // reads is the standard reason behind the code (D3).
    const rejectionReason = normalizeNullableString(dto.rejectionReason) ?? rejection?.label ?? null;

    // Approving is what publishes a request to providers, so it is the one
    // transition the verification gate has to cover. Rejecting or cancelling an
    // unverified request stays possible — an admin must still be able to clear
    // the queue. While the flag is false this branch never fires.
    if (
      dto.status === ServiceRequestStatus.APPROVED &&
      isPhoneVerificationRequired() &&
      !existing.phoneVerifiedAt
    ) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'PHONE_NOT_VERIFIED',
        message: 'Telefonu doğrulanmamış talep onaylanamaz.',
      });
    }

    if (dto.status === ServiceRequestStatus.REJECTED && !rejection) {
      throw new BadRequestException('rejectionCode is required when status is REJECTED');
    }

    const now = new Date();

    const { request, publishes, notices } = await runSerializable(
      this.prisma,
      async (tx) => {
        // The status as it is *now*, under the transaction, not as the
        // pre-flight read above saw it. `existing` decides what the operator
        // may ask for; this decides what the save actually changes. Between
        // the two the customer's own verification can publish the request
        // (`PhoneVerificationService.verifyCode`), and an approval that lands
        // on an already-live row must not book its fan-out a second time.
        const current = await tx.serviceRequest.findUniqueOrThrow({
          where: { id },
          select: { status: true, directShowcaseProviderId: true, matchedOfferId: true },
        });

        // The caller's compare-and-set (ADMIN-DESTRUCTIVE-CONFIRMATION-001,
        // Faz 2): a decision made against another status is not applied to
        // this one. Under Serializable, a status that moves after this read
        // fails the commit and the replay lands here again with the new value.
        if (dto.expectedCurrentStatus && current.status !== dto.expectedCurrentStatus) {
          throw requestStatusChangedException(dto.expectedCurrentStatus, current.status);
        }

        if (reviewTargetStatuses.has(dto.status)) {
          const allowedSources: ServiceRequestStatus[] = [
            ...reviewSourceStatuses,
            ...(options.allowAdditionalSources ?? []),
          ];

          if (!allowedSources.includes(current.status) || current.matchedOfferId !== null) {
            throw requestTransitionNotAllowedException(current.status, dto.status);
          }

          // The guard, as a write: conditional on exactly the status (and the
          // absence of a match) this transaction just read, so if anything
          // moved the row since — an acceptance, a removal, the expiry job —
          // the save either matches nothing here or loses the serialization
          // check and is replayed against the new state. Either way it is
          // refused before the fan-out below is booked.
          const guarded = await tx.serviceRequest.updateMany({
            where: { id, status: current.status, matchedOfferId: null },
            data: { status: dto.status },
          });

          if (guarded.count !== 1) {
            throw requestTransitionNotAllowedException(current.status, dto.status);
          }
        }

        const include = {
          category: {
            select: { id: true, name: true, slug: true },
          },
          answers: {
            orderBy: { createdAt: 'asc' },
          },
        } satisfies Prisma.ServiceRequestInclude;

        let updated: Prisma.ServiceRequestGetPayload<{ include: typeof include }>;

        if (dto.status === ServiceRequestStatus.REJECTED) {
          /*
           * A refusal is a removal from the market, and the removal is one
           * cascade: the status, the vitrin lead, the live offers and every
           * credit those offers spent all move here, in this transaction —
           * see `rejectRequestInTransaction`. The moderation screen has no
           * private way of writing REJECTED that skips any of it.
           */
          await this.rejectRequestInTransaction(tx, {
            requestId: id,
            rejectionReason: rejectionReason!,
            rejectionCode: dto.rejectionCode!,
            moderationNote,
            actorUserId: user?.id ?? null,
            now,
          });
          updated = await tx.serviceRequest.findUniqueOrThrow({ where: { id }, include });
        } else {
          // IN_REVIEW or APPROVED, already moved by the guarded write above.
          updated = await tx.serviceRequest.update({
            where: { id },
            data: {
              status: dto.status,
              moderationNote,
              rejectionReason: null,
              rejectionCode: null,
              moderatedAt: now,
              // Written in the same statement that sets APPROVED, so the status and
              // the clock the expiry/reminder jobs run on can never disagree.
              //
              // Only ever set, never cleared: a re-approval refreshes the window (the
              // request really is open again from now), and a later transition to
              // MATCHED, COMPLETED, CANCELLED or REJECTED leaves the old value in
              // place as audit — nothing reads it once the status is no longer
              // APPROVED, and erasing it would destroy the record of when the request
              // went live.
              ...(dto.status === ServiceRequestStatus.APPROVED ? { approvedAt: now } : {}),
            },
            include,
          });
          if (user) {
            await recordAudit(tx, {
              entityType: RecordAuditEntity.SERVICE_REQUEST,
              entityId: id,
              action: RecordAuditAction.STATUS_CHANGED,
              changes: statusChange(current.status, dto.status),
              note: moderationNote,
              actorId: user.id,
            });
          }
          // The round's offer period follows moderation: a (re-)approval or a
          // reopen after removal (re)starts it from this approvedAt, a move
          // back to IN_REVIEW suspends it. The guard above proved the request
          // unmatched, so its round is OPEN.
          const round = await getCurrentRoundOrThrow(tx, id);
          await publishRound(tx, {
            roundId: round.currentRoundId,
            publishedAt: roundPublicationFor(updated.status, updated.approvedAt),
          });
        }

        /*
         * Only a real transition owes anybody a message. Re-saving an
         * already-approved request from the moderation screen rewrites
         * `approvedAt` and nothing else: the customer is not told twice that
         * their request went live, and no provider is invited to it a second
         * time. The dedupe key carries `approvedAt` as a second, database-level
         * guard against the same thing.
         *
         * **A direct vitrin lead is never fanned out**, and the gate is the
         * whole of the test. A request reserved for one business must not be
         * mailed to every business that matches it — that is the entire
         * promise a placement sells. Note what the condition reads: the
         * *gate*, not "did this come from a card". A released lead has a
         * cleared gate by the time it is approved, and it fans out exactly
         * like any other request, which is correct: by then it is one.
         *
         * Written down here, inside the approval's own transaction, so the
         * intents and the status commit as one fact; delivered after the
         * commit, below.
         */
        const publishes = isPublishingTransition(
          current.status,
          dto.status,
          updated.directShowcaseProviderId,
        );
        if (publishes) {
          await this.publishOutbox.enqueue(tx, id, now);
        }

        // M-02: the customer is owed the outcome by the transaction that decided
        // it. Reaching here as REJECTED means this call made the move — the
        // removal refuses a request that already was.
        const notices =
          dto.status === ServiceRequestStatus.REJECTED ? await enqueueRequestRejected(tx, id, now) : [];

        return { request: updated, publishes, notices };
      },
      { label: 'serviceRequests.updateStatus' },
    );

    await this.criticalMail.deliverNow(notices);

    if (publishes) {
      this.publishOutbox.deliverSoon();
    }

    return withQualityLabel(request);
  }

  /** Statuses a request may be taken off the market from. MATCHED is not one. */
  static readonly REMOVABLE_STATUSES = [
    ServiceRequestStatus.APPROVED,
    ServiceRequestStatus.IN_REVIEW,
    ServiceRequestStatus.SUBMITTED,
  ] as const;

  /**
   * Takes a request off the market: REJECTED, its vitrin lead closed, its live
   * offers CANCELLED and every one-time credit they spent returned — all in
   * the caller's transaction, so none of it exists without the rest.
   *
   * One of the two writers of Offer.CANCELLED (the other is
   * cancelServiceRequest). Both the moderation
   * screen's "Reddet" and a report's "Talebi kaldır" arrive here.
   *
   * Idempotent by construction rather than by flag. The conditional status
   * move is the gate: a request already REJECTED (or MATCHED, or anything else
   * off the list) matches nothing and the whole call is a 409 before any
   * offer is touched. Within one successful removal each credit comes back
   * exactly once, because the candidate filter, the helper's own conditional
   * update and the ledger's one-refund-per-offer index all say so — and a
   * refund the helper refuses throws, which rolls the status, the lead and
   * every other offer back with it. A MATCHED request is not removable: its
   * accepted offer is a contract the customer already entered, and the
   * lifecycle cancel endpoint is the door for that. The same holds for a
   * request that still carries `matchedOfferId` under an open status — a row
   * the moderation endpoint could leave behind before it stopped writing
   * SUBMITTED — so the gate reads the match as well as the status.
   */
  async rejectRequestInTransaction(
    tx: Prisma.TransactionClient,
    input: {
      requestId: string;
      rejectionReason: string;
      /** A code of the `request` list in packages/shared/rejection-reasons.json. */
      rejectionCode: string;
      moderationNote: string | null;
      actorUserId: string | null;
      now: Date;
    },
  ): Promise<{ cancelledOfferIds: string[]; refundedOfferIds: string[] }> {
    const { requestId, now } = input;
    const before = await tx.serviceRequest.findUnique({ where: { id: requestId }, select: { status: true } });
    const moved = await tx.serviceRequest.updateMany({
      where: {
        id: requestId,
        status: { in: [...ServiceRequestsService.REMOVABLE_STATUSES] },
        matchedOfferId: null,
      },
      data: {
        status: ServiceRequestStatus.REJECTED,
        rejectionReason: input.rejectionReason,
        rejectionCode: input.rejectionCode,
        moderationNote: input.moderationNote,
        moderatedAt: now,
      },
    });
    if (moved.count !== 1) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'REQUEST_NOT_REMOVABLE',
        message:
          'Bu talep mevcut durumundan kaldırılamaz: eşleşmiş talep reddedilmez, kapanmış talep zaten yayında değil.',
      });
    }

    if (before && input.actorUserId) {
      await recordAudit(tx, {
        entityType: RecordAuditEntity.SERVICE_REQUEST,
        entityId: requestId,
        action: RecordAuditAction.STATUS_CHANGED,
        changes: statusChange(before.status, ServiceRequestStatus.REJECTED),
        reason: input.rejectionReason,
        note: input.moderationNote,
        actorId: input.actorUserId,
      });
    }

    // The round stays OPEN — a report's removal can be reopened into it — and
    // the request's REJECTED is what keeps it off the market. Only that round's
    // offers are closed below: an earlier round is history and keeps whatever
    // its own outcome settled.
    const { currentRoundId } = await getCurrentRoundOrThrow(tx, requestId);

    // Otherwise an SLA clock would keep running against a business over a
    // request that no longer exists to answer. Quiet for the many requests
    // that have no lead.
    await this.showcaseLeads.closeForRequest(
      tx,
      requestId,
      ShowcaseLeadCloseReason.MODERATION_REJECTED,
      now,
    );

    // Read before the update, inside the transaction: exactly the set this
    // cascade closes and nothing else. A withdrawn, rejected or expired offer
    // has already ended on its own terms and is left as it is.
    const liveStatuses = [OfferStatus.SUBMITTED, OfferStatus.VIEWED, OfferStatus.SHORTLISTED];
    const live = await tx.offer.findMany({
      where: { requestId, matchRoundId: currentRoundId, status: { in: liveStatuses } },
      orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        providerId: true,
        creditCost: true,
        entitlementSource: true,
        creditSpentTransactionId: true,
        creditRefundedTransactionId: true,
      },
    });

    const closed = await tx.offer.updateMany({
      where: { id: { in: live.map((offer) => offer.id) }, status: { in: liveStatuses } },
      data: { status: OfferStatus.CANCELLED, cancelledAt: now },
    });
    // Serializable isolation makes a mismatch impossible; the check is here so
    // that "REJECTED with an offer still live" can never be committed even if
    // that guarantee is ever weakened.
    if (closed.count !== live.length) {
      throw new ConflictException('An offer on this request changed while it was being removed');
    }

    const refundedOfferIds: string[] = [];
    for (const offer of live) {
      // Only a one-time credit has a ledger row to give back. A period package
      // (quota / unlimited) and a vitrin lead spent none; they close and that
      // is all. An offer already refunded — by the unviewed sweeper, or by an
      // administrator's hand — keeps the refund it has.
      const refundable =
        offer.entitlementSource === OfferEntitlementSource.ONE_TIME_CREDIT &&
        offer.creditSpentTransactionId !== null &&
        offer.creditCost > 0 &&
        offer.creditRefundedTransactionId === null;
      if (!refundable) continue;

      // In full, viewed or not: the policy's "did the customer look" question
      // is about the customer's decision, and here nobody decided anything.
      // Throws on any guard failure, which rolls the whole removal back.
      await refundOfferCreditInTransaction(
        tx,
        {
          id: offer.id,
          providerId: offer.providerId,
          creditCost: offer.creditCost,
          creditSpentTransactionId: offer.creditSpentTransactionId,
        },
        REQUEST_REMOVED_REFUND_REASON,
        { enforceUnviewedPolicy: false, createdById: input.actorUserId },
      );
      refundedOfferIds.push(offer.id);
    }

    return { cancelledOfferIds: live.map((offer) => offer.id), refundedOfferIds };
  }

  /**
   * Puts back a request a report took down.
   *
   * Only that request: `REJECTED`, and with at least one report decided as
   * `REQUEST_REMOVED`. A request an operator refused by hand from the
   * moderation screen is not reopened from here — the screen's own "Onayla"
   * is the door for that, and a "reopen" that could re-approve any rejected
   * request would be a second approval endpoint with a narrower name.
   *
   * The reopening itself is the ordinary approval, with everything it
   * carries: the phone-verification gate, `approvedAt` refreshed (the fourteen
   * days start again — "re-approval refreshes the window"), `rejectionReason`
   * cleared, and the fan-out booked, deduped so a provider who was invited the
   * first time is not invited twice. The offers the removal CANCELLED stay
   * closed and the credits they gave back stay given: the reports are
   * append-only and so is the ledger, and the queue derives "reopened" from
   * the decision on the reports and the request's status, never from a flag.
   */
  async reopenAfterRemoval(id: string, moderationNote: string | null, user: AuthUser) {
    const existing = await this.prisma.serviceRequest.findUnique({
      where: { id },
      select: {
        status: true,
        reports: {
          where: { resolution: ServiceRequestReportResolution.REQUEST_REMOVED },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!existing) {
      throw new NotFoundException('Service request not found');
    }
    if (existing.status !== ServiceRequestStatus.REJECTED || existing.reports.length === 0) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'REQUEST_NOT_REOPENABLE',
        message: 'Yalnızca bildirim sonucu kaldırılmış bir talep geri açılabilir.',
      });
    }

    // REJECTED is not a source the moderation endpoint accepts for APPROVED;
    // this path has proven, above, that the rejection was a report's removal,
    // and the transaction still re-checks that the request is REJECTED at the
    // moment it writes.
    return this.updateServiceRequestStatus(
      id,
      { status: ServiceRequestStatus.APPROVED, moderationNote, rejectionReason: null },
      user,
      { allowAdditionalSources: [ServiceRequestStatus.REJECTED] },
    );
  }

  /**
   * Marks a matched request as delivered. Only the customer who owns it or a
   * SUPER_ADMIN may do this — a provider cannot declare its own job finished.
   *
   * The transition is a conditional update, so it is also the concurrency
   * guard: a second call finds no MATCHED row and gets a 409 — coded
   * REQUEST_ALREADY_COMPLETED when the job is already done, so the screen can
   * say that instead of failing (M-06). It runs in a transaction so the review
   * invitation and the provider's notice (H-05) are written beside it; nothing
   * is sent until after the commit.
   */
  async completeServiceRequest(id: string, user: AuthUser) {
    const request = await this.getRequestForLifecycleAction(id, user);

    if (request.status !== ServiceRequestStatus.MATCHED) {
      throw notCompletableException(request.status);
    }

    const now = new Date();

    const notices = await runSerializable(
      this.prisma,
      async (tx) => {
        const updated = await tx.serviceRequest.updateMany({
          where: { id, status: ServiceRequestStatus.MATCHED },
          data: { status: ServiceRequestStatus.COMPLETED, completedAt: now },
        });

        if (updated.count !== 1) {
          const current = await tx.serviceRequest.findUnique({ where: { id }, select: { status: true } });
          throw notCompletableException(current?.status ?? null);
        }

        await recordAudit(tx, {
          entityType: RecordAuditEntity.SERVICE_REQUEST,
          entityId: id,
          action: RecordAuditAction.STATUS_CHANGED,
          changes: statusChange(ServiceRequestStatus.MATCHED, ServiceRequestStatus.COMPLETED),
          actorId: user.id,
        });

        // The current round completes with the request, same completedAt.
        const { currentRoundId } = await getCurrentRoundOrThrow(tx, id);
        await transitionRoundToCompleted(tx, { roundId: currentRoundId, completedAt: now });

        // The invitation is owed by the same transaction that finished the job:
        // a crash between the two can no longer lose it, and a retry of this
        // request collides on (template, dedupeKey) and adds nothing.
        await this.reviewInvitations.enqueue(tx, id, now);

        return enqueueJobCompleted(tx, currentRoundId);
      },
      { label: 'serviceRequests.complete' },
    );

    this.reviewInvitations.deliverSoon();
    await this.criticalMail.deliverNow(notices);

    return this.getLifecycleProjection(id);
  }

  /**
   * Cancels a request that has not finished yet (PR #118 cancellation contract).
   *
   * Who:
   * - the owning customer, until an offer is accepted — a matched request is
   *   refused with 409 REQUEST_MATCHED_NOT_CANCELLABLE_BY_CUSTOMER;
   * - an operator holding REQUESTS_CANCEL (the guard checks it; this method
   *   checks it again) or a SUPER_ADMIN, a matched request included.
   *
   * What, in one Serializable transaction:
   * - the request moves to CANCELLED through a write conditional on the exact
   *   status and match this transaction read (for a customer: on there being
   *   no match), so an acceptance and a cancel racing each other cannot both
   *   win — the loser matches nothing, or loses the serialization check and is
   *   replayed against the winner's state, and gets a 409 with nothing written;
   * - the vitrin lead closes;
   * - the accepted offer, if any, moves to CANCELLED (its `acceptedAt` stays as
   *   the record of the acceptance, `matchedOfferId` stays as the record of the
   *   match) and its spent credit comes back unless `winnerRefund` is
   *   WITHHOLD — which only the withhold endpoint passes;
   * - every losing offer (see {@link cancelLoserOfferRule}) is closed and/or
   *   refunded, whatever was decided for the winner;
   * - the cancellation audit row and the notices it owes.
   *
   * No refund is paid twice: each goes through `refundOfferCreditInTransaction`,
   * whose conditional update and the ledger's one-refund-per-offer index refuse
   * an offer already refunded by the unviewed worker or by hand, and an offer
   * already refunded is not a candidate in the first place.
   *
   * A winner whose first charge was refunded and which was charged again when
   * it was accepted (BUG-OFFER-REFUND-ACCEPT-001) gets that acceptance charge
   * back instead, through `refundOfferRechargeInTransaction` — the first
   * refund stays exactly as it was, and the second charge has its own
   * one-refund guard.
   */
  async cancelServiceRequest(
    id: string,
    user: AuthUser,
    options: {
      expectedMatchedOfferId?: string;
      winnerRefund?: 'REFUND' | 'WITHHOLD';
      withholdReason?: string;
    } = {},
  ) {
    const actorKind = this.cancelActorKind(user);
    const winnerRefund = options.winnerRefund ?? 'REFUND';
    const withholdReason = winnerRefund === 'WITHHOLD' ? options.withholdReason?.trim() ?? '' : null;

    if (winnerRefund === 'WITHHOLD') {
      if (actorKind !== ServiceRequestCancelActor.STAFF || !this.userHolds(user, AdminPermission.REQUESTS_CANCEL_WITHOUT_REFUND)) {
        throw new ForbiddenException('Cancelling without the winner refund needs REQUESTS_CANCEL_WITHOUT_REFUND');
      }
      if (!withholdReason || withholdReason.length < CANCEL_WITHHOLD_REASON_MIN_LENGTH) {
        throw new BadRequestException({
          statusCode: HttpStatus.BAD_REQUEST,
          error: 'Bad Request',
          code: 'CANCEL_WITHHOLD_REASON_REQUIRED',
          message: `Kredi iadesiz iptal için en az ${CANCEL_WITHHOLD_REASON_MIN_LENGTH} karakterlik gerekçe zorunludur.`,
        });
      }
    }

    const request = await this.getRequestForLifecycleAction(id, user, { allowStaff: true });
    this.assertCancellable(request, actorKind, options.expectedMatchedOfferId, winnerRefund);

    const now = new Date();

    await runSerializable(
      this.prisma,
      async (tx) => {
        // Re-read under the transaction: the checks above were a fast answer;
        // these decide.
        const current = await tx.serviceRequest.findUniqueOrThrow({
          where: { id },
          select: { status: true, matchedOfferId: true, customerId: true },
        });
        this.assertCancellable(current, actorKind, options.expectedMatchedOfferId, winnerRefund);

        const moved = await tx.serviceRequest.updateMany({
          where: { id, status: current.status, matchedOfferId: current.matchedOfferId },
          data: { status: ServiceRequestStatus.CANCELLED, cancelledAt: now },
        });
        if (moved.count !== 1) {
          throw cancelStateChangedException();
        }

        // The current round is cancelled with the request and keeps its match
        // record, exactly as the request keeps matchedOfferId. A request in
        // MATCH_REVIEW (REL-002 Faz 3) has no live round: its current round
        // FAILED, which is terminal and stays exactly as it is — and so do its
        // offers, the failed winner's included (no refund, ever).
        const { currentRoundId, currentRound } = await getCurrentRoundOrThrow(tx, id);
        const roundEnded = currentRound.status === MatchRoundStatus.FAILED;
        if (!roundEnded) {
          await transitionRoundToCancelled(tx, { roundId: currentRoundId, cancelledAt: now });
        }

        await this.showcaseLeads.closeForRequest(tx, id, ShowcaseLeadCloseReason.CUSTOMER_CANCELLED, now);

        // The current round's offers only. An earlier round is history: its
        // competitors were settled when it ended, and a cancel today must not
        // reach back and refund what that round's outcome kept (REL-002 §10).
        const acceptedOfferId = current.matchedOfferId;
        const offers = roundEnded
          ? []
          : await tx.offer.findMany({
              where: { requestId: id, matchRoundId: currentRoundId },
              orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
              select: {
                id: true,
                providerId: true,
                status: true,
                creditCost: true,
                entitlementSource: true,
                creditSpentTransactionId: true,
                creditRefundedTransactionId: true,
                creditRechargeTransactionId: true,
                creditRechargeRefundedTransactionId: true,
              },
            });

        const closedOfferIds: string[] = [];
        const refundedOfferIds: string[] = [];
        let winnerRefundDecision: CancelWinnerRefundDecision = CancelWinnerRefundDecision.NOT_MATCHED;

        for (const offer of offers) {
          const isWinner = offer.id === acceptedOfferId;
          const rule = isWinner
            ? { close: offer.status === OfferStatus.ACCEPTED, refund: winnerRefund === 'REFUND' }
            : cancelLoserOfferRule(offer);

          if (rule.close) {
            const closed = await tx.offer.updateMany({
              where: { id: offer.id, status: offer.status },
              data: { status: OfferStatus.CANCELLED, cancelledAt: now },
            });
            if (closed.count !== 1) {
              throw new ConflictException('An offer on this request changed while it was being cancelled');
            }
            closedOfferIds.push(offer.id);
          }

          const refundsFirstCharge = rule.refund && isRefundableOneTimeSpend(offer);
          const refundsRecharge = rule.refund && !refundsFirstCharge && isRefundableAcceptanceRecharge(offer);
          const refundable = refundsFirstCharge || refundsRecharge;
          if (refundsRecharge) {
            // The acceptance charge of an offer whose first charge had
            // already come back. Same reason and actor as the refund below.
            await refundOfferRechargeInTransaction(
              tx,
              {
                id: offer.id,
                providerId: offer.providerId,
                creditCost: offer.creditCost,
                creditRechargeTransactionId: offer.creditRechargeTransactionId,
              },
              REQUEST_CANCELLED_REFUND_REASON,
              { createdById: actorKind === ServiceRequestCancelActor.STAFF ? user.id : null },
            );
            refundedOfferIds.push(offer.id);
          } else if (refundsFirstCharge) {
            // In full, viewed or not: the request was called off, so nobody
            // bought the outcome the credit was spent on. Throws on any guard
            // failure, which rolls the whole cancel back.
            await refundOfferCreditInTransaction(
              tx,
              {
                id: offer.id,
                providerId: offer.providerId,
                creditCost: offer.creditCost,
                creditSpentTransactionId: offer.creditSpentTransactionId,
              },
              REQUEST_CANCELLED_REFUND_REASON,
              // The operator's id for a staff cancel; NULL for a customer's own,
              // which is nobody's discretionary decision about money.
              { enforceUnviewedPolicy: false, createdById: actorKind === ServiceRequestCancelActor.STAFF ? user.id : null },
            );
            refundedOfferIds.push(offer.id);
          }

          if (isWinner) {
            winnerRefundDecision =
              winnerRefund === 'WITHHOLD'
                ? CancelWinnerRefundDecision.WITHHELD
                : refundable
                  ? CancelWinnerRefundDecision.REFUNDED
                  : CancelWinnerRefundDecision.NOTHING_TO_REFUND;
          }
        }

        // A matched request whose accepted offer row is somehow gone still
        // records the decision it was given.
        if (acceptedOfferId && winnerRefundDecision === CancelWinnerRefundDecision.NOT_MATCHED) {
          winnerRefundDecision =
            winnerRefund === 'WITHHOLD'
              ? CancelWinnerRefundDecision.WITHHELD
              : CancelWinnerRefundDecision.NOTHING_TO_REFUND;
        }

        await recordAudit(tx, {
          entityType: RecordAuditEntity.SERVICE_REQUEST,
          entityId: id,
          action: RecordAuditAction.STATUS_CHANGED,
          changes: statusChange(current.status, ServiceRequestStatus.CANCELLED),
          actorId: user.id,
        });
        await tx.serviceRequestCancellation.create({
          data: {
            requestId: id,
            actorKind,
            actorUserId: user.id,
            previousStatus: current.status,
            acceptedOfferId,
            winnerRefundDecision,
            withholdReason: winnerRefundDecision === CancelWinnerRefundDecision.WITHHELD ? withholdReason : null,
            closedOfferIds,
            refundedOfferIds,
          },
        });

        await enqueueRequestCancellationNotices(tx, id);
      },
      { label: 'serviceRequests.cancel' },
    );

    this.cancellationNotices.deliverSoon();

    return this.getLifecycleProjection(id);
  }

  private cancelActorKind(user: AuthUser): ServiceRequestCancelActor {
    if (user.role === UserRole.CUSTOMER) {
      return ServiceRequestCancelActor.CUSTOMER;
    }
    // The guard already required REQUESTS_CANCEL of staff; asked again here so
    // the rule holds for any caller of this method, not only the route.
    if (this.userHolds(user, AdminPermission.REQUESTS_CANCEL)) {
      return ServiceRequestCancelActor.STAFF;
    }
    throw new ForbiddenException('Service request access denied');
  }

  private userHolds(user: AuthUser, permission: AdminPermission): boolean {
    return hasPermission({ role: user.role, permissions: user.permissions ?? [] }, [permission]);
  }

  /** The rules a cancel is checked against, before and inside the transaction. */
  private assertCancellable(
    request: { status: ServiceRequestStatus; matchedOfferId: string | null },
    actorKind: ServiceRequestCancelActor,
    expectedMatchedOfferId: string | undefined,
    winnerRefund: 'REFUND' | 'WITHHOLD',
  ) {
    if (terminalStatuses.has(request.status)) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'REQUEST_NOT_CANCELLABLE',
        message: 'Kapanmış talep iptal edilemez.',
      });
    }
    const matched = request.matchedOfferId !== null || request.status === ServiceRequestStatus.MATCHED;
    if (actorKind === ServiceRequestCancelActor.CUSTOMER && matched) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'REQUEST_MATCHED_NOT_CANCELLABLE_BY_CUSTOMER',
        message: 'Bir teklif kabul edildiği için talep artık müşteri tarafından iptal edilemez.',
      });
    }
    if (expectedMatchedOfferId !== undefined && (request.matchedOfferId ?? '') !== expectedMatchedOfferId) {
      throw cancelStateChangedException();
    }
    if (winnerRefund === 'WITHHOLD' && !request.matchedOfferId) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: 'REQUEST_NOT_MATCHED',
        message: 'Eşleşmemiş talepte kazanan teklif yoktur; iadesiz iptal uygulanmaz.',
      });
    }
  }

  private async getRequestForLifecycleAction(id: string, user: AuthUser, options: { allowStaff?: boolean } = {}) {
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id },
      select: { id: true, status: true, customerId: true, matchedOfferId: true },
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    if (user.role === UserRole.SUPER_ADMIN) {
      return request;
    }

    // Cancel only: an operator whose REQUESTS_CANCEL the guard and
    // cancelActorKind have both checked. Completing stays SUPER_ADMIN's.
    if (options.allowStaff && user.role === UserRole.ADMIN) {
      return request;
    }

    // Anything that is not the owning customer — providers included — is told
    // the request does not exist rather than that it exists but is off limits.
    if (user.role !== UserRole.CUSTOMER || !request.customerId || request.customerId !== user.id) {
      throw new ForbiddenException('Service request access denied');
    }

    return request;
  }

  private async getLifecycleProjection(id: string) {
    const request = await this.prisma.serviceRequest.findUniqueOrThrow({
      where: { id },
      include: {
        category: {
          select: { id: true, name: true, slug: true },
        },
        answers: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    return withQualityLabel(request);
  }

  /**
   * The admin's "recalculate" — the same calculator, over the same form, as
   * creation. Nothing about a request's content changes after it is created,
   * so on a current row this reproduces the stored score unless the
   * category's form changed since; that drift is the point of the button.
   *
   * A row written by the original model is refused: moving one is the
   * backfill's decision (QUALITY-SCORE-001), made for every row at once with
   * a manifest and a way back, not one click at a time from a detail screen.
   */
  async recalculateQuality(id: string) {
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id },
      include: storedRequestQualityInclude,
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    if (request.qualityScoreVersion < QUALITY_SCORE_VERSION) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: QUALITY_SCORE_BACKFILL_PENDING_CODE,
        message:
          'Bu talebin kalite puanı eski modelle hesaplandı. Eski kayıtlar yalnız toplu geçişle yeni modele taşınır.',
      });
    }

    const quality = scoreStoredRequest(request);

    const updated = await this.prisma.serviceRequest.update({
      where: { id },
      data: {
        qualityScore: quality.score,
        qualityScoreBreakdown: quality.breakdown,
        qualityScoreVersion: quality.version,
      },
      include: {
        category: {
          select: { id: true, name: true, slug: true },
        },
        answers: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    return withQualityLabel(updated);
  }

  private async ensureRequestExists(id: string) {
    const request = await this.prisma.serviceRequest.findUnique({
      where: { id },
      select: { id: true, status: true, phoneVerifiedAt: true, showcaseLeadId: true },
    });

    if (!request) {
      throw new NotFoundException('Service request not found');
    }

    return request;
  }

  /**
   * Runs a notification and swallows whatever it throws.
   *
   * Every caller is past its commit point, so the only thing an escaping error
   * could do is turn a completed action into a failed response. The service it
   * calls already records failures in NotificationLog; this is the last guard
   * against a bug in the composing code rather than in the transport.
   */
  private async notify(run: () => Promise<unknown>, requestId: string) {
    try {
      await run();
    } catch (error) {
      this.logger.error(
        `Failed to send a notification for request ${requestId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}

/**
 * What the customer's own screens read about a request — the list and the
 * single-request read share it, so they cannot drift apart.
 */
const customerRequestSelect = {
  /*
   * The columns, by name (G-10 / PR-A): an allowlist, not a denylist. A column
   * added to ServiceRequest later is not on the customer's screen until
   * somebody puts it here on purpose. The three quality columns and
   * `directShowcaseProviderId` are read only to be turned into the customer's
   * view of them (`toCustomerServiceRequest` never copies them out).
   */
  id: true,
  requestNumber: true,
  status: true,
  customerName: true,
  customerPhone: true,
  customerEmail: true,
  city: true,
  district: true,
  neighborhood: true,
  addressNote: true,
  budgetMin: true,
  budgetMax: true,
  preferredDate: true,
  preferredDateEnd: true,
  urgency: true,
  description: true,
  deliveryMode: true,
  phoneVerifiedAt: true,
  approvedAt: true,
  moderatedAt: true,
  expiredAt: true,
  completedAt: true,
  cancelledAt: true,
  matchedAt: true,
  submittedAt: true,
  qualityScore: true,
  qualityScoreVersion: true,
  qualityScoreBreakdown: true,
  directShowcaseProviderId: true,
  // D3: read only to be turned into the standard reason, never copied out.
  rejectionCode: true,
  category: {
    // SEO-004: the packaged illustration's key, which no longer follows the slug.
    select: { id: true, name: true, slug: true, illustrationKey: true },
  },
  _count: {
    // The customer's own count is of offers they can still act on. An
    // offer its provider withdrew is no longer one of them, and counting
    // it would promise a choice that is not there. The admin listing above
    // keeps the unfiltered total on purpose. PROVIDER-STATUS-001: neither is
    // a live offer whose provider is not approved — the list hides it, so
    // the count does too.
    select: { offers: { where: { status: { not: OfferStatus.WITHDRAWN }, AND: [customerVisibleOfferWhere()] } } },
  },
  /*
   * The vitrin lead, when the request came from a card.
   *
   * On the customer's own list rather than behind a second endpoint,
   * because the decision it carries has to be *findable*: the fallback
   * question is mailed once and never chased, so a customer who deleted
   * the message needs to meet it again where they already look.
   *
   * Narrow on purpose. The customer is told which business they wrote to,
   * what they were promised and where the lead stands — and nothing about
   * the placement: not its id, not what it cost, not when it ends.
   */
  showcaseLeadSource: {
    select: {
      id: true,
      status: true,
      urgencyBucket: true,
      slaHoursSnapshot: true,
      slaDueAt: true,
      breachedAt: true,
      fallbackAskedAt: true,
      fallbackDecision: true,
      fallbackDecidedAt: true,
      releasedAt: true,
      closedAt: true,
      closeReason: true,
      createdAt: true,
      kindSnapshot: true,
      listedPriceSnapshot: true,
      cardVersion: { select: { title: true } },
      provider: { select: { id: true, businessName: true } },
    },
  },
  /*
   * The customer's own review of the matched provider — enough to show
   * "you rated this 4" or "your review was removed" on the row, and no
   * more. The comment lives on the review screen, not here. A list
   * relation on the schema, but the unique index on `offerId` plus a
   * single matched offer means at most one row per request in practice.
   */
  reviews: {
    take: 1,
    orderBy: { createdAt: 'asc' },
    select: { id: true, rating: true, removedAt: true },
  },
} satisfies Prisma.ServiceRequestSelect;

type CustomerRequestRow = Prisma.ServiceRequestGetPayload<{
  select: typeof customerRequestSelect;
}>;

/**
 * The single-request read adds what the customer wrote into the form: their
 * answers, in the order they were given, each with the option's label so the
 * screen can print "Salon tipi" rather than the key `salon`. The list never
 * carries them — a row on the board has no use for a dozen answers.
 */
const customerRequestDetailSelect = {
  ...customerRequestSelect,
  // Read for the reach state (G-10) and never copied out: the category is
  // already on the row by name, and round ids stay off the row (the matching
  // view names the rounds the customer may refer to).
  categoryId: true,
  currentRound: { select: { id: true, roundNumber: true, status: true } },
  answers: {
    orderBy: { createdAt: 'asc' },
    select: {
      questionKey: true,
      questionLabel: true,
      questionType: true,
      value: true,
      question: { select: { options: true } },
    },
  },
} satisfies Prisma.ServiceRequestSelect;

type CustomerAnswerRow = Prisma.ServiceRequestGetPayload<{
  select: typeof customerRequestDetailSelect;
}>['answers'][number];

function toCustomerAnswer({ question, ...answer }: CustomerAnswerRow) {
  return {
    questionKey: answer.questionKey,
    questionLabel: answer.questionLabel,
    questionType: answer.questionType,
    value: answer.value,
    displayValue: answerDisplayValue(answer.value, question.options),
  };
}

/**
 * The answer as words. A SELECT / MULTI_SELECT answer is an option key (or a
 * list of them); the label is looked up on the question's current options and
 * the key itself is the fallback for an option that has since been removed —
 * the customer did choose it, and a blank would say they chose nothing.
 */
function answerDisplayValue(value: unknown, options: unknown): string {
  const labels = new Map<string, string>(
    Array.isArray(options)
      ? (options as QuestionOption[])
          .filter((option) => option && typeof option.key === 'string')
          .map((option) => [option.key, typeof option.label === 'string' ? option.label : option.key])
      : [],
  );
  const word = (item: unknown) =>
    typeof item === 'string' ? (labels.get(item) ?? item) : String(item);

  if (Array.isArray(value)) return value.map(word).join(', ');
  if (typeof value === 'boolean') return value ? 'Evet' : 'Hayır';
  if (value === null || value === undefined) return '';
  return word(value);
}

/**
 * The customer's view of a request's quality (QUALITY-SCORE-001): the label
 * and what they could add — never the number, the model version or the
 * breakdown, which are the business's and the operator's to read.
 */
export function customerQualityView(request: {
  qualityScore: number;
  qualityScoreVersion: number;
  qualityScoreBreakdown: unknown;
}) {
  return { qualityLabel: requestQualityLabel(request), qualityTips: qualityTips(request) };
}

/**
 * What the public create endpoint answers, key by key. The caller may be a
 * guest, so the row itself never goes out: not its account id, not the contact
 * details it was stored with, not a column added later. The form reads `id`
 * and `status`; the number is the reference to quote, and the quality view is
 * what the customer may improve.
 */
export function toCreatedServiceRequestResponse(request: {
  id: string;
  requestNumber: string | null;
  status: ServiceRequestStatus;
  qualityScore: number;
  qualityScoreVersion: number;
  qualityScoreBreakdown: unknown;
}) {
  return {
    id: request.id,
    requestNumber: request.requestNumber,
    status: request.status,
    ...customerQualityView(request),
  };
}

/**
 * The customer's row. `moderationNote` is dropped on the way out — it is what
 * an operator wrote for other operators — and the quality columns are replaced
 * by the customer's view of them (see customerQualityView).
 */
function toCustomerServiceRequest(request: CustomerRequestRow) {
  const { showcaseLeadSource, reviews, qualityScore, qualityScoreVersion, qualityScoreBreakdown } = request;
  return {
    // Every key by name, the same allowlist as the select above.
    id: request.id,
    requestNumber: request.requestNumber,
    status: request.status,
    customerName: request.customerName,
    customerPhone: request.customerPhone,
    customerEmail: request.customerEmail,
    city: request.city,
    district: request.district,
    neighborhood: request.neighborhood,
    addressNote: request.addressNote,
    budgetMin: request.budgetMin,
    budgetMax: request.budgetMax,
    preferredDate: request.preferredDate,
    preferredDateEnd: request.preferredDateEnd,
    urgency: request.urgency,
    description: request.description,
    deliveryMode: request.deliveryMode,
    phoneVerifiedAt: request.phoneVerifiedAt,
    approvedAt: request.approvedAt,
    moderatedAt: request.moderatedAt,
    rejection:
      request.status === ServiceRequestStatus.REJECTED ? publicRejection('request', request.rejectionCode) : null,
    expiredAt: request.expiredAt,
    completedAt: request.completedAt,
    cancelledAt: request.cancelledAt,
    matchedAt: request.matchedAt,
    submittedAt: request.submittedAt,
    category: request.category,
    ...customerQualityView({ qualityScore, qualityScoreVersion, qualityScoreBreakdown }),
    offersCount: request._count.offers,
    awaitingPhoneVerification: isAwaitingPhoneVerification(request),
    review: reviews[0] ?? null,
    showcaseLead: showcaseLeadSource
      ? {
          id: showcaseLeadSource.id,
          status: showcaseLeadSource.status,
          urgencyBucket: showcaseLeadSource.urgencyBucket,
          slaHours: showcaseLeadSource.slaHoursSnapshot,
          slaDueAt: showcaseLeadSource.slaDueAt,
          breachedAt: showcaseLeadSource.breachedAt,
          fallbackAskedAt: showcaseLeadSource.fallbackAskedAt,
          fallbackDecision: showcaseLeadSource.fallbackDecision,
          fallbackDecidedAt: showcaseLeadSource.fallbackDecidedAt,
          releasedAt: showcaseLeadSource.releasedAt,
          closedAt: showcaseLeadSource.closedAt,
          closeReason: showcaseLeadSource.closeReason,
          createdAt: showcaseLeadSource.createdAt,
          cardTitle: showcaseLeadSource.cardVersion.title,
          kind: showcaseLeadSource.kindSnapshot,
          // Absent rather than null on a promotion card, exactly as the feed
          // does it: a client cannot render a price it was never given.
          ...(showcaseLeadSource.kindSnapshot === 'SERVICE'
            ? { listedServicePriceAmount: showcaseLeadSource.listedPriceSnapshot }
            : {}),
          provider: showcaseLeadSource.provider,
        }
      : null,
  };
}

/**
 * Whether the one thing this request waits for is the customer's own proof
 * of their telephone number.
 *
 * `SUBMITTED` alone does not say that: an operator's queue, a switch that
 * flipped after the request was born, and this wait all look the same in the
 * status column. This is the owner's explicit signal, and it is true only
 * while every clause holds — the gate is on, the number is unproven, nothing
 * has moved the request yet, and it is a marketplace request (a vitrin lead
 * proves its number before it exists and is published by its own flow). It
 * does not read the instant-publish switch: with the gate on an operator
 * cannot approve an unproven request either, so the wait is real in both
 * modes. Only the customer projection carries it; nothing public or
 * provider-facing does.
 */
function isAwaitingPhoneVerification(request: {
  status: ServiceRequestStatus;
  phoneVerifiedAt: Date | null;
  directShowcaseProviderId: string | null;
}): boolean {
  return (
    isPhoneVerificationRequired() &&
    request.phoneVerifiedAt === null &&
    request.status === ServiceRequestStatus.SUBMITTED &&
    request.directShowcaseProviderId === null
  );
}

/**
 * Whether the owning account's own proof of its number covers this request.
 *
 * Four clauses, each closing a door. The caller is a signed-in customer (a
 * guest has no account to have proven anything; an admin posting on the
 * public form is a visitor here). The request is on the account's contact,
 * not an alternate person's — an alternate contact is a fact about the
 * request, never about the account, so the account's proof says nothing about
 * it. The account holds a proof. And the number the request is stored with is
 * the account's number, compared in E.164 on both sides, read under the
 * caller's transaction so a number changed a moment ago — whose proof went
 * with it — cannot lend that proof here.
 */
async function accountProofCoversRequest(
  tx: Prisma.TransactionClient,
  user: AuthUser | null,
  dto: CreateServiceRequestDto,
  customerPhone: string,
): Promise<boolean> {
  if (!user || user.role !== UserRole.CUSTOMER || dto.useAlternateContact === true) {
    return false;
  }

  const account = await tx.user.findUnique({
    where: { id: user.id },
    select: { phone: true, phoneVerifiedAt: true },
  });

  if (!account?.phone || account.phoneVerifiedAt === null) {
    return false;
  }

  try {
    return normalizePhoneNumber(account.phone) === normalizePhoneNumber(customerPhone);
  } catch {
    return false;
  }
}

/**
 * Who a new request belongs to.
 *
 * A signed-in customer owns their request, whoever the contact person on it
 * is: an alternate contact is a fact about the request, never an account, so
 * nothing below runs for them and no row is created from those fields.
 *
 * Everybody else gets a fresh auto-created customer — or nothing at all. A
 * number or an address that already belongs to an account, of any kind, is a
 * refusal: the request is not hung on that account and no second account is
 * opened beside it. The identity gate in front of the forms sends the owner to
 * sign in or activate before they get here, so this is the guarantee behind
 * that courtesy, and the unique indexes on User.phone and User.email are the
 * guarantee behind this pre-read for the race it cannot see.
 */
async function resolveCustomerForCreate(
  tx: Prisma.TransactionClient,
  data: { customerName: string; customerPhone: string; customerEmail: string },
  user: AuthUser | null,
): Promise<string> {
  if (user && user.role === UserRole.CUSTOMER) {
    return user.id;
  }

  // Stored in E.164 and nothing else — the request's own column already holds
  // it in that form (see normalizePhone), so this is the same value.
  const phone = canonicalAccountPhone(data.customerPhone);
  const email = data.customerEmail;

  const [byPhone, byEmail] = await Promise.all([
    findAccountByPhone(tx, phone),
    tx.user.findUnique({ where: { email }, select: { id: true } }),
  ]);

  if (byPhone || byEmail) {
    throw customerIdentityConflictException();
  }

  try {
    const created = await tx.user.create({
      data: {
        role: UserRole.CUSTOMER,
        name: data.customerName,
        phone,
        email,
        isActive: true,
        passwordHash: null,
        customerOrigin: CustomerOrigin.AUTO_CREATED_REQUEST,
      },
      select: { id: true },
    });
    return created.id;
  } catch (error) {
    if (uniqueViolationField(error) !== null) {
      throw customerIdentityConflictException();
    }
    throw error;
  }
}

/**
 * What the request should record about the contact-sharing disclosure.
 *
 * Creation *records* an acceptance; it no longer *demands* one. The demand
 * moved to the moment it is about — accepting an offer, which is the act that
 * opens the two parties' details to each other (see
 * OffersService.acceptRequestOffer). Asking at creation was both too early and
 * too coarse: too early because nothing is shared by submitting a request, and
 * too coarse because a customer who accepted months ago, before the wording
 * changed, would have their accept refused with nowhere to re-confirm.
 *
 * Requests created before this — and every guest request submitted by a form
 * that never showed the box — therefore stay acceptable: their customer is
 * asked at the accept screen instead, which is where the answer matters.
 *
 * The stored version always comes from configuration, never from the client.
 */
function resolveContactDisclosure(dto: CreateServiceRequestDto) {
  const config = readContactSharingConfig();
  if (!config.enabled || dto.contactDisclosureAccepted !== true) {
    return {};
  }

  const shown = dto.contactDisclosureVersion?.trim().toLowerCase();
  if (shown && shown !== config.disclosureVersion) {
    throw new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      error: 'Conflict',
      code: CONTACT_DISCLOSURE_REQUIRED_CODE,
      message: 'Bilgilendirme metni güncellendi. Lütfen sayfayı yenileyip tekrar onaylayın.',
    });
  }

  return {
    contactDisclosureVersion: config.disclosureVersion,
    contactDisclosureAcceptedAt: new Date(),
  };
}

function withQualityLabel<
  T extends { qualityScore: number; qualityScoreVersion: number; qualityScoreBreakdown: unknown },
>(request: T): T & { qualityLabel: QualityLabel } {
  return {
    ...request,
    qualityLabel: requestQualityLabel(request),
  };
}

/**
 * The router steps, in the shape an answer row takes.
 *
 * `value` is the option key, exactly as a SELECT answer to that question would
 * be — so a routed request's answers read like any other request's, and nothing
 * downstream needs to know a router was involved.
 */
function routerAnswerRows(
  routerAnswers: RoutingResolution['routerAnswers'],
): ValidatedAnswer[] {
  return routerAnswers.map((answer) => ({
    questionId: answer.questionId,
    questionKey: answer.questionKey,
    questionLabel: answer.questionLabel,
    questionType: answer.questionType,
    value: answer.value,
  }));
}

/**
 * Validates the submitted answers against the category's question set — and,
 * just as importantly, against which of those questions were actually on
 * screen.
 *
 * Three refusals live here, and each is a rule the client cannot be trusted
 * with:
 *
 *  - an answer for a question this category does not have;
 *  - an answer for a question whose visibility condition does not hold, so it
 *    was never shown and can carry no meaning;
 *  - an answer for a system-bound question, whose value belongs in the request
 *    column and must never be written a second time into an answer row.
 *
 * Visibility is re-derived here from the stored rules rather than taken from
 * the payload. The browser evaluates the same rules to decide what to render,
 * but a client that hid a condition, or invented one, changes nothing.
 */
function validateAnswers(
  questions: QuestionForValidation[],
  rawAnswers: CreateServiceRequestAnswerDto[],
  requestValues: SystemFieldRequestValues,
  deliveryMode: RequestDeliveryMode,
): ValidatedAnswer[] {
  const questionsByKey = new Map(questions.map((question) => [question.key, question]));
  const answersByKey = new Map<string, unknown>();

  for (const answer of rawAnswers) {
    const questionKey = normalizeRequiredString(answer.questionKey, 'Question key');
    const question = questionsByKey.get(questionKey);

    if (!question) {
      throw new BadRequestException('Bu hizmetin soruları siz formu doldururken değişti. Sayfayı yenileyip tekrar deneyin.');
    }

    if (answersByKey.has(questionKey)) {
      throw new BadRequestException(`Duplicate answer for questionKey: ${questionKey}`);
    }

    if (question.systemField) {
      throw new BadRequestException(
        `${questionKey} sorusu talebin ${systemFieldLabel(question.systemField)} alanına bağlı; ` +
          'cevap olarak gönderilemez.',
      );
    }

    answersByKey.set(questionKey, answer.value);
  }

  const answersByQuestionId = new Map<string, unknown>(
    questions
      .filter((question) => answersByKey.has(question.key))
      .map((question) => [question.id, answersByKey.get(question.key)]),
  );

  const visibleIds = resolveVisibleQuestionIds(questions, answersByQuestionId);

  const validatedAnswers: ValidatedAnswer[] = [];

  for (const question of questions) {
    const visible = visibleIds.has(question.id);
    const rawValue = answersByKey.get(question.key);
    const hasValue = hasSubmittedValue(question.type, rawValue);

    if (!visible) {
      if (answersByKey.has(question.key)) {
        throw new BadRequestException(
          `${question.key} sorusu bu cevaplarla görünmüyor; yanıtlanamaz.`,
        );
      }

      continue;
    }

    // A bound question does not produce a row. Being required means the
    // built-in field it names has to carry a value — that is the only thing it
    // checks, and the value itself stays where it already is.
    if (question.systemField) {
      // MATCH-001: a required ADDRESS asks for the place the work happens. A
      // REMOTE job happens nowhere in particular, so the requirement does not
      // apply — the customer's city and district are still on the request.
      const addressNotNeeded =
        question.systemField === ServiceRequestQuestionSystemField.ADDRESS &&
        deliveryMode === RequestDeliveryMode.REMOTE;
      if (
        question.isRequired &&
        !addressNotNeeded &&
        !hasSystemFieldValue(question.systemField, requestValues)
      ) {
        throw new BadRequestException(
          `${question.label} zorunlu: talebin ${systemFieldLabel(question.systemField)} alanı doldurulmalı.`,
        );
      }

      continue;
    }

    if (question.isRequired && !hasValue) {
      throw new BadRequestException(`“${question.label}” sorusunu yanıtlayın.`);
    }

    if (!hasValue) {
      continue;
    }

    validatedAnswers.push({
      questionId: question.id,
      questionKey: question.key,
      questionLabel: question.label,
      questionType: question.type,
      value: validateAnswerValue(question, rawValue),
    });
  }

  return validatedAnswers;
}

function validateAnswerValue(question: ServiceRequestQuestion, value: unknown): Prisma.InputJsonValue {
  switch (question.type) {
    case ServiceRequestQuestionType.TEXT:
    case ServiceRequestQuestionType.TEXTAREA: {
      const text = normalizeRequiredString(value, question.label);
      assertNoContactDetails(`answers.${question.key}`, text);
      return text;
    }
    case ServiceRequestQuestionType.SELECT:
      return validateSelectValue(question, value);
    case ServiceRequestQuestionType.MULTI_SELECT:
      return validateMultiSelectValue(question, value);
    case ServiceRequestQuestionType.NUMBER:
      return validateNumberValue(question, value);
    case ServiceRequestQuestionType.BOOLEAN:
      return validateBooleanValue(question, value);
    case ServiceRequestQuestionType.DATE:
      return validateDateValue(question, value);
    case ServiceRequestQuestionType.IMAGE:
      return normalizeRequiredString(value, question.label);
  }
}

function validateSelectValue(question: ServiceRequestQuestion, value: unknown) {
  if (typeof value !== 'string') {
    throw new BadRequestException(`${question.key} must be a select option key`);
  }

  const optionKeys = getOptionKeys(question);
  if (!optionKeys.has(value)) {
    throw new BadRequestException(`“${question.label}” için listedeki seçeneklerden birini seçin.`);
  }

  return value;
}

function validateMultiSelectValue(question: ServiceRequestQuestion, value: unknown) {
  if (!Array.isArray(value)) {
    throw new BadRequestException(`${question.key} must be an array of option keys`);
  }

  const optionKeys = getOptionKeys(question);
  const values = value.map((item) => {
    if (typeof item !== 'string' || !optionKeys.has(item)) {
      throw new BadRequestException(`“${question.label}” için listedeki seçeneklerden birini seçin.`);
    }

    return item;
  });

  return values;
}

function validateNumberValue(question: ServiceRequestQuestion, value: unknown) {
  const numberValue = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;

  if (!Number.isFinite(numberValue)) {
    throw new BadRequestException(`“${question.label}” sorusuna sayı girin.`);
  }

  return numberValue;
}

function validateBooleanValue(question: ServiceRequestQuestion, value: unknown) {
  if (typeof value !== 'boolean') {
    throw new BadRequestException(`${question.key} must be boolean`);
  }

  return value;
}

function validateDateValue(question: ServiceRequestQuestion, value: unknown) {
  if (typeof value !== 'string') {
    throw new BadRequestException(`${question.key} must be a date string`);
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`“${question.label}” için geçerli bir tarih girin.`);
  }

  return value;
}

function getOptionKeys(question: ServiceRequestQuestion) {
  if (!Array.isArray(question.options)) {
    throw new BadRequestException(`${question.key} has no configured options`);
  }

  const options = question.options as QuestionOption[];
  return new Set(options.map((option) => option.key));
}

function hasSubmittedValue(type: ServiceRequestQuestionType, value: unknown) {
  if (value === undefined || value === null) {
    return false;
  }

  if (typeof value === 'string') {
    return value.trim().length > 0;
  }

  if (type === ServiceRequestQuestionType.MULTI_SELECT && Array.isArray(value)) {
    return value.length > 0;
  }

  return true;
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
 * The contact number a new request is stored with: canonical E.164, through
 * the platform's one canonicaliser (CONTACT-PHONE-DATA-HYGIENE-001).
 *
 * `ServiceRequest.customerPhone` is a snapshot — written once here and never
 * updated — so rows from before this change keep the digits-only spelling they
 * were written with. Every reader either canonicalises on read (phone proof,
 * the vitrin) or matches every spelling (the per-phone budget below, through
 * `equivalentPhoneSpellings`); none of them needs the old rows rewritten.
 */
function normalizePhone(value: unknown) {
  return canonicalAccountPhone(normalizeRequiredString(value, 'Customer phone'));
}

function normalizeRequiredEmail(value: unknown) {
  return normalizeRequiredString(value, 'Customer email').toLowerCase();
}

// Monetary amounts are stored in minor units (e.g. kuruş for TRY). When a customer
// supplies a budget, it must represent at least one whole currency unit (>= 100 minor
// units). null/undefined means "no preference" and is preserved as-is.
function normalizeOptionalPriceMinor(value: number | null | undefined, fieldName: string) {
  if (value === undefined || value === null) {
    return null;
  }

  if (!Number.isInteger(value) || value < 100) {
    throw new BadRequestException(
      `${fieldName} must be a positive integer in minor units (kuruş) and at least 100 (1,00).`,
    );
  }

  return value;
}

// A budget is a range, so the two ends have to be in that order. Equal ends are
// a range too — a customer with an exact figure gives the same number twice —
// but a minimum above the maximum describes nothing a provider could quote
// against, and would silently skew every budget-based comparison downstream.
// Either end may still be absent: "at least this much", "at most this much" and
// "no preference" are all valid.
function normalizeBudgetRange(
  min: number | null | undefined,
  max: number | null | undefined,
) {
  const budgetMin = normalizeOptionalPriceMinor(min, 'Budget minimum');
  const budgetMax = normalizeOptionalPriceMinor(max, 'Budget maximum');

  if (budgetMin !== null && budgetMax !== null && budgetMin > budgetMax) {
    throw new BadRequestException(
      'En düşük bütçe en yüksek bütçeden büyük olamaz.',
    );
  }

  return { budgetMin, budgetMax };
}

/** M-06: "already done" and "cannot be done" are different answers to the same click. */
function notCompletableException(status: ServiceRequestStatus | null) {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: status === ServiceRequestStatus.COMPLETED ? 'REQUEST_ALREADY_COMPLETED' : 'REQUEST_NOT_COMPLETABLE',
    message: 'Only a matched request can be completed',
  });
}
