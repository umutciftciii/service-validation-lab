import type { CategoryDeliveryModel, ContactMessageTopic, RequestDeliveryMode, ServiceAreaScope } from '@taktic/shared';
import { urgencyLabel as sharedUrgencyLabel } from '@taktic/shared';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
// Re-exported by the `export *` further down; imported by name as well
// because a re-export does not put the names in this module's own scope.
import type { ReviewModerationAction, ReviewReportReason, ReviewReportResolution } from './reviews';
import type { BusinessRegistrationView } from './business-registration';
import type {
  ApplyCutoverBody,
  ApplyRevertBody,
  CreateRecipientBody,
  DeleteRecipientBody,
  PauseRecipientBody,
  RecipientAuditEntry,
  RecipientReveal,
  RecipientTestResult,
  RecipientView,
  ReplaceRecipientAddressBody,
  ResumeRecipientBody,
  RehashResult,
  RewrapResult,
  RoutingPreview,
  RoutingState,
  UpdateRecipientBody,
} from './ops-alert-recipients';

const apiUrl = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export const CATEGORY_ICON_KEYS = [
  'snowflake',
  'flame',
  'bolt',
  'drop',
  'brush',
  'sparkles',
  'truck',
  'box',
  'wrench',
  'tool',
  'book',
] as const;

export type CategoryIconKey = (typeof CATEGORY_ICON_KEYS)[number];

/**
 * What a category is in the tree.
 *
 * GROUP is navigation: it holds children and nothing else. LEAF is a service —
 * the only kind a request, an offer or a provider's service list may point at.
 * ROUTER is an entry point whose single question sends the customer on to the
 * leaf they actually meant.
 */
export type CategoryKind = 'GROUP' | 'LEAF' | 'ROUTER';

/**
 * Operational readiness, which is not the same thing as visibility.
 *
 * DRAFT is visible here and nowhere else. ACTIVE is public and matchable.
 * INACTIVE is closed to new requests and new provider selections while
 * everything already recorded stays readable.
 */
export type CategoryStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE';

/**
 * How far an unreleased service has got towards being one.
 *
 * Derived by the API on every read from the category, its approved-provider
 * count and its price — never stored, so it cannot go stale. `null` for groups,
 * routers and closed categories, which the question does not apply to.
 */
export type CategorySupplyStatus = 'EMPTY' | 'SUPPLY_READY' | 'LAUNCH_READY' | 'LIVE';

export type Category = {
  id: string;
  parentId: string | null;
  parent?: { id: string; name: string; slug: string } | null;
  kind: CategoryKind;
  status: CategoryStatus;
  name: string;
  slug: string;
  description: string | null;
  imageUrl: string | null;
  coverImageUrl: string | null;
  iconKey: CategoryIconKey | string | null;
  isActive: boolean;
  sortOrder: number;
  /**
   * Credits a provider spends per offer in this category. `null` means the price
   * has never been set — such a category cannot receive offers and is flagged in
   * the admin list.
   */
  offerCreditCost: number | null;
  /**
   * Whether providers may sign themselves up for this service. Only editable on
   * a draft: a live service is always open, and the API refuses a write that
   * says otherwise.
   */
  providerEnrollmentOpen: boolean;
  /** Whether this category may be sold inside a CATEGORY_UNLIMITED package. */
  unlimitedPackageEligible: boolean;
  /**
   * MATCH-001: how this service is delivered — on site, remotely, or the
   * customer's choice. Read when a request is created and copied onto it
   * (`ServiceRequest.deliveryMode`); changing it never moves an open request.
   * Only a service (LEAF) receives requests, so on a group or router it is
   * stored but unused.
   */
  deliveryModel: CategoryDeliveryModel;
  /** Present on the operator view only. See CategorySupplyStatus. */
  supplyStatus?: CategorySupplyStatus | null;
  _count?: {
    questions: number;
    children?: number;
    /**
     * Approved providers attached to this category — never pending or suspended
     * ones, which cannot be shown a request. Zero means a released category
     * would publish requests nobody can answer, which is why the release
     * readiness rules treat it as a blocker.
     */
    providers?: number;
    /**
     * Provider application invitations for this category that are still usable
     * — not spent, not withdrawn, not expired.
     *
     * Deliberately **not** a readiness criterion. It says somebody has been
     * approached about this service, which is progress towards supply and not
     * supply: a draft with three live invitations and no approved provider is
     * exactly as unready as one with none. {@link releaseBlockers} never reads
     * it, and the screens that show it say so in as many words.
     */
    providerInvites?: number;
  };
  questions?: Question[];
  /** The row's own instants; sent by every category read (Faz 3F.1 reads them). */
  createdAt?: string;
  updatedAt?: string;
};

/**
 * The company's public details, as an operator maintains them.
 *
 * Deliberately narrow. Nothing about the e-mail transport reaches this type —
 * no key, no sender address, no provider name — because the endpoint behind it
 * does not return any, and an admin screen that could read a credential would
 * be a way to take one with an admin session rather than a shell.
 */
export type CompanySettingsIssue =
  | 'NOT_CONFIGURED'
  | 'LEGAL_NAME_MISSING'
  | 'SUPPORT_EMAIL_MISSING'
  | 'SUPPORT_EMAIL_NOT_DELIVERABLE';

export type CompanySettings = {
  configured: boolean;
  legalName: string | null;
  supportEmail: string | null;
  postalAddress: string | null;
  updatedAt: string | null;
  updatedBy: { id: string; name: string | null } | null;
  /** Why the footer cannot be published yet. Empty means it can. */
  issues: CompanySettingsIssue[];
};

/** What each issue means, in the words the operator has to act on. */
export const COMPANY_SETTINGS_ISSUE_LABELS: Record<CompanySettingsIssue, string> = {
  NOT_CONFIGURED:
    'Şirket bilgileri hiç kaydedilmemiş. Gerçek e-posta taşıyıcısı açıkken tasarımlı e-postalar gönderilmez.',
  LEGAL_NAME_MISSING: 'Yasal unvan eksik veya yalnızca ürün adını içeriyor.',
  SUPPORT_EMAIL_MISSING: 'Destek e-postası eksik.',
  SUPPORT_EMAIL_NOT_DELIVERABLE:
    'Destek e-postası örnek/ayrılmış bir alan adında; bu adrese e-posta ulaşamaz.',
};

export type QuestionType =
  | 'TEXT'
  | 'TEXTAREA'
  | 'SELECT'
  | 'MULTI_SELECT'
  | 'NUMBER'
  | 'BOOLEAN'
  | 'DATE'
  | 'IMAGE';

export type QuestionOption = {
  key: string;
  label: string;
};

/**
 * The request column a question is bound to instead of an answer row.
 *
 * A bound question does not add a field to the form: it labels one the request
 * already has and can make it mandatory for this category. Nothing is stored
 * twice, so the address provider matching reads is the address the customer
 * typed — not a copy that can drift from it.
 */
export type QuestionSystemField = 'ADDRESS' | 'BUDGET' | 'DESCRIPTION' | 'PREFERRED_DATE';

/**
 * How a condition compares the expected answers against what the customer
 * chose.
 *
 * ANY — at least one of them. ALL — every one of them. The two differ only when
 * the source question lets the customer choose more than one answer, which is
 * why the API refuses ALL on any other kind of source.
 */
export type QuestionConditionMatchMode = 'ANY' | 'ALL';

/** "Show this question only when <sourceQuestionKey> answered these." */
export type QuestionCondition = {
  sourceQuestionKey: string;
  sourceQuestionLabel: string;
  expectedValues: string[];
  /** Absent means ANY — what every rule stored before the mode existed meant. */
  matchMode?: QuestionConditionMatchMode;
};

/** One option of a routing question, and the service it leads to. */
export type QuestionRouterRule = {
  optionKey: string;
  targetCategoryName: string;
  targetCategorySlug: string;
};

export type Question = {
  id: string;
  categoryId: string;
  key: string;
  label: string;
  helpText: string | null;
  type: QuestionType;
  isRequired: boolean;
  options: QuestionOption[] | null;
  systemField: QuestionSystemField | null;
  isRouter: boolean;
  conditions?: QuestionCondition[];
  routerRules?: QuestionRouterRule[];
  sortOrder: number;
  isActive: boolean;
  /**
   * The row's own instants. The API has always sent them (the question is
   * serialized whole); the category screen's "Neler oldu" reads them.
   */
  createdAt?: string;
  updatedAt?: string;
};

export type ServiceRequestStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'IN_REVIEW'
  | 'APPROVED'
  | 'MATCHED'
  | 'COMPLETED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'EXPIRED'
  /** REL-002 Faz 3: Round 3 failed; no automatic round, waiting for staff (Faz 5 acts on it). */
  | 'MATCH_REVIEW';

export type QualityLabel = 'LOW' | 'MEDIUM' | 'HIGH';

/**
 * One row of a request's quality breakdown. `points`, `max` and `passed` are
 * on every row ever written; the rest belong to the current model
 * (QUALITY-SCORE-001) and are absent on an original-model row.
 * `applicable: false` is a row that left the denominator.
 */
export type QualityBreakdownComponent = {
  points: number;
  max: number;
  passed: boolean;
  applicable?: boolean;
  meaningfulWords?: number;
  visible?: number;
  answered?: number;
  basis?: 'DATES' | 'URGENCY' | 'NONE';
  notApplicableReason?: 'REQUIRED_FIELD' | 'NO_VISIBLE_OPTIONAL_QUESTIONS';
};

export type QualityScoreBreakdown = Record<string, QualityBreakdownComponent>;

export type ServiceRequestAnswer = {
  id: string;
  questionKey: string;
  questionLabel: string;
  questionType: string;
  value: unknown;
  /** The answer in words: the option's label, not its key. */
  displayValue?: string;
  createdAt: string;
};

export type ServiceRequest = {
  id: string;
  requestNumber: string | null;
  customerId: string | null;
  status: ServiceRequestStatus;
  qualityScore: number;
  qualityLabel: QualityLabel;
  qualityScoreBreakdown: QualityScoreBreakdown | null;
  /** 1: the original model, read with its own 80/50 thresholds until the backfill moves it; 2: current. */
  qualityScoreVersion: number;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  city: string;
  district: string;
  neighborhood: string | null;
  addressNote: string | null;
  /**
   * MATCH-001: the delivery mode this request was created with — a snapshot,
   * never changed afterwards, and the one that decides whether the location
   * is used for matching. It may differ from `category.deliveryModel` when the
   * category was changed later; that is expected, and the snapshot wins.
   */
  deliveryMode: RequestDeliveryMode;
  budgetMin: number | null;
  budgetMax: number | null;
  preferredDate: string | null;
  /** Null on a legacy single date; the range's last day otherwise. */
  preferredDateEnd?: string | null;
  urgency: string | null;
  description: string | null;
  moderatedAt: string | null;
  moderationNote: string | null;
  rejectionReason: string | null;
  /** null until the customer proves control of customerPhone with a one-time code. */
  phoneVerifiedAt: string | null;
  /**
   * When moderation approved the request — the clock the 14-day expiry and the
   * day-7 reminder run on. null on requests approved before the field existed;
   * those are never touched by either scheduler.
   */
  approvedAt: string | null;
  /** When the day-7 "no offers yet" reminder was claimed. Written at most once. */
  reminderSentAt: string | null;
  matchedOfferId: string | null;
  matchedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  submittedAt: string;
  createdAt: string;
  updatedAt: string;
  /** Only on the detail read (`GET /service-requests/:id`); null until cancelled. */
  cancellation?: RequestCancellation | null;
  category: {
    id: string;
    name: string;
    slug: string;
    /** Only on the detail read: the category's model today, not the request's. */
    deliveryModel?: CategoryDeliveryModel;
  };
  /** CUSTOMERS_READ only: the account behind `customerId`. */
  customer?: {
    id: string;
    email: string | null;
    phone: string | null;
    name: string | null;
  } | null;
  answers?: ServiceRequestAnswer[];
  offersCount?: number;
  _count?: {
    offers: number;
  };
};

export type ProviderStatus = 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';

export type ProviderServiceCategory = {
  id: string;
  category: {
    id: string;
    name: string;
    slug: string;
    /**
     * Carried only on the operator's reads of a provider. A binding to a DRAFT
     * category exists solely so the release readiness count is real before the
     * category is released, and this screen is the only one that may name it —
     * every other projection of a provider drops those bindings entirely.
     */
    kind: CategoryKind;
    status: CategoryStatus;
  };
};

/**
 * One row of the service list an operator manages, with the one fact the
 * screen cannot derive on its own.
 *
 * `countsForRelease` is false whenever the provider is not APPROVED. The
 * readiness figure behind a release decision counts approved providers only, so
 * an operator who attaches a pending application to a draft has to be told, on
 * the spot, that the number they were trying to move did not move.
 */
export type AdminProviderServiceCategory = ProviderServiceCategory & {
  categoryId: string;
  createdAt: string;
  countsForRelease: boolean;
};

export type AdminProviderServiceCategories = {
  providerId: string;
  providerStatus: ProviderStatus;
  serviceCategories: AdminProviderServiceCategory[];
};

export type ProviderServiceArea = {
  id: string;
  /** Derived by the API from the levels below; a client never sends it. */
  scope: ServiceAreaScope;
  city: string;
  district: string | null;
  neighborhood: string | null;
};

export type ProviderRecentOffer = {
  id: string;
  offerNumber?: string | null;
  status: OfferStatus;
  priceAmount: number;
  currency: string;
  submittedAt: string;
  request: {
    id: string;
    requestNumber?: string | null;
    city: string;
    district: string;
    category: {
      id: string;
      name: string;
      slug: string;
    };
  };
};

export type ProviderRecentPackagePurchase = {
  id: string;
  purchaseNumber?: string | null;
  status: PackagePurchaseStatus;
  packageNameSnapshot: string;
  creditAmountSnapshot: number;
  priceAmountSnapshot: number;
  currencySnapshot: string;
  createdAt: string;
  paidAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  refundedAt: string | null;
};

export type ProviderProfile = {
  id: string;
  userId: string | null;
  businessName: string;
  contactName: string;
  phone: string;
  email: string | null;
  /** The unverified legacy pair; the number arrives masked only (CMP-006 PR-C). Absent on the list. */
  taxType: string | null;
  taxNumberMasked?: string | null;
  /** CMP-006 PR-C: type and masked number; "UNSPECIFIED" for a legacy record. */
  businessRegistration?: BusinessRegistrationView;
  city: string;
  district: string;
  addressNote: string | null;
  description: string | null;
  status: ProviderStatus;
  moderationNote: string | null;
  rejectionReason: string | null;
  /** PROVIDER-STATUS-001: the operator's reason for the current suspension; null otherwise. */
  suspensionReason?: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  suspendedAt: string | null;
  createdAt: string;
  updatedAt: string;
  user?: {
    id: string;
    email: string | null;
    phone: string | null;
    name: string | null;
    role: 'SUPER_ADMIN' | 'CUSTOMER' | 'PROVIDER';
  } | null;
  claimedAt: string | null;
  serviceCategories: ProviderServiceCategory[];
  serviceAreas: ProviderServiceArea[];
  creditBalance?: number;
  activeOffersCount?: number;
  totalOffersCount?: number;
  packagePurchasesCount?: number;
  recentOffers?: ProviderRecentOffer[];
  recentPackagePurchases?: ProviderRecentPackagePurchase[];
  claim?: ProviderClaimSummary;
  claimEnabled?: boolean;
};

export type ProviderClaimInvitationState = 'ACTIVE' | 'USED' | 'EXPIRED';

/**
 * Everything the admin screens may know about a claim.
 *
 * Note what is absent: the token, the claim URL, and the applicant's address in
 * any form. The application's own contact address is already shown on the
 * detail screen from the profile itself — this block is about ownership, not
 * about who to write to.
 */
export type ProviderClaimSummary = {
  canInvite: boolean;
  blockedCode: string | null;
  claimedAt: string | null;
  ownership: 'UNCLAIMED' | 'CLAIMED' | 'OWNED';
  lastInvitation: {
    createdAt: string;
    expiresAt: string;
    state: ProviderClaimInvitationState;
    byAdmin: boolean;
  } | null;
};

export type ProviderClaimInviteResult = {
  status: 'ISSUED';
  expiresAt: string;
  delivery: 'PENDING' | 'SENT' | 'FAILED';
};

/**
 * Why an operator may no longer act on a provider application invitation.
 *
 * ACTIVE is the only state the link works in. The other three are how it
 * stopped working, and they are an operator's to see — whoever holds the link
 * is told nothing but "not found", whichever of the three it is.
 */
export type ProviderInviteState = 'ACTIVE' | 'USED' | 'REVOKED' | 'EXPIRED';

/**
 * One row of a category's invitation history.
 *
 * Note what is absent, and note that no other type in this file can supply it:
 * the token and the URL that contains it. The API returns those exactly once,
 * in the response to the request that created the invitation, and no later read
 * of any endpoint can produce them again — so this screen cannot show an
 * operator a link they have lost, and neither can a page refresh.
 */
export type ProviderInvite = {
  id: string;
  state: ProviderInviteState;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
  createdBy: { id: string; name: string | null } | null;
  /**
   * Who withdrew it (ADMIN-ACTION-AUDIT-001). `null` when it is not withdrawn,
   * and on every link withdrawn before the actor was recorded.
   */
  revokedBy: { id: string; name: string | null } | null;
};

export type ProviderInviteList = {
  categoryId: string;
  activeCount: number;
  invites: ProviderInvite[];
};

/** The one shape that carries a link. Held in memory, never re-fetched. */
export type IssuedProviderInvite = ProviderInvite & { url: string };

export type ProviderInviteRevokeResult = {
  revoked: boolean;
  invite: ProviderInvite;
};

export type OfferStatus =
  | 'SUBMITTED'
  | 'VIEWED'
  | 'SHORTLISTED'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'WITHDRAWN'
  | 'EXPIRED'
  | 'CANCELLED';

export type RefundRecommendedAction = 'FULL_REFUND' | 'NO_REFUND';

/** Where an offer stands under the unviewed-offer refund rule. */
export type UnviewedRefundPolicyStatus =
  | 'AWAITING_VIEW'
  | 'VIEWED'
  | 'ADMIN_DECISION'
  | 'REFUNDED';

export type RefundEligibility = {
  eligible: boolean;
  recommendedAction: RefundRecommendedAction;
  reasonCode: string;
  reasonLabel: string;
  details: string;
  hoursSinceSubmitted: number | null;
  /** False for every offer submitted before the rule shipped. */
  unviewedRefundPolicy: boolean;
  /**
   * The window this offer was sold under and the exact moment its credit
   * becomes refundable — the offer's own snapshot, not the current setting.
   * Null for an offer outside the rule.
   */
  windowHours: number | null;
  eligibleAt: string | null;
  /** `null` for an offer outside the rule — no state to report. */
  policyStatus: UnviewedRefundPolicyStatus | null;
  policyStatusLabel: string | null;
};

export type Offer = {
  id: string;
  offerNumber: string | null;
  requestId: string;
  providerId: string;
  status: OfferStatus;
  priceAmount: number;
  currency: string;
  estimatedStartDate: string | null;
  estimatedCompletionDate: string | null;
  message: string;
  warrantyNote: string | null;
  internalNote: string | null;
  creditCost: number;
  creditSpentTransactionId: string | null;
  creditRefundedTransactionId: string | null;
  creditRefundedAt: string | null;
  creditRefundReason: string | null;
  /** BUG-OFFER-REFUND-ACCEPT-001: the charge an acceptance took after a refund, and its refund. */
  creditRechargeTransactionId: string | null;
  creditRechargedAt: string | null;
  creditRechargeRefundedTransactionId: string | null;
  creditRechargeRefundedAt: string | null;
  /** Which right paid. SHOWCASE_PLACEMENT + `offerAllowance` = a vitrin free-offer slot. */
  entitlementSource?: 'UNLIMITED' | 'MONTHLY_QUOTA' | 'ONE_TIME_CREDIT' | 'SHOWCASE_PLACEMENT' | null;
  /**
   * CAMPAIGN-ENTITLEMENT-001: the vitrin slot that paid for this offer. Detail
   * read only; null for every paid offer and for legacy zero-credit vitrin
   * offers that predate allowances.
   */
  offerAllowance?: {
    ordinal: number;
    quotaTotal: number;
    listCreditCostSnapshot: number;
    consumedAt: string;
    placementId: string | null;
  } | null;
  refundEligibility: RefundEligibility;
  submittedAt: string;
  viewedAt: string | null;
  acceptedAt: string | null;
  rejectedAt: string | null;
  /** 'COMPETITOR_ACCEPTED' when an acceptance closed it; null when rejected by hand. */
  rejectionReason: 'COMPETITOR_ACCEPTED' | null;
  withdrawnAt: string | null;
  /** When a request cascade (removal or cancel) closed it. */
  cancelledAt: string | null;
  /**
   * The provider and the request travel by their identity; the rest of each
   * belongs to another read permission and is absent without it
   * (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001).
   */
  provider: {
    id: string;
    businessName: string;
    /** PROVIDERS_READ only, with `phone` and `email`. */
    contactName?: string;
    phone?: string;
    email?: string | null;
    city: string;
    district: string;
    status: ProviderStatus;
  };
  request: {
    id: string;
    requestNumber: string | null;
    /** The reference, not the account: whether the request has an owner at all. */
    customerId: string | null;
    city: string;
    district: string;
    status: ServiceRequestStatus;
    /** REQUESTS_READ only: the request's detail and its owner's contact snapshot. */
    neighborhood?: string | null;
    qualityScore?: number;
    customerName?: string;
    customerPhone?: string;
    customerEmail?: string | null;
    category: {
      id: string;
      name: string;
      slug: string;
    };
    /** CUSTOMERS_READ only: the account behind the request. */
    customer?: {
      id: string;
      name: string | null;
      email: string | null;
      phone: string | null;
    } | null;
  };
};

/**
 * `GET /offers` (ADMIN-SEARCH-PAGINATION-001): one page of the match, newest
 * first. `total` counts every match the refund filter leaves; `summary`
 * counts the match before it — the list screen's figures.
 */
export type OfferListResponse = {
  items: Offer[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  summary: {
    /** Every offer the other filters match, the refund filter aside. */
    matching: number;
    /** Of those, the ones the automatic rule would refund now. */
    fullRefund: number;
    /** Of those, the ones the rule settled because the customer opened them. */
    viewed: number;
    /** Of those, SUBMITTED and never opened. */
    newUnviewed: number;
  };
  /**
   * The pinned provider's and request's names, whatever the page holds
   * (ADMIN-PINNED-LABEL-001). Null when nothing is pinned, or the pinned one
   * has no offer to be read through.
   */
  context: {
    provider: { id: string; businessName: string } | null;
    request: {
      id: string;
      requestNumber: string | null;
      city: string;
      district: string;
      category: { name: string };
    } | null;
  };
};

/** The largest page `GET /offers` serves. */
export const OFFER_LIST_MAX_PAGE_SIZE = 100;

/**
 * Every offer made on one request, for the request's and an offer's own
 * screens (the matched offer, the cheapest, the cancel counts). One request's
 * offers are few; read page by page so none is left behind the first page,
 * which is what the list stops at now.
 */
export async function listRequestOffers(requestId: string): Promise<Offer[]> {
  const offers: Offer[] = [];
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({ requestId, page: String(page), pageSize: String(OFFER_LIST_MAX_PAGE_SIZE) });
    const response = await apiFetch<OfferListResponse>(`/offers?${query.toString()}`);
    offers.push(...response.items);
    if (!response.hasNextPage) return offers;
  }
}

export type RefundScanItem = {
  offerId: string;
  providerId: string;
  requestId: string;
  creditCost: number;
  submittedAt: string;
  hoursSinceSubmitted: number | null;
  /** This offer's own window and eligibility moment, not the scan's. */
  windowHours: number | null;
  eligibleAt: string | null;
  reasonCode: 'UNVIEWED_OFFER_48H';
  recommendedAction: 'FULL_REFUND';
};

export type RefundScanSkippedSummary = {
  alreadyRefunded: number;
  viewed: number;
  /** Settled by an administrator's accept or reject on the customer's behalf. */
  adminDecision: number;
  notOldEnough: number;
  noCreditSpend: number;
  /** Offers submitted before the rule shipped. Never refunded. */
  outOfPolicy: number;
  /**
   * In-policy offers carrying no eligibility moment. Should be zero; they are
   * never refunded, so a non-zero count is something to investigate.
   */
  noSchedule: number;
};

export type RefundScanResponse = {
  /**
   * The window a *new* offer is created with, not the one this scan applied:
   * each offer is judged by its own snapshot, which the items report
   * individually.
   */
  currentWindowHours: number;
  /**
   * Every eligible offer, across all pages (API-REFUND-SCAN-PAGINATION-001) —
   * the same predicate as the dashboard's "iade adayı".
   */
  total: number;
  /** `total` under its older name. */
  eligibleCount: number;
  /** The credit every eligible offer would give back, across all pages. */
  totalCreditCost: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  skippedCount: number;
  /** This page's offers, oldest submission first. */
  items: RefundScanItem[];
  skippedSummary: RefundScanSkippedSummary;
};

export type RefundScanExecuteResult = {
  offerId: string;
  status: 'REFUNDED' | 'SKIPPED' | 'FAILED';
  reason: string;
};

export type RefundScanExecuteResponse = {
  processed: number;
  refunded: number;
  skipped: number;
  results: RefundScanExecuteResult[];
};

export type CreditTransactionType =
  | 'ADMIN_GRANT'
  | 'ADMIN_DEDUCT'
  | 'PACKAGE_PURCHASE'
  | 'OFFER_SPEND'
  | 'OFFER_REFUND'
  | 'ADJUSTMENT'
  | 'CAMPAIGN_GRANT'
  | 'CAMPAIGN_EXPIRE'
  | 'CAMPAIGN_REVOKE';

export type OfferCreditPackage = {
  id: string;
  name: string;
  slug: string;
  creditAmount: number;
  priceAmount: number;
  currency: string;
  description: string | null;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type OfferPackageType = 'ONE_TIME_CREDITS' | 'MONTHLY_QUOTA' | 'CATEGORY_UNLIMITED';

export type OfferPackageScopeCategory = {
  category: {
    id: string;
    name: string;
    slug: string;
    kind: 'GROUP' | 'LEAF' | 'ROUTER';
    status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
  };
};

/** A package of any type, as the admin screens read it. */
export type AdminOfferPackage = OfferCreditPackage & {
  type: OfferPackageType;
  quotaCredits: number | null;
  periodDays: number | null;
  dailyOfferLimit: number | null;
  scopeCategories: OfferPackageScopeCategory[];
};

/** A category an admin has opened up for unlimited-package scopes. */
export type UnlimitedEligibleCategory = {
  id: string;
  name: string;
  slug: string;
  kind: 'GROUP' | 'LEAF' | 'ROUTER';
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
  parentId: string | null;
};

export type ProviderEntitlementStatus = 'ACTIVE' | 'EXPIRED' | 'PAST_DUE' | 'CANCELLED';

export type EntitlementRenewalAttempt = {
  id: string;
  periodIndex: number;
  status: 'SUCCEEDED' | 'FAILED' | 'UNSUPPORTED';
  failureCode: string | null;
  paymentProvider: string | null;
  /**
   * The payment provider's own opaque transaction identifier — the reference an
   * operator uses to find the transaction on the provider's side. Never a
   * payload, never a card detail, never a stored credential.
   */
  providerTransactionRef: string | null;
  attemptedAt: string;
};

export type AdminProviderEntitlement = {
  id: string;
  packageId: string;
  type: OfferPackageType;
  packageName: string;
  priceAmount: number;
  currency: string;
  startAt: string;
  endAt: string;
  periodDays: number;
  status: ProviderEntitlementStatus;
  usable: boolean;
  queued: boolean;
  quotaTotal: number | null;
  quotaRemaining: number | null;
  dailyOfferLimit: number | null;
  scope: { categoryId: string; name: string; kind: string }[];
  autoRenewEnabled: boolean;
  cancelledAt: string | null;
  lastRenewalAttemptAt: string | null;
  lastRenewalFailureCode: string | null;
  periodIndex: number;
  purchaseId: string | null;
  purchaseNumber: string | null;
  paymentProvider: string | null;
  /** Whether a stored payment method exists. The reference itself never travels. */
  paymentMethodOnFile: boolean;
  renewalAttempts: EntitlementRenewalAttempt[];
};

export type AdminProviderEntitlements = {
  providerId: string;
  autoRenew: {
    available: boolean;
    unsupportedReason: string | null;
    message: string | null;
    periodDays: number;
  };
  entitlements: AdminProviderEntitlement[];
};

export type ProviderCreditTransaction = {
  id: string;
  providerId: string;
  type: CreditTransactionType;
  amount: number;
  balanceAfter: number;
  reason: string | null;
  referenceType: string | null;
  referenceId: string | null;
  createdAt: string;
  createdBy?: {
    id: string;
    name: string | null;
    /** The operator's address: ADMIN_USERS_READ only, absent otherwise (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
    email?: string | null;
  } | null;
};

export type ProviderCredits = {
  providerId: string;
  balance: number;
  transactions: ProviderCreditTransaction[];
};

/**
 * `GET /admin/providers/:id/credits`, the staff read on FINANCE_LEDGER_READ
 * (ADMIN-DESIGN-000). The same shape as the provider's own read, plus the
 * provider's label so the screen needs no second permission to name itself.
 */
export type AdminProviderCredits = ProviderCredits & {
  provider: {
    id: string;
    businessName: string;
    status: ProviderProfile['status'];
    city: string;
    district: string;
  };
  /**
   * CAMPAIGN-CREDIT-POLICY-001: the balance split the way a manual deduction
   * sees it — aggregates only. Null with `walletBreakdownError` set when the
   * wallet fails its invariant (every deduction is then refused by the API).
   */
  walletBreakdown: AdminWalletBreakdown | null;
  walletBreakdownError: 'WALLET_INVARIANT_VIOLATION' | null;
};

export type AdminWalletBreakdown = {
  /** Ücretli. */
  paidCredits: number;
  /** Kampanya — kesilebilir (ALLOW_PROMO, still valid). */
  promoDeductibleCredits: number;
  /** Kampanya — kesintiye kapalı (PAID_ONLY, still valid). */
  promoProtectedCredits: number;
  /** Past expiry, not yet swept: in the balance, payable for nothing. */
  promoUnsweptExpiredCredits: number;
  /** Kesilebilir toplam: paid + deductible promo. */
  deductibleCredits: number;
};

export type PackagePurchaseStatus = 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED' | 'EXPIRED' | 'REFUNDED';

/**
 * Which payment adapter the API is wired to.
 *
 * `mock` is the in-app test checkout; `lemon-squeezy-test` is a Lemon Squeezy
 * **sandbox** integration. Neither collects real money. Live payment collection
 * is not part of this build and is blocked at boot — see the payments section
 * of the README for the approval this is waiting on.
 */
export type PaymentProviderKind = 'mock' | 'lemon-squeezy-test';

export type AdminPaymentConfig = {
  provider: PaymentProviderKind;
  mode: 'test';
  liveEnabled: false;
  configurableKeys: string[];
  /**
   * Names of settings that are missing or malformed. The API never returns
   * their values, and this screen never asks for them.
   */
  missingConfig: string[];
  ready: boolean;
};

export type PackagePurchase = {
  id: string;
  purchaseNumber: string | null;
  /**
   * Which catalogue the purchase came from. The API has always sent it (the
   * admin projection omits only payment secrets); Faz 3D reads it to say what
   * a manual cancellation tells the provider.
   */
  kind?: 'OFFER_PACKAGE' | 'SHOWCASE_PACKAGE';
  providerId: string;
  packageId: string;
  status: PackagePurchaseStatus;
  creditAmountSnapshot: number;
  priceAmountSnapshot: number;
  currencySnapshot: string;
  packageNameSnapshot: string;
  providerNote: string | null;
  adminNote: string | null;
  mockPaymentReference: string | null;
  mockPaymentFailureReason: string | null;
  paymentProvider: PaymentProviderKind | null;
  providerCheckoutId: string | null;
  providerCheckoutExpiresAt: string | null;
  providerOrderId: string | null;
  paymentFailureCode: string | null;
  manualReviewReason: string | null;
  manualReviewAt: string | null;
  paidAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  refundedAt: string | null;
  creditTransactionId: string | null;
  createdAt: string;
  updatedAt: string;
  provider: {
    id: string;
    businessName: string;
    /** PROVIDERS_READ only, as is `email` (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001). */
    contactName?: string;
    email?: string | null;
    city: string;
    district: string;
    status: ProviderStatus;
  };
  package: {
    id: string;
    name: string;
    slug?: string;
    creditAmount: number;
    priceAmount: number;
    currency: string;
    isActive: boolean;
  };
  /**
   * The vitrin half of the same row. The API sends both catalogues on every
   * purchase projection and exactly one is non-null; the vitrin package screen
   * (Faz 3F.1) reads these to list its own sales and the run each one became.
   */
  showcasePackage?: {
    id: string;
    name: string;
    slug: string;
    priceAmount: number;
    currency: string;
    durationDays: number;
    allowedCardKind: ShowcaseCardKind | null;
  } | null;
  showcaseCard?: {
    id: string;
    kind: ShowcaseCardKind;
    status: ShowcaseCardStatus;
    category: { id: string; name: string; slug: string };
  } | null;
  showcasePlacement?: {
    id: string;
    status: ShowcasePlacementStatus;
    startAt: string;
    endAt: string;
  } | null;
  /**
   * The vitrin right this purchase granted, by its effective status
   * (API-SHOWCASE-ENTITLEMENT-STATUS-001). Null for a credit package and for a
   * legacy card-bound vitrin purchase, which settled straight into a run.
   */
  showcaseEntitlement?: ShowcaseEntitlementView | null;
  /**
   * What the payment provider's settlement notices did to this purchase. Only
   * present on the detail endpoint.
   *
   * Short machine codes and timestamps. There is no payload, signature,
   * correlation token or buyer detail on this projection, and no endpoint that
   * could add one.
   */
  webhookEvents?: PaymentWebhookAttempt[];
  /**
   * API-HARDENING-001: a captured payment whose credit is held because it
   * would pass the ledger bound. The list carries the summary; the detail
   * endpoint carries the whole hold. Null when the purchase never had one.
   */
  creditHold: PurchaseCreditHold | null;
};

export type PurchaseCreditHoldStatus = 'OPEN' | 'SETTLED' | 'REFUND_REPORTED';

export type PurchaseCreditHold = {
  status: PurchaseCreditHoldStatus;
  chargedAmountMinor: number;
  currency: string;
  creditAmount: number;
  openedAt: string;
  resolvedAt: string | null;
  /** Detail endpoint only. */
  reason?: string;
  providerOrderId?: string;
  /** FINANCE_LEDGER_READ only: the provider's balance when the hold opened. */
  balanceAtOpen?: number;
  refusedDeliveries?: number;
  lastRefusedAt?: string;
  creditTransactionId?: string | null;
  openedEvent?: { eventName: string };
  resolvedEvent?: { eventName: string } | null;
};

export const PURCHASE_CREDIT_HOLD_LABELS: Record<PurchaseCreditHoldStatus, string> = {
  OPEN: 'Tahsil edildi · kredi teslim edilmedi',
  SETTLED: 'Kredi sonradan teslim edildi',
  REFUND_REPORTED: 'Ödeme iade edildi · kredi teslim edilmedi',
};

export type PaymentWebhookAttempt = {
  eventName: string;
  status: 'PROCESSED' | 'DUPLICATE' | 'IGNORED' | 'MISMATCHED' | 'MANUAL_REVIEW_REQUIRED';
  detail: string | null;
  /** How many deliveries of this one event were handled. */
  attemptCount: number;
  /** The first refusal, kept even after a later delivery settled the event. */
  firstFailureCode: string | null;
  firstFailureAt: string | null;
  lastAttemptAt: string;
  resolvedAt: string | null;
  createdAt: string;
};

export const CUSTOMER_SORT_FIELDS = [
  'name',
  'createdAt',
  'lastRequestAt',
  'requestCount',
  'offerCount',
  'acceptedOfferCount',
] as const;

export type CustomerSortField = (typeof CUSTOMER_SORT_FIELDS)[number];

export type CustomerSortDirection = 'asc' | 'desc';

export const CUSTOMER_ORIGIN_VALUES = [
  'REGISTERED',
  'AUTO_CREATED_REQUEST',
  'ADMIN_CREATED',
  'IMPORTED',
] as const;

export type CustomerOrigin = (typeof CUSTOMER_ORIGIN_VALUES)[number];

export type CustomerSummary = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  isActive: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  customerOrigin: CustomerOrigin | null;
  /**
   * The account's own proofs — `User.emailVerifiedAt` / `User.phoneVerifiedAt`
   * — and the only source of a verification badge. Optional so an older API
   * answer reads as "not proven" rather than failing.
   */
  emailVerifiedAt?: string | null;
  phoneVerifiedAt?: string | null;
  /**
   * The request figures (REQUESTS_READ) and the offer figures (OFFERS_READ)
   * travel only for a session holding that permission
   * (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001); absent otherwise.
   */
  requestCount?: number;
  offerCount?: number;
  acceptedOfferCount?: number;
  lastRequestAt?: string | null;
  lastRequestCity?: string | null;
};

export type CustomerListMeta = {
  /** REQUESTS_READ only. */
  anonymousRequestCount?: number;
};

export type CustomerListResponse = {
  items: CustomerSummary[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  meta: CustomerListMeta;
};

export type CustomerDetail = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  customerOrigin: CustomerOrigin | null;
  hasPassword: boolean;
  /** The same two account columns the list carries; see CustomerSummary. */
  emailVerifiedAt?: string | null;
  phoneVerifiedAt?: string | null;
};

/**
 * Each figure travels with the block it counts (API-ADMIN-CROSS-DOMAIN-
 * PROJECTION-RBAC-001): the request figures only for a session holding
 * REQUESTS_READ, the offer figures only for OFFERS_READ. Absent otherwise.
 */
export type CustomerMetrics = {
  requestCount?: number;
  offerCount?: number;
  acceptedOfferCount?: number;
  lastRequestAt?: string | null;
};

export type CustomerRecentRequest = {
  id: string;
  requestNumber: string | null;
  categoryName: string;
  city: string;
  district: string;
  status: ServiceRequestStatus;
  qualityLabel: QualityLabel;
  submittedAt: string;
  offerCount: number;
};

export type CustomerRecentOffer = {
  id: string;
  offerNumber: string | null;
  requestId: string;
  requestNumber: string | null;
  providerId: string;
  providerName: string;
  priceAmount: number;
  currency: string;
  status: OfferStatus;
  submittedAt: string;
};

export type CustomerDetailResponse = {
  customer: CustomerDetail;
  metrics: CustomerMetrics;
  /** REQUESTS_READ only. */
  recentRequests?: CustomerRecentRequest[];
  /** OFFERS_READ only, as is `acceptedOffers`. */
  recentOffers?: CustomerRecentOffer[];
  acceptedOffers?: CustomerRecentOffer[];
};

export type CustomerNote = {
  id: string;
  note: string;
  createdAt: string;
  updatedAt: string;
  createdBy: {
    id: string;
    name: string | null;
    /** The operator's address: ADMIN_USERS_READ only, absent otherwise (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
    email?: string | null;
  } | null;
};

export type CustomerNotesResponse = {
  items: CustomerNote[];
};

export type CreateCustomerNoteInput = {
  note: string;
};

export type UpdateCustomerStatusInput = {
  isActive: boolean;
};

export type UpdateCustomerStatusResponse = {
  id: string;
  isActive: boolean;
};

export type CustomerActivationLinkResponse = {
  activationUrl: string;
  expiresAt: string;
  customer: {
    id: string;
    name: string | null;
    email: string | null;
    phone: string | null;
    customerOrigin: CustomerOrigin | null;
  };
};

export type AuthUser = {
  id: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  role: UserRole;
  isActive: boolean;
};

/**
 * ADMIN joined the set in PR-0. It is an account kind and not a capability:
 * what an ADMIN may do comes entirely from `AdminSession.permissions`, and an
 * ADMIN with none cannot open the panel at all.
 */
export type UserRole = 'SUPER_ADMIN' | 'CUSTOMER' | 'PROVIDER' | 'ADMIN';

export const USER_ROLE_VALUES = ['SUPER_ADMIN', 'CUSTOMER', 'PROVIDER', 'ADMIN'] as const;

export const USER_SORT_FIELDS = [
  'name',
  'email',
  'role',
  'createdAt',
  'lastLoginAt',
  'isActive',
] as const;

export type AdminUserSortField = (typeof USER_SORT_FIELDS)[number];

export const USER_SORT_DIRECTIONS = ['asc', 'desc'] as const;
export type AdminUserSortDirection = (typeof USER_SORT_DIRECTIONS)[number];

export type AdminUserSummary = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  role: UserRole;
  isActive: boolean;
  hasPassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
  activeSessionCount: number;
};

export type AdminUsersResponse = {
  items: AdminUserSummary[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
};

export type AdminUserDetail = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  role: UserRole;
  isActive: boolean;
  hasPassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AdminUserMetrics = {
  activeSessionCount: number;
};

/** ADMIN-MFA-001: the state of a staff account's authenticator app. */
export type StaffAuthenticatorSummary = {
  enrolledAt: string | null;
  recoveryCodesLeft: number;
  lastReset: {
    action: 'RESET_BY_OWNER' | 'RESET_BY_SUPER_ADMIN' | 'RESET_ON_HOST';
    at: string;
    byName: string | null;
  } | null;
};

export type AdminUserDetailResponse = {
  user: AdminUserDetail;
  metrics: AdminUserMetrics;
  authenticator: StaffAuthenticatorSummary;
};

export type UpdateUserStatusInput = {
  isActive: boolean;
};

export type UpdateUserStatusResponse = {
  id: string;
  isActive: boolean;
};

export type CreateAdminUserInput = {
  name: string;
  email: string;
  phone?: string;
};

export type CreateAdminUserResponse = {
  user: {
    id: string;
    name: string | null;
    email: string | null;
    phone: string | null;
    role: UserRole;
    isActive: boolean;
    hasPassword: boolean;
    createdAt: string;
  };
  inviteUrl: string;
  expiresAt: string;
};

export type AdminInviteLinkResponse = {
  inviteUrl: string;
  expiresAt: string;
  user: {
    id: string;
    name: string | null;
    email: string | null;
    phone: string | null;
    role: UserRole;
  };
};

export type AdminInviteValidateResponse = {
  valid: true;
  user: {
    name: string | null;
    email: string | null;
  };
  expiresAt: string;
};

export function userRoleLabel(role: UserRole): string {
  const labels: Record<UserRole, string> = {
    SUPER_ADMIN: 'Süper Admin',
    // A staff account whose authority is entirely its assigned roles. Named
    // "Yönetici" rather than after any one role, because the roles are the
    // operator's to define and this label must not imply a fixed set.
    ADMIN: 'Yönetici',
    CUSTOMER: 'Müşteri',
    PROVIDER: 'Hizmet Veren',
  };
  return labels[role] ?? role;
}

export function userRoleBadgeClass(role: UserRole): string {
  switch (role) {
    case 'SUPER_ADMIN':
      return 'badge badge-warn';
    // Deliberately quieter than SUPER_ADMIN's: a staff account with assigned
    // roles is the ordinary case, and the warning colour should keep meaning
    // "this one holds everything".
    case 'ADMIN':
      return 'badge badge-info';
    case 'PROVIDER':
      return 'badge badge-good';
    case 'CUSTOMER':
      return 'badge';
    default:
      return 'badge badge-muted';
  }
}

/**
 * A vitrin right's status as the API derives it from its row — never computed
 * here. AVAILABLE: unused and inside its window. RESERVED: bound to a card
 * (the clock is stopped while the card is with an operator). CONSUMED: the
 * card was approved and the right became a run. EXPIRED: the window closed.
 */
export type ShowcaseEntitlementStatus = 'AVAILABLE' | 'RESERVED' | 'CONSUMED' | 'EXPIRED';

export type ShowcaseEntitlementView = {
  id: string;
  status: ShowcaseEntitlementStatus;
  storedStatus: ShowcaseEntitlementStatus;
  grantedAt: string;
  expiresAt: string;
  reservedAt: string | null;
  usedAt: string | null;
  pausedForReview: boolean;
  /** Whole days left, rounded up; null when no clock runs (used, expired, paused). */
  remainingDays: number | null;
  placementId: string | null;
};

export const SHOWCASE_ENTITLEMENT_STATUS_LABELS: Record<ShowcaseEntitlementStatus, string> = {
  AVAILABLE: 'Kullanılabilir',
  RESERVED: 'Karta bağlı',
  CONSUMED: 'Kullanıldı',
  EXPIRED: 'Süresi doldu',
};

export function showcaseEntitlementBadgeClass(status: ShowcaseEntitlementStatus): string {
  switch (status) {
    case 'AVAILABLE':
      return 'badge badge-good';
    case 'RESERVED':
      return 'badge badge-info';
    case 'CONSUMED':
      return 'badge badge-muted';
    case 'EXPIRED':
      return 'badge badge-warn';
  }
}

/** `GET /package-purchases` with `page`/`pageSize`: one page and the filtered total. */
export type PackagePurchasePage = {
  items: PackagePurchase[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
};

/** `GET /package-purchases/summary`: the filtered set, added up by the API. */
export type PackagePurchaseSummary = {
  total: number;
  byStatus: Record<PackagePurchaseStatus, number>;
  /** PAID purchases' purchase-time prices, per currency. */
  paidRevenue: Array<{ currency: string; amount: number }>;
  /** Purchases whose run is ACTIVE and inside its window now. */
  activeRuns: number;
  /** Purchases a refund/chargeback notice marked for manual review (ADMIN-BACKEND-TRUTH-002). */
  manualReview: number;
  entitlements: Record<ShowcaseEntitlementStatus, number>;
  asOf: string;
};

export type AdminSummary = {
  totalRequests: number;
  pendingRequests: number;
  inReviewRequests: number;
  approvedProviders: number;
  pendingProviders: number;
  totalOffers: number;
  refundableOffers: number;
  packagePurchases: number;
  /** OPEN + IN_PROGRESS tickets — the support backlog, never RESOLVED or CLOSED. */
  openSupportTickets: number;
  /** Undecided provider reports, counted per report (not per request). */
  openRequestReports: number;
  /**
   * Requests with at least one undecided report, each once — the open report
   * queue's `total`. Absent without REQUEST_REPORTS_READ.
   */
  reportedRequests?: number;
  /** Card versions waiting on an operator — the vitrin review queue. Absent without SHOWCASE_REVIEW_READ. */
  pendingShowcaseReviews?: number;
  /** REL-002 Faz 5: the MATCH_REVIEW queue (REQUESTS_READ only). */
  matchReviewRequests?: number;
  /** G-10 PR-B: the unanswered queue's scan (REQUESTS_READ only). */
  noEligibleProviderRequests?: number;
  unansweredOver24hRequests?: number;
  /**
   * A-06: the remaining queues a person decides, each absent without its own
   * read permission and each the size of the list view its cell opens.
   */
  waitingPackageRefunds?: number;
  openCreditHolds?: number;
  openEligibilityHolds?: number;
  openReviewReports?: number;
  newContactMessages?: number;
  openServiceIncidents?: number;
  /** True when the scan hit its cap; the two counts are then lower bounds. */
  unansweredScanTruncated?: boolean;
};

export type FinanceSummaryRecentTransaction = {
  id: string;
  providerId: string;
  type: CreditTransactionType;
  amount: number;
  balanceAfter: number;
  reason: string | null;
  referenceType: string | null;
  referenceId: string | null;
  sourceNumber: string | null;
  createdAt: string;
  provider: {
    id: string;
    businessName: string;
  };
  createdBy: {
    id: string;
    name: string | null;
    /** The operator's address: ADMIN_USERS_READ only, absent otherwise (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
    email?: string | null;
  } | null;
};

/** Mirrors the API's allowlist select for the finance summary; nothing more. */
export type FinanceSummaryRecentPurchase = {
  id: string;
  purchaseNumber: string | null;
  providerId: string;
  status: PackagePurchaseStatus;
  creditAmountSnapshot: number;
  priceAmountSnapshot: number;
  currencySnapshot: string;
  packageNameSnapshot: string;
  mockPaymentReference: string | null;
  createdAt: string;
  provider: {
    businessName: string;
  };
};

export const CREDIT_TRANSACTION_TYPES: CreditTransactionType[] = [
  'PACKAGE_PURCHASE',
  'OFFER_SPEND',
  'OFFER_REFUND',
  'ADMIN_GRANT',
  'ADMIN_DEDUCT',
  'ADJUSTMENT',
  'CAMPAIGN_GRANT',
  'CAMPAIGN_EXPIRE',
  'CAMPAIGN_REVOKE',
];

export type CreditLedgerProvider = {
  id: string;
  businessName: string;
  /** PROVIDERS_READ only, as is `email` (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001). */
  phone?: string;
  email?: string | null;
};

export type CreditLedgerEntry = {
  id: string;
  createdAt: string;
  type: CreditTransactionType;
  amount: number;
  balanceAfter: number;
  previousBalance: number;
  reason: string | null;
  referenceType: string | null;
  referenceId: string | null;
  sourceNumber: string | null;
  /** The campaign behind a CAMPAIGN_* row (CMP-004 S4); null on every other row. */
  campaign: { id: string; name: string; versionNumber: number } | null;
  provider: CreditLedgerProvider;
  createdBy: {
    id: string;
    name: string | null;
    /** The operator's address: ADMIN_USERS_READ only, absent otherwise (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
    email?: string | null;
  } | null;
};

export type CreditLedgerResponse = {
  items: CreditLedgerEntry[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
};

/**
 * The audit row that records a contact reveal, plus the details themselves when
 * the feature is on and a reveal really happened.
 *
 * The event names ids and a timestamp — no person — so it stays visible to an
 * operator regardless of the flag. `contacts` is null whenever the feature is
 * off, no reveal exists, or the reveal does not agree with matchedOfferId.
 */
export type ContactRevealEvent = {
  requestId: string;
  offerId: string;
  providerId: string;
  customerUserId: string | null;
  revealedAt: string;
  disclosureVersion: string;
};

export type ContactRevealDetail = {
  enabled: boolean;
  event: ContactRevealEvent | null;
  contacts: {
    provider: {
      id: string;
      businessName: string;
      contactName: string;
      phone: string;
      email: string | null;
      city: string;
      district: string;
    };
    customer: {
      customerName: string;
      customerPhone: string;
      customerEmail: string | null;
    };
  } | null;
};

export const NOTIFICATION_CHANNELS = ['EMAIL', 'SMS'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_STATUSES = ['PENDING', 'SENT', 'FAILED'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

/** Mirrors NOTIFICATION_ERROR_CODES on the API side. */
export const NOTIFICATION_ERROR_CODES = [
  'TRANSPORT_UNAVAILABLE',
  'REJECTED',
  'TIMEOUT',
  'INVALID_RECIPIENT',
  // Composed but deliberately not sent: the company footer is unfinished, or
  // this deployment's public base URL cannot be opened by a recipient.
  'EMAIL_BRANDING_INCOMPLETE',
  'EMAIL_PUBLIC_URL_INVALID',
  // A retry could not rebuild the message from live data.
  'SOURCE_UNAVAILABLE',
  // The account gave its address up (STG-003B); nothing was sent.
  'RECIPIENT_RELEASED',
  // G11-A: 429 — refused, certainly not sent.
  'RATE_LIMITED',
  // G11-A: 5xx or a broken connection — may have been accepted (uncertain).
  'PROVIDER_ERROR',
  // G11-A: Resend's two 409 sub-types. Neither is SENT.
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_CONFLICT',
  // G11-A: written by the recovery job.
  'ATTEMPT_NOT_SUBMITTED',
  'ATTEMPT_ABANDONED',
  // G11-A: a repeat refused at the pre-send gate.
  'PAYLOAD_CHANGED',
  'IDEMPOTENCY_WINDOW_EXPIRED',
  'UNKNOWN',
] as const;
export type NotificationErrorCode = (typeof NOTIFICATION_ERROR_CODES)[number];

/**
 * Every template this build sends: the Turkish name an operator reads and who
 * receives it. The filter lists the names in this order and still accepts any
 * stored value.
 */
const NOTIFICATION_TEMPLATE_INFO: Record<string, { label: string; audience: NotificationAudience }> = {
  'customer-activation': { label: 'Hesap etkinleştirme', audience: 'CUSTOMER' },
  'request-expiring': { label: 'Talep süresi uyarısı', audience: 'CUSTOMER' },
  'phone-verification-code': { label: 'Telefon doğrulama kodu', audience: 'CUSTOMER' },
  'provider-claim': { label: 'Başvuru sahiplenme daveti', audience: 'PROVIDER' },
  'password-reset': { label: 'Şifre sıfırlama', audience: 'ANY' },
  'staff-authenticator-setup': { label: 'Yönetici kurulum kodu', audience: 'STAFF' },
  'email-verification': { label: 'E-posta doğrulama', audience: 'ANY' },
  'provider-application-received': { label: 'Başvuru alındı', audience: 'PROVIDER' },
  'provider-application-approved': { label: 'Başvuru onaylandı', audience: 'PROVIDER' },
  'provider-application-rejected': { label: 'Başvuru onaylanmadı', audience: 'PROVIDER' },
  'provider-account-suspended': { label: 'Hesap yeni işe kapatıldı', audience: 'PROVIDER' },
  'provider-account-reactivated': { label: 'Hesap yeniden aktif', audience: 'PROVIDER' },
  'request-received': { label: 'Talep alındı', audience: 'CUSTOMER' },
  'request-published': { label: 'Talep yayında', audience: 'CUSTOMER' },
  'offer-received': { label: 'Yeni teklif', audience: 'CUSTOMER' },
  'match-customer': { label: 'Eşleşme (müşteri)', audience: 'CUSTOMER' },
  'request-available': { label: 'Bölgede yeni talep', audience: 'PROVIDER' },
  'offer-accepted': { label: 'Teklif kabul edildi', audience: 'PROVIDER' },
  'offer-not-selected': { label: 'Teklif seçilmedi', audience: 'PROVIDER' },
  'job-completed-provider': { label: 'İş tamamlandı (hizmet veren)', audience: 'PROVIDER' },
  'request-rejected': { label: 'Talep onaylanmadı (müşteri)', audience: 'CUSTOMER' },
  'credit-refunded': { label: 'Kredi iadesi', audience: 'PROVIDER' },
  'support-ticket-created': { label: 'Destek talebi alındı', audience: 'CUSTOMER' },
  'support-ticket-new-for-support': { label: 'Destek: yeni talep', audience: 'SUPPORT' },
  'support-ticket-customer-reply': { label: 'Destek: müşteri yanıtı', audience: 'SUPPORT' },
  'support-ticket-admin-reply': { label: 'Destek talebine yanıt', audience: 'CUSTOMER' },
  'support-ticket-status-changed': { label: 'Destek talebi durumu', audience: 'CUSTOMER' },
  'support-ticket-provider-created': { label: 'Destek talebi alındı (hizmet veren)', audience: 'PROVIDER' },
  'support-ticket-provider-new-for-support': { label: 'Destek: yeni talep (hizmet veren)', audience: 'SUPPORT' },
  'support-ticket-provider-reply': { label: 'Destek: hizmet veren yanıtı', audience: 'SUPPORT' },
  'support-ticket-provider-admin-reply': { label: 'Destek talebine yanıt (hizmet veren)', audience: 'PROVIDER' },
  'support-ticket-provider-status-changed': { label: 'Destek talebi durumu (hizmet veren)', audience: 'PROVIDER' },
  'package-purchase-confirmation': { label: 'Kredi paketi makbuzu', audience: 'PROVIDER' },
  'request-expired-customer': { label: 'Talep süresi doldu (müşteri)', audience: 'CUSTOMER' },
  'request-expired-provider': { label: 'Talep süresi doldu (hizmet veren)', audience: 'PROVIDER' },
  'request-cancelled-customer': { label: 'Talep iptal edildi (müşteri)', audience: 'CUSTOMER' },
  'request-cancelled-winner': { label: 'Talep iptal edildi (kabul edilen teklif)', audience: 'PROVIDER' },
  'request-cancelled-offer': { label: 'Talep iptal edildi (diğer teklifler)', audience: 'PROVIDER' },
  'showcase-placement-activated': { label: 'Vitrin: kart yayında', audience: 'PROVIDER' },
  'showcase-lead-received': { label: 'Vitrin: yeni talep', audience: 'PROVIDER' },
  'showcase-lead-breached-customer': { label: 'Vitrin: yanıt süresi doldu (müşteri)', audience: 'CUSTOMER' },
  'showcase-lead-breached-provider': { label: 'Vitrin: yanıt süresi doldu (hizmet veren)', audience: 'PROVIDER' },
  'showcase-package-payment-succeeded': { label: 'Vitrin: paket ödemesi alındı', audience: 'PROVIDER' },
  'showcase-package-payment-failed': { label: 'Vitrin: paket ödemesi tamamlanmadı', audience: 'PROVIDER' },
  'showcase-card-approved-live': { label: 'Vitrin: kart onaylandı ve yayında', audience: 'PROVIDER' },
  'showcase-card-approved': { label: 'Vitrin: kart onaylandı', audience: 'PROVIDER' },
  'showcase-placement-ending-7d': { label: 'Vitrin: yayına 7 gün kaldı', audience: 'PROVIDER' },
  'showcase-placement-ending-3d': { label: 'Vitrin: yayına 3 gün kaldı', audience: 'PROVIDER' },
  'showcase-placement-expired': { label: 'Vitrin: yayın sona erdi', audience: 'PROVIDER' },
  'showcase-allowance-voided': { label: 'Vitrin: ücretsiz teklif hakkı iptal edildi', audience: 'PROVIDER' },
  'review-invitation': { label: 'Değerlendirme daveti', audience: 'CUSTOMER' },
  'review-received': { label: 'Yeni değerlendirme', audience: 'PROVIDER' },
  'review-report-new-for-support': { label: 'Değerlendirme bildirimi (destek)', audience: 'SUPPORT' },
  'review-removed': { label: 'Değerlendirme kaldırıldı', audience: 'CUSTOMER' },
  'package-refund-status': { label: 'Paket iade talebi durumu', audience: 'PROVIDER' },
  'provider-email-verification': { label: 'E-posta doğrulama (hizmet veren)', audience: 'PROVIDER' },
  'showcase-card-revision-rejected': { label: 'Vitrin: kart düzenlemesi reddedildi', audience: 'PROVIDER' },
  'request-removed': { label: 'Talep yayından kaldırıldı', audience: 'CUSTOMER' },
  'request-report-new-for-support': { label: 'Destek: yeni talep şikayeti', audience: 'SUPPORT' },
  'contact-message-new-for-support': { label: 'Destek: yeni iletişim mesajı', audience: 'SUPPORT' },
  'message-unread': { label: 'Okunmamış mesaj', audience: 'ANY' },
  'service-issue-recorded': { label: 'Hizmet sorunu kaydedildi', audience: 'CUSTOMER' },
  'request-reopened': { label: 'Talep yeniden teklife açıldı', audience: 'CUSTOMER' },
  'request-match-review': { label: 'Talep ekip incelemesinde', audience: 'CUSTOMER' },
  'provider-incident-opened': { label: 'Hizmet aksaklığı bildirildi', audience: 'PROVIDER' },
  'provider-incident-new': { label: 'Destek: yeni hizmet aksaklığı', audience: 'SUPPORT' },
  'service-incident-confirmed': { label: 'Aksaklık bildirimi doğrulandı', audience: 'PROVIDER' },
  'service-incident-dismissed': { label: 'Aksaklık bildirimi reddedildi', audience: 'PROVIDER' },
  'service-incident-provider-responded': { label: 'Destek: hizmet veren yanıtı (aksaklık)', audience: 'SUPPORT' },
  'provider-reliability-review-opened': { label: 'Destek: güvenilirlik incelemesi', audience: 'SUPPORT' },
  'request-manually-reopened': { label: 'Talep ekip tarafından yeniden açıldı', audience: 'CUSTOMER' },
};

export type NotificationAudience = 'CUSTOMER' | 'PROVIDER' | 'SUPPORT' | 'STAFF' | 'ANY';

export const NOTIFICATION_TEMPLATES: readonly string[] = Object.keys(NOTIFICATION_TEMPLATE_INFO);

/** Who a template writes to; null for a name this build does not know. */
export function notificationAudienceLabel(template: string): string | null {
  const labels: Record<NotificationAudience, string> = {
    CUSTOMER: 'Hizmet alan',
    PROVIDER: 'Hizmet veren',
    SUPPORT: 'Destek ekibi',
    STAFF: 'Yönetici',
    ANY: 'Hizmet alan veya hizmet veren',
  };
  const info = NOTIFICATION_TEMPLATE_INFO[template];
  return info ? labels[info.audience] : null;
}

/**
 * The whole notification payload an operator may see.
 *
 * There is no body, subject, action URL, one-time code or raw recipient field
 * here, and there is none on the API side either — NotificationLog never stored
 * any of them. `errorLabel` is the API's own safe wording for `errorCode`; the
 * raw transport error never leaves the API process.
 */
export type NotificationLogEntry = {
  id: string;
  channel: NotificationChannel;
  template: string;
  maskedRecipient: string;
  status: NotificationStatus;
  errorCode: NotificationErrorCode | null;
  errorLabel: string | null;
  providerMessageId: string | null;
  providerMessageIdRedacted: boolean;
  requestId: string | null;
  userId: string | null;
  /** The provider application a message was about. An id only — never a join. */
  providerId: string | null;
  /** Attempts against this one message: the first send plus every retry. */
  attemptCount: number;
  /** When the latest attempt was claimed, including one still in flight. */
  lastAttemptAt: string | null;
  createdAt: string;
  sentAt: string | null;
  failedAt: string | null;
  /**
   * Whether this row may be re-sent. Computed by the API from the row itself —
   * the screen never decides it, and the retry endpoint checks it again.
   */
  retryable: boolean;
  retryBlock: NotificationRetryBlock | null;
  /** The reason as a sentence, so the screen does not restate the rules. */
  retryBlockLabel: string | null;
  /** G11-A. When a request for this row first left; never moved afterwards. */
  firstSubmittedAt: string | null;
  /** G11-A. Whether the row carries a request digest (never the digest itself). */
  hasPayloadDigest: boolean;
  /** G11-A. What a FAILED row says about delivery; null for any other status. */
  deliveryCertainty: DeliveryCertainty | null;
  /** G11-A. When an uncertain row's safe retry window closes. */
  retryWindowEndsAt: string | null;
  /** F4. What the e-mail provider last reported; null until it reports. */
  deliveryStatus: NotificationDeliveryStatus | null;
  deliveryStatusAt: string | null;
  /** F4. Every report, oldest first. The detail read only. */
  deliveryEvents?: { status: NotificationDeliveryStatus; bounceType: string | null; occurredAt: string }[];
};

export const NOTIFICATION_DELIVERY_STATUSES = [
  'DELIVERED',
  'DELAYED',
  'BOUNCED',
  'COMPLAINED',
  'SUPPRESSED',
  'FAILED',
] as const;
export type NotificationDeliveryStatus = (typeof NOTIFICATION_DELIVERY_STATUSES)[number];

/** F4. The filter's values: one report, or every one that means the person did not get it. */
export const NOTIFICATION_DELIVERY_FILTERS = ['UNDELIVERED', ...NOTIFICATION_DELIVERY_STATUSES] as const;
export type NotificationDeliveryFilter = (typeof NOTIFICATION_DELIVERY_FILTERS)[number];

export function notificationDeliveryLabel(value: NotificationDeliveryFilter): string {
  return {
    UNDELIVERED: 'Ulaşmayanların tümü',
    DELIVERED: 'Teslim edildi',
    DELAYED: 'Teslim gecikiyor',
    BOUNCED: 'Geri döndü',
    COMPLAINED: 'İstenmeyen posta şikayeti',
    SUPPRESSED: 'Gönderilmedi: adres engel listesinde',
    FAILED: 'Sağlayıcı gönderemedi',
  }[value];
}

/** What an operator does about it, in one sentence; null where nothing is needed. */
export function notificationDeliveryAdvice(status: NotificationDeliveryStatus): string | null {
  switch (status) {
    case 'DELIVERED':
      return null;
    case 'DELAYED':
      return 'Alıcının sunucusu şimdilik kabul etmedi; sağlayıcı denemeyi sürdürüyor.';
    case 'FAILED':
      return 'Sağlayıcı mesajı gönderemedi. Adresin doğruluğunu kontrol edin.';
    default:
      return 'Bu adrese gönderilen sonraki e-postalar da ulaşmayabilir. Kişiyle telefonla iletişime geçip adresi doğrulayın.';
  }
}

export function notificationDeliveryBadgeClass(status: NotificationDeliveryStatus): string {
  return status === 'DELIVERED' ? 'badge badge-good' : status === 'DELAYED' ? 'badge badge-warn' : 'badge badge-bad';
}

/** G11-A. Mirrors the API's DeliveryCertainty. */
export const DELIVERY_CERTAINTIES = ['NOT_SENT', 'UNCERTAIN', 'PROBABLY_DELIVERED'] as const;
export type DeliveryCertainty = (typeof DELIVERY_CERTAINTIES)[number];

/**
 * G11-A. What each class tells an operator about a failed attempt. None of them
 * says "delivered": only the provider's own report does (deliveryStatus, F4).
 */
export function deliveryCertaintyLabel(certainty: DeliveryCertainty | string): string {
  const labels: Record<string, string> = {
    NOT_SENT: 'Kesin gönderilmedi',
    UNCERTAIN: 'Teslim belirsiz',
    PROBABLY_DELIVERED: 'Sağlayıcı daha önce almış',
  };
  return labels[certainty] ?? certainty;
}

export type NotificationRetryBlock =
  | 'CHANNEL_NOT_EMAIL'
  | 'STATUS_NOT_FAILED'
  | 'TEMPLATE_NOT_REPRODUCIBLE'
  | 'NO_SOURCE_TRANSITION'
  // G11-A
  | 'PROBABLY_DELIVERED'
  | 'PAYLOAD_CHANGED'
  | 'RETRY_WINDOW_EXPIRED'
  | 'PAYLOAD_UNVERIFIABLE';

export type NotificationLogResponse = {
  items: NotificationLogEntry[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
};

export function notificationChannelLabel(channel: NotificationChannel | string): string {
  const labels: Record<string, string> = {
    EMAIL: 'E-posta',
    SMS: 'SMS',
  };

  return labels[channel] ?? channel;
}

/**
 * What each audit status actually means, in the words an operator can act on.
 *
 * SENT is deliberately *not* "Gönderildi". The dispatcher writes it the moment
 * the transport accepts the request — for Resend, an HTTP 2xx on POST /emails —
 * and acceptance is not delivery. A message can be accepted and then bounce, be
 * suppressed, or sit in a delayed queue, and this platform stores no delivery
 * callback, so nothing in this table can ever say a message arrived. Reading
 * SENT as "delivered" is what turned a bounced provider invitation into a
 * successful-looking row, so the label now says exactly what the row knows.
 */
export function notificationStatusLabel(status: NotificationStatus | string): string {
  const labels: Record<string, string> = {
    PENDING: 'Sırada',
    SENT: 'Gönderim sağlayıcısına iletildi',
    FAILED: 'Başarısız',
  };

  return labels[status] ?? status;
}

/**
 * The one-line explanation the detail screen prints under the status, so the
 * distinction above survives outside this file.
 */
export function notificationStatusMeaning(status: NotificationStatus | string): string | null {
  switch (status) {
    case 'SENT':
      return 'Sağlayıcı gönderim isteğini kabul etti. Bu, alıcının kutusuna ulaştığı anlamına gelmez; sağlayıcının teslim bildirimi geldiğinde aşağıda görünür.';
    case 'PENDING':
      return 'Gönderim başlatıldı ve sonucu henüz kaydedilmedi.';
    case 'FAILED':
      return 'Sağlayıcı gönderimi kabul etmedi veya mesaj gönderilmeden önce reddedildi.';
    default:
      return null;
  }
}

export function notificationStatusBadgeClass(status: NotificationStatus | string): string {
  switch (status) {
    case 'SENT':
      return 'badge badge-good';
    case 'PENDING':
      return 'badge badge-warn';
    case 'FAILED':
      return 'badge badge-bad';
    default:
      return 'badge badge-muted';
  }
}

/**
 * A template name is a code-controlled literal, so an unrecognised one is shown
 * as-is rather than hidden — that is what keeps a row from an older build
 * readable instead of blank.
 */
export function notificationTemplateLabel(template: string): string {
  return NOTIFICATION_TEMPLATE_INFO[template]?.label ?? template;
}

export const PROVIDER_FINANCE_SORT_FIELDS = [
  'businessName',
  'currentBalance',
  'totalPaidAmount',
  'totalCreditsPurchased',
  'totalCreditsSpent',
  'totalCreditsRefunded',
  'manualNetCredits',
  'lastPaymentAt',
  'lastTransactionAt',
] as const;

export type ProviderFinanceSortField = (typeof PROVIDER_FINANCE_SORT_FIELDS)[number];

export type ProviderFinanceSortDirection = 'asc' | 'desc';

export type ProviderFinanceItem = {
  provider: {
    id: string;
    businessName: string;
    /** PROVIDERS_READ only, as is `email` (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001). */
    phone?: string;
    email?: string | null;
    status: ProviderStatus;
  };
  /** Package payments: FINANCE_READ's. */
  totalPaidAmount: number;
  lastPaymentAt: string | null;
  /*
   * Everything read from the provider's credit ledger: FINANCE_LEDGER_READ
   * only, all present or all absent (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002).
   */
  currentBalance?: number;
  totalCreditsPurchased?: number;
  totalCreditsSpent?: number;
  totalCreditsRefunded?: number;
  totalCreditsAdminGranted?: number;
  totalCreditsAdminDeducted?: number;
  manualNetCredits?: number;
  totalCreditsAdjusted?: number;
  lastTransactionAt?: string | null;
};

export type ProviderFinanceResponse = {
  items: ProviderFinanceItem[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
};

/** SHOWCASE-ALLOWANCE-002 — `GET /finance/offer-allowances`. */
export type OfferAllowanceCohortFigures = {
  grants: number;
  defined: number;
  usedTracked: number;
  usedLegacy: number;
  remainingUsable: number;
  remainingUsableViaOpenLeads: number;
  remainingUnusable: number;
  /** SHOWCASE-ALLOWANCE-004 — the part of `remainingUnusable` a super admin voided. */
  remainingVoided: number;
};

export type OfferAllowanceUsageFigures = {
  usages: number;
  credits: number;
  valuedCredits: number;
  unvaluedCredits: number;
  /** Kuruş; null when there are credits and none of them could be valued (N/A). */
  indicativeValueMinor: number | null;
};

export type OfferAllowanceUnplacedFigures = {
  pendingRights: number;
  pendingFreeOffers: number;
  expiredRights: number;
  expiredFreeOffers: number;
};

export type OfferAllowanceReportGroupBy = 'day' | 'month' | 'year';

export type OfferAllowanceReport = {
  range: { from: string | null; to: string | null; groupBy: OfferAllowanceReportGroupBy; timezone: string };
  filters: { packageId: string | null; providerId: string | null; categoryId: string | null };
  timeBases: { cohort: string; usage: string; unplaced: string; valuation: string };
  cohort: OfferAllowanceCohortFigures;
  usage: OfferAllowanceUsageFigures;
  /** Absent (null) under a category filter: an unplaced right has no category yet. */
  unplaced: OfferAllowanceUnplacedFigures | null;
  valuation: {
    method: string;
    months: Array<{
      month: string;
      usages: number;
      credits: number;
      purchases: number;
      paidAmountMinor: number | null;
      soldCredits: number | null;
      perCreditMinor: number | null;
    }>;
    listPriceReference: {
      basis: string;
      packages: number;
      minPerCreditMinor: number;
      maxPerCreditMinor: number;
      lowValueMinor: number;
      highValueMinor: number;
    } | null;
  };
  integrity: { zeroAllowancePlacements: number; placementsWithoutGrant: number; voidGrants: number };
  byPackage: Array<{
    package: { id: string; name: string | null };
    cohort: OfferAllowanceCohortFigures;
    usage: OfferAllowanceUsageFigures;
    unplaced?: OfferAllowanceUnplacedFigures;
  }>;
  byCategory: Array<{
    category: { id: string; name: string | null };
    cohort: OfferAllowanceCohortFigures;
    usage: OfferAllowanceUsageFigures;
  }>;
  byProvider: {
    items: Array<{
      provider: { id: string; businessName: string | null };
      cohort: OfferAllowanceCohortFigures;
      usage: OfferAllowanceUsageFigures;
    }>;
    total: number;
    page: number;
    pageSize: number;
    hasNextPage: boolean;
  };
  cohortByPeriod: Array<OfferAllowanceCohortFigures & { bucket: string }>;
  usageByPeriod: Array<OfferAllowanceUsageFigures & { bucket: string }>;
};

export type FinanceAnalyticsGroupBy = 'day' | 'month' | 'year';

export type FinanceAnalyticsBucket = {
  key: string;
  label: string;
  start: string;
  end: string;
  paidRevenue: number;
  paidPackageCount: number;
  soldCredits: number;
  spentCredits: number;
  refundedCredits: number;
  adminGrantedCredits: number;
  adminDeductedCredits: number;
};

export type FinanceAnalyticsTotals = {
  paidRevenue: number;
  paidPackageCount: number;
  soldCredits: number;
  spentCredits: number;
  refundedCredits: number;
  adminGrantedCredits: number;
  adminDeductedCredits: number;
};

export type FinanceAnalyticsResponse = {
  range: {
    from: string;
    to: string;
    groupBy: FinanceAnalyticsGroupBy;
  };
  totals: FinanceAnalyticsTotals;
  buckets: FinanceAnalyticsBucket[];
};

export type FinanceSummary = {
  revenue: {
    totalRevenuePaid: number;
    todayRevenuePaid: number;
    monthRevenuePaid: number;
  };
  packagePurchases: {
    totalPackagePurchases: number;
    paidPackagePurchases: number;
    pendingPackagePurchases: number;
    cancelledPackagePurchases: number;
    failedPackagePurchases: number;
    expiredPackagePurchases: number;
    refundedPackagePurchases: number;
  };
  credits: {
    totalCreditsSold: number;
    totalCreditsSpent: number;
    totalCreditsRefunded: number;
    totalCreditsAdminGranted: number;
    totalCreditsAdminDeducted: number;
    totalCreditsAdjusted: number;
    totalActiveProviderCreditBalance: number;
  };
  /** The latest ledger rows: FINANCE_LEDGER_READ only; absent otherwise (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
  recentTransactions?: FinanceSummaryRecentTransaction[];
  recentPurchases: FinanceSummaryRecentPurchase[];
};

export function statusLabel(status: string) {
  const labels: Record<string, string> = {
    SUBMITTED: 'Gönderildi',
    IN_REVIEW: 'İncelemede',
    APPROVED: 'Onaylandı',
    REJECTED: 'Reddedildi',
    CANCELLED: 'İptal',
    VIEWED: 'Görüntülendi',
    SHORTLISTED: 'Kısa listede',
    ACCEPTED: 'Kabul edildi',
    WITHDRAWN: 'Geri çekildi',
    EXPIRED: 'Süresi doldu',
    PENDING_REVIEW: 'İnceleme bekliyor',
    PENDING: 'Bekliyor',
    PAID: 'Ödendi',
    FAILED: 'Başarısız',
    SUSPENDED: 'Askıya alındı',
    REFUNDED: 'İade edildi',
    DRAFT: 'Taslak',
  };

  return labels[status] ?? status;
}

export function requestStatusLabel(status: string) {
  const labels: Record<string, string> = {
    DRAFT: 'Taslak',
    SUBMITTED: 'Yeni Talep',
    IN_REVIEW: 'İncelemede',
    APPROVED: 'Onaylandı',
    MATCHED: 'Eşleşti',
    COMPLETED: 'Tamamlandı',
    REJECTED: 'Reddedildi',
    CANCELLED: 'İptal Edildi',
    EXPIRED: 'Süresi Doldu',
    MATCH_REVIEW: 'Eşleşme İncelemesi',
  };

  return labels[status] ?? statusLabel(status);
}

export function qualityLabel(label: string) {
  const labels: Record<string, string> = {
    HIGH: 'Yüksek',
    MEDIUM: 'Orta',
    LOW: 'Düşük',
  };

  return labels[label] ?? label;
}

export function qualityBadgeClass(label: string) {
  switch (label) {
    case 'HIGH':
      return 'badge badge-good';
    case 'MEDIUM':
      return 'badge badge-warn';
    case 'LOW':
      return 'badge badge-bad';
    default:
      return 'badge';
  }
}

export function statusBadgeClass(status: string) {
  switch (status) {
    case 'APPROVED':
    case 'ACCEPTED':
    case 'MATCHED':
    case 'COMPLETED':
    case 'PAID':
      return 'badge badge-good';
    case 'PENDING':
    case 'PENDING_REVIEW':
    case 'IN_REVIEW':
    case 'SUBMITTED':
    case 'VIEWED':
    case 'SHORTLISTED':
    case 'DRAFT':
      return 'badge badge-warn';
    case 'REJECTED':
    case 'FAILED':
    case 'CANCELLED':
    case 'SUSPENDED':
    case 'EXPIRED':
    case 'WITHDRAWN':
    case 'REFUNDED':
      return 'badge badge-bad';
    default:
      return 'badge';
  }
}

export function refundActionLabel(action: string) {
  const labels: Record<string, string> = {
    FULL_REFUND: 'İade edilecek',
    NO_REFUND: 'İade yok',
  };

  return labels[action] ?? action;
}

export function refundActionBadgeClass(action: string) {
  switch (action) {
    case 'FULL_REFUND':
      return 'badge badge-good';
    case 'NO_REFUND':
      return 'badge badge-muted';
    default:
      return 'badge';
  }
}

export function customerOriginLabel(origin: CustomerOrigin | null | undefined): string {
  if (!origin) return 'Bilinmiyor';
  const labels: Record<CustomerOrigin, string> = {
    REGISTERED: 'Normal kayıt',
    AUTO_CREATED_REQUEST: 'Otomatik oluşturulan müşteri',
    ADMIN_CREATED: 'Admin oluşturdu',
    IMPORTED: 'İçe aktarıldı',
  };
  return labels[origin];
}

export function customerOriginBadgeClass(origin: CustomerOrigin | null | undefined): string {
  switch (origin) {
    case 'REGISTERED':
      return 'badge badge-good';
    case 'AUTO_CREATED_REQUEST':
      return 'badge badge-warn';
    case 'ADMIN_CREATED':
      return 'badge';
    case 'IMPORTED':
      return 'badge badge-muted';
    default:
      return 'badge badge-muted';
  }
}

/**
 * A breakdown's rows in the order the model defines them. The API stores the
 * breakdown as jsonb, which re-orders object keys (shorter first), so the
 * order a row arrives in says nothing; the screen keeps one order instead —
 * the current model's four components, then the original model's rows for a
 * request scored before it, then anything newer, as it came.
 */
const QUALITY_BREAKDOWN_ORDER = [
  'descriptionDepth',
  'optionalAnswers',
  'budget',
  'timing',
  'phonePresent',
  'namePresent',
  'cityDistrictPresent',
  'locationDetailPresent',
  'budgetPresent',
  'preferredDatePresent',
  'urgencyPresent',
  'descriptionDetailed',
  'requiredAnswersComplete',
  'optionalAnswersCompleted',
];

export function orderedQualityBreakdown<T>(breakdown: Record<string, T>): Array<[string, T]> {
  const rank = (key: string) => {
    const index = QUALITY_BREAKDOWN_ORDER.indexOf(key);
    return index === -1 ? QUALITY_BREAKDOWN_ORDER.length : index;
  };
  return Object.entries(breakdown).sort(([a], [b]) => rank(a) - rank(b));
}

/** Why a row scored what it did, from the counts the current model stores. */
export function qualityBreakdownDetail(component: QualityBreakdownComponent): string | null {
  if (component.notApplicableReason === 'REQUIRED_FIELD') return 'Kategoride zorunlu alan — puanlanmaz';
  if (component.notApplicableReason === 'NO_VISIBLE_OPTIONAL_QUESTIONS') return 'Görünür isteğe bağlı soru yok';
  if (typeof component.meaningfulWords === 'number') return `${component.meaningfulWords} anlamlı kelime`;
  if (typeof component.visible === 'number' && typeof component.answered === 'number') {
    return `${component.answered}/${component.visible} soru yanıtlandı`;
  }
  if (component.basis === 'DATES') return 'Tarih aralığı verildi';
  if (component.basis === 'URGENCY') return 'Yalnız aciliyet seçildi';
  if (component.basis === 'NONE') return 'Zaman bilgisi yok';
  return null;
}

export function qualityBreakdownLabel(key: string) {
  const labels: Record<string, string> = {
    phonePresent: 'Telefon bilgisi',
    namePresent: 'Müşteri adı',
    cityDistrictPresent: 'İl / ilçe',
    locationDetailPresent: 'Konum detayı',
    budgetPresent: 'Bütçe',
    preferredDatePresent: 'Tercih tarihi',
    urgencyPresent: 'Aciliyet',
    descriptionDetailed: 'Açıklama detayı',
    requiredAnswersComplete: 'Zorunlu yanıtlar',
    optionalAnswersCompleted: 'Opsiyonel yanıtlar',
    // QUALITY-SCORE-001; the keys above stay for original-model rows.
    descriptionDepth: 'Açıklamanın ayrıntısı',
    optionalAnswers: 'İsteğe bağlı sorular',
    budget: 'Bütçe',
    timing: 'Zamanlama',
  };

  if (labels[key]) return labels[key];

  const spaced = key.replace(/([A-Z])/g, ' $1').toLowerCase().trim();
  return spaced.charAt(0).toLocaleUpperCase('tr-TR') + spaced.slice(1);
}

// `min` and `max` are stored as minor-unit integers (kuruş for TRY). `formatPrice`
// converts them to the human readable amount with two fractional digits.
export function formatBudgetRange(min: number | null, max: number | null, currency: string = 'TRY') {
  if (min === null && max === null) {
    return 'Belirtilmedi';
  }

  if (min !== null && max !== null) {
    if (min === max) {
      return formatPrice(min, currency);
    }
    return `${formatPrice(min, currency)} – ${formatPrice(max, currency)}`;
  }

  if (min !== null) {
    return `≥ ${formatPrice(min, currency)}`;
  }

  return `≤ ${formatPrice(max as number, currency)}`;
}

/**
 * The stored urgency code in the words an operator reads.
 *
 * Same shared table as the web app and the API's e-mail templates — see
 * @taktic/shared/urgency for why there is only one. `-` for anything it does
 * not know, never the raw code.
 */
export function urgencyLabel(urgency: string | null) {
  return sharedUrgencyLabel(urgency) ?? '-';
}

export function creditTxnTypeLabel(type: string) {
  const labels: Record<string, string> = {
    ADMIN_GRANT: 'Yönetici eklemesi',
    ADMIN_DEDUCT: 'Yönetici düşüşü',
    PACKAGE_PURCHASE: 'Paket alımı',
    OFFER_SPEND: 'Teklif harcaması',
    OFFER_REFUND: 'Teklif iadesi',
    ADJUSTMENT: 'Düzeltme',
    CAMPAIGN_GRANT: 'Promosyon kredisi',
    CAMPAIGN_EXPIRE: 'Promosyon süresi doldu',
    CAMPAIGN_REVOKE: 'Promosyon geri alındı',
  };

  return labels[type] ?? type;
}

// `amountMinor` is the monetary value in the currency's minor unit (e.g. kuruş for TRY,
// cents for USD/EUR). The function converts it back to a human-readable string with
// two fractional digits, matching the storage contract used across the platform.
// Example: formatPrice(49900, 'TRY') -> "₺499,00"
export function formatPrice(amountMinor: number, currency: string = 'TRY') {
  const major = amountMinor / 100;
  try {
    return new Intl.NumberFormat('tr-TR', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(major);
  } catch {
    return `${major.toFixed(2)} ${currency}`;
  }
}

// Form-side money parsing and formatting live in @taktic/shared (`money.ts`):
// `parseTurkishLiraToMinor` and `formatMinorAsTurkishLiraInput`. One parser for
// every admin form that takes a lira amount, and no floating point in any of
// them.

/**
 * Re-exported from @taktic/shared rather than reimplemented.
 *
 * These used to call `toLocaleDateString('tr-TR', …)` with no `timeZone`, which
 * means "whatever zone this process is in". The server renders in the
 * container's UTC and the browser re-renders in the visitor's UTC+3, so the two
 * produced different text for the same instant and React tore the tree down on
 * hydration. The shared implementation pins both the zone and the locale, so
 * SSR and the first client render agree by construction.
 */
export { formatDate, formatDateRange, formatDateTime, formatTime } from '@taktic/shared';

/**
 * Carries the HTTP status so callers can map an upstream 404 onto Next's
 * notFound() instead of letting it bubble up as a generic 500.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(body || `API request failed with status ${status}`);
    this.name = 'ApiError';
  }
}

/** The short machine code on an API refusal, when there is one. */
function readErrorCode(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    return typeof parsed?.code === 'string' ? parsed.code : null;
  } catch {
    return null;
  }
}

/**
 * A 409 from the API, with its machine code when it sent one (`code: null`
 * for a bare 409). Null for anything that is not a 409.
 */
export function readConflict(error: unknown): { code: string | null } | null {
  if (!(error instanceof ApiError) || error.status !== 409) {
    return null;
  }

  return { code: readErrorCode(error.body) };
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const cookieHeader = (await cookies()).toString();
  const response = await fetch(`${apiUrl}${path}`, {
    ...init,
    cache: 'no-store',
    headers: {
      'content-type': 'application/json',
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
      ...init?.headers,
    },
  });

  if (!response.ok) {
    /*
     * Three refusals, two destinations (PR-0).
     *
     * 401 — no usable session — is the sign-in form's, as it always was. A 403
     * splits in two, and the API says which (`admin-access.guard.ts`):
     *
     *   NOT_STAFF  a customer's or a provider's session asking for an admin
     *              screen. They are signed in as the wrong kind of account, so
     *              the sign-in form is still the right answer — and this is the
     *              behaviour that existed before permissions did.
     *   otherwise  a staff account missing a role or a permission. Sending that
     *              to the sign-in form is a loop: they are already past it,
     *              signing in again changes nothing, and nothing explains why.
     *
     * A 403 with no readable code falls to `/yetkisiz`, which is the safer of
     * the two: it explains rather than asking for credentials the caller
     * already presented.
     */
    if (response.status === 401) {
      redirect('/login');
    }

    if (response.status === 403) {
      redirect(readErrorCode(await response.text()) === 'NOT_STAFF' ? '/login' : '/yetkisiz');
    }

    throw new ApiError(response.status, await response.text());
  }

  // A 204 (the recipient delete) has no body to parse.
  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

/**
 * Runs a fetch and turns an upstream "not found" into a proper 404 page.
 * Used by detail screens so a bad id (or a path like /providers/new that falls
 * through to the dynamic [id] route) never renders a server-error screen.
 */
export async function fetchOrNotFound<T>(loader: () => Promise<T>): Promise<T> {
  try {
    return await loader();
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
      notFound();
    }

    throw error;
  }
}

/** Every capability the API may ask of a staff account (PR-0 catalogue). */
export type AdminPermission = string;

export type AdminSession = {
  user: AuthUser;
  isSuperAdmin: boolean;
  permissions: AdminPermission[];
  /** The same question the API's PermissionsGuard asks, asked from a screen. */
  can: (...required: AdminPermission[]) => boolean;
};

/**
 * Who is looking at this screen, and what they may do — from the API, never
 * from a guess about their role.
 *
 * `GET /admin/me/permissions` is the single source (design D13): the route
 * guard, this call, the sidebar and every button answer from the same response,
 * so a hidden control and a refused request are two views of one fact.
 *
 * Two different refusals, deliberately:
 *
 *   not staff at all  → /login, because there is nothing here for them and the
 *                       likely truth is that they are signed in as somebody else.
 *   staff, wrong      → /yetkisiz, because bouncing them to a login form they
 *   permission          are already past is a loop, not an explanation.
 *
 * Pass the permission a page needs and it is checked before anything renders;
 * pass nothing and the page only requires panel access.
 */
/**
 * The session's capabilities, or null — never a redirect.
 *
 * The root layout renders on every page including `/login`, where there is no
 * session at all, so it cannot use `requireAdmin`: a redirect to `/login` from
 * the layout of `/login` is an infinite loop. This asks the same question and
 * answers "nobody" instead of navigating, which is exactly what a sidebar needs
 * — it has nothing to show a signed-out visitor and nothing to say about it.
 *
 * It deliberately swallows every failure. A sidebar that throws takes the whole
 * panel down over a transport hiccup; a sidebar that renders empty is a bad
 * minute, and the page itself still gates on `requireAdmin`.
 */
export async function readAdminAccess(): Promise<{
  isSuperAdmin: boolean;
  permissions: AdminPermission[];
} | null> {
  try {
    const cookieHeader = (await cookies()).toString();
    if (!cookieHeader) {
      return null;
    }

    const response = await fetch(`${apiUrl}/admin/me/permissions`, {
      cache: 'no-store',
      headers: { 'content-type': 'application/json', cookie: cookieHeader },
    });

    if (!response.ok) {
      return null;
    }

    const body = (await response.json()) as { isSuperAdmin: boolean; permissions: AdminPermission[] };
    return { isSuperAdmin: body.isSuperAdmin === true, permissions: body.permissions ?? [] };
  } catch {
    return null;
  }
}

/**
 * Who is signed in — a name and an address, for the sidebar's account block.
 *
 * Identity only. What the session may do is `readAdminAccess`'s question and
 * nobody else's; this does not look at a role or a permission, so it cannot
 * become a second answer to it. Like `readAdminAccess` it never redirects and
 * swallows every failure: the block then shows the role line alone.
 */
export async function readAdminIdentity(): Promise<{ name: string | null; email: string | null } | null> {
  try {
    const cookieHeader = (await cookies()).toString();
    if (!cookieHeader) {
      return null;
    }

    const response = await fetch(`${apiUrl}/auth/me`, {
      cache: 'no-store',
      headers: { 'content-type': 'application/json', cookie: cookieHeader },
    });

    if (!response.ok) {
      return null;
    }

    const body = (await response.json()) as Partial<AuthUser>;
    return { name: body.name ?? null, email: body.email ?? null };
  } catch {
    return null;
  }
}

/**
 * The operator's catalogue for a *filter* — draft categories included, and an
 * empty list rather than a refusal when this session may not see them.
 *
 * Several screens that have nothing to do with the catalogue still need its
 * names: the offers, requests and providers lists label and filter by category,
 * and a provider's bindings may point at a category the marketplace has not
 * released. Requiring `CATALOG_READ` for those screens would say "you cannot
 * look at offers unless you may see next quarter's catalogue", which is the
 * wrong coupling — so a session without it gets a shorter dropdown and the page
 * it actually came for.
 *
 * A raw fetch rather than `apiFetch`, deliberately: `apiFetch` turns a 403 into
 * a redirect, and catching a redirect to ignore it is how a real refusal
 * elsewhere gets swallowed by accident. This asks the question and answers it.
 */
export async function listCatalogueForFilter(): Promise<Category[]> {
  try {
    const cookieHeader = (await cookies()).toString();
    const response = await fetch(`${apiUrl}/admin/categories`, {
      cache: 'no-store',
      headers: { 'content-type': 'application/json', ...(cookieHeader ? { cookie: cookieHeader } : {}) },
    });

    if (!response.ok) {
      return [];
    }

    return (await response.json()) as Category[];
  } catch {
    return [];
  }
}

export async function requireAdmin(...required: AdminPermission[]): Promise<AdminSession> {
  const [user, access] = await Promise.all([
    apiFetch<AuthUser>('/auth/me'),
    // A 403 here means "not staff, or staff with no live role": apiFetch sends
    // those to /login, which is the right destination for both.
    apiFetch<{ role: UserRole; isSuperAdmin: boolean; permissions: AdminPermission[] }>(
      '/admin/me/permissions',
    ),
  ]);

  const held = new Set(access.permissions);
  const can = (...names: AdminPermission[]) =>
    access.isSuperAdmin || names.every((name) => held.has(name));

  if (required.length > 0 && !can(...required)) {
    redirect('/yetkisiz');
  }

  return { user, isSuperAdmin: access.isSuperAdmin, permissions: access.permissions, can };
}

/**
 * Admits a SUPER_ADMIN and sends every other staff account to /yetkisiz.
 *
 * For the root screens (roles, creating staff accounts): their capabilities
 * are not `AdminPermission` values, so `requireAdmin(permission)` cannot
 * express them (RG-7 §12.1). The API refuses the same calls with
 * `@Roles(SUPER_ADMIN)`; this makes the screen say so before it renders
 * instead of after its first request.
 */
export async function requireSuperAdmin(): Promise<AdminSession> {
  const session = await requireAdmin();
  if (!session.isSuperAdmin) {
    redirect('/yetkisiz');
  }
  return session;
}

/** One recorded change to an operations setting. */
export type OperationsSettingsChange = {
  id: string;
  setting: string;
  /** Null on the first save, when the effective value was the product default. */
  previousValue: string | null;
  newValue: string;
  createdAt: string;
  changedBy: { id: string; name: string | null } | null;
};

export type OperationsSettings = {
  /** False until an operator has saved once; the value below is the default. */
  configured: boolean;
  unviewedOfferRefundWindowHours: number;
  minUnviewedOfferRefundWindowHours: number;
  maxUnviewedOfferRefundWindowHours: number;
  defaultUnviewedOfferRefundWindowHours: number;
  /** The exact sentence a provider is shown for an offer created right now. */
  unviewedOfferRefundNotice: string;
  updatedAt: string | null;
  updatedBy: { id: string; name: string | null } | null;
  recentChanges: OperationsSettingsChange[];
};

export const OPERATIONS_SETTING_LABELS: Record<string, string> = {
  unviewedOfferRefundWindowHours: 'Görüntülenmeyen teklif için kredi iade süresi (saat)',
  entitlementRenewalSchedulerEnabled: 'Paket yenileme işi',
  unviewedOfferRefundSchedulerEnabled: 'Görüntülenmeyen teklif iade işi',
  requestExpirySchedulerEnabled: 'Talep süresi dolum işi',
  requestReminderSchedulerEnabled: 'Talep hatırlatma işi',
  showcaseLeadSlaSchedulerEnabled: 'Vitrin talebi yanıt süresi işi',
  showcasePlacementExpirySchedulerEnabled: 'Vitrin yerleşimi süre dolumu işi',
  marketplaceAutoPublishEnabled: 'Pazar taleplerinin otomatik yayını',
  providerReviewsEnabled: 'Hizmet veren değerlendirmeleri',
};

/* ---- scheduled jobs ------------------------------------------------------ */

/**
 * The background jobs a super admin switches on and off.
 *
 * The keys are the API's, verbatim: they are the path segment a toggle posts
 * to and the identity the audit trail keeps, so they are never translated. The
 * Turkish copy lives below, next to the rest of this panel's copy.
 *
 * This list mirrors `SCHEDULER_JOB_KEYS` on the API side, and the mirroring is
 * checked by the type below rather than by anybody remembering: a job the API
 * returns and this panel has no copy for renders an undefined name, so adding
 * one there means adding one here.
 */
export const SCHEDULER_JOB_KEYS = [
  'entitlement-renewal',
  'unviewed-offer-refund',
  'request-expiry',
  'request-reminder',
  'showcase-lead-sla',
  'showcase-placement-expiry',
] as const;

export type SchedulerJobKey = (typeof SCHEDULER_JOB_KEYS)[number];

/**
 * One recorded execution of a job, from the API's `SchedulerRun` table
 * (OPS-SCHEDULER-RUN-PERSISTENCE-001) — the same after a restart and from
 * every instance. RUNNING with no `finishedAt` is a run in progress, or one
 * whose process stopped before its end was recorded.
 */
export type SchedulerRunRecord = {
  id: string;
  status: 'RUNNING' | 'SUCCESS' | 'FAILED';
  trigger: 'SCHEDULER' | 'MANUAL';
  startedAt: string;
  finishedAt: string | null;
  /** Counts only — never an id, an address or a provider's error text. */
  summary: string | null;
  /**
   * The error's class name on a FAILED run; `PROCESS_INTERRUPTED` when the
   * run's lease ran out and the recovery closed it (ADMIN-BACKEND-TRUTH-002).
   */
  errorCode: string | null;
  /** The run's last sign of life; null on rows from before heartbeats. */
  heartbeatAt?: string | null;
  /** Who ran a MANUAL run. */
  actor?: { id: string; name: string | null } | null;
};

export type SchedulerJob = {
  key: SchedulerJobKey;
  enabled: boolean;
  /** The deployment's schedule. Shown, never edited here. */
  cron: string;
  /** True for the two jobs whose passes move credits. */
  movesMoney: boolean;
  /** The job's most recent recorded scheduled run, or null when none has been recorded. */
  lastRun: SchedulerRunRecord | null;
  /** Only on a job that can be run by hand (the refund scan): its last hand-run, or null. */
  lastManualRun?: SchedulerRunRecord | null;
};

export type SchedulerSettings = {
  jobs: SchedulerJob[];
  recentChanges: OperationsSettingsChange[];
};

/**
 * What each job is, in one line, and what switching it on actually starts.
 *
 * `impact` is written for somebody deciding whether to flip the switch during
 * an incident, so it says what the job *does to the data* rather than what it
 * is called. The two that move credits say so first.
 */
export const SCHEDULER_JOB_COPY: Record<
  SchedulerJobKey,
  {
    name: string;
    impact: string;
    confirmation?: string;
    /**
     * What switching the job *off* holds back, for the jobs whose silence
     * costs somebody money or credit (ADMIN-DESTRUCTIVE-CONFIRMATION-001
     * Paket A). A job with this sentence asks before it is switched off, and
     * `toggleSchedulerAction` demands the `scheduler.disable` proof for it.
     */
    disableConfirmation?: string;
  }
> = {
  'entitlement-renewal': {
    name: 'Paket yenileme',
    impact:
      'Süresi dolan dönemsel paketleri yeniler veya sona erdirir; yenileme tahsilatı başlatır.',
    confirmation:
      'Bu iş para hareketi üretir: açtığınızda, dönem sonu gelen paketler için yenileme ' +
      'denemesi başlar ve hizmet verenlerin erişim süresi buna göre değişir.',
    disableConfirmation:
      'Kapattığınızda yenileme tahsilatı, dönem yenileme ve süre sonu işleri durur: iş yeniden ' +
      'açılana kadar dönem sonu gelen paketler için tahsilat denenmez, paketler yenilenmez ve ' +
      'sona erdirilmez.',
  },
  'unviewed-offer-refund': {
    name: 'Görüntülenmeyen teklif iadesi',
    impact:
      'Müşterinin süresi içinde açmadığı teklifler için hizmet verenin teklif kredisini iade eder.',
    confirmation:
      'Bu iş kredi hareketi üretir: açtığınızda, iade süresi dolmuş görüntülenmemiş teklifler ' +
      'için krediler hizmet verenlere geri yüklenir ve iade e-postası gönderilir.',
    disableConfirmation:
      'Kapattığınızda görüntülenmeyen teklifler için hak edilen kredi iadeleri otomatik yapılmaz; ' +
      'iş yeniden açılana kadar gecikir. Bu sürede iadeler yalnız “İade taraması” ekranından ' +
      'elle çalıştırılabilir.',
  },
  'request-expiry': {
    name: 'Talep süresi dolumu',
    impact:
      '14 gündür açık olan onaylı talepleri kapatır; müşteriye ve teklif vermiş hizmet ' +
      'verenlere bilgilendirme e-postası gönderir.',
  },
  'request-reminder': {
    name: 'Talep hatırlatması',
    impact:
      '7 gündür teklif almamış onaylı talepler için müşteriye tek bir hatırlatma e-postası ' +
      'gönderir.',
  },
  'showcase-lead-sla': {
    name: 'Vitrin talebi yanıt süresi',
    // Written for somebody deciding during an incident: what it does to the
    // data, and — just as important — what it deliberately does not do.
    impact:
      'Kart sahibinin taahhüt ettiği süre içinde yanıtlanmayan vitrin taleplerini “süre doldu” ' +
      'olarak işaretler ve müşteriye kararını sorar. Talebi kendiliğinden genel pazara açmaz; ' +
      'bunu yalnız müşterinin kendi kararı yapar. 14 gün karar verilmeyen talepler kapanır.',
  },
  'showcase-placement-expiry': {
    name: 'Vitrin yerleşimi süre dolumu',
    impact:
      'Satın alınan süresi biten vitrin yerleşimlerini kapatır ve kartı sonraki paket için ' +
      'serbest bırakır. Yayın açısından gerekli değildir: ana sayfa süreyi kendisi kontrol ' +
      'eder, bu yüzden iş kapalıyken de süresi dolmuş bir kart gösterilmez.',
  },
};

/* ---- marketplace auto-publish ------------------------------------------- */

/**
 * The switch that decides whether a submitted marketplace request waits for a
 * moderator or goes straight to the matching providers. Read and written on
 * its own endpoint; the change list is the same audit shape the other
 * operations settings use.
 */
export type MarketplacePublishSettings = {
  enabled: boolean;
  recentChanges: OperationsSettingsChange[];
};

/**
 * The campaign engine's switch (CMP-004 S4): the same shape as the
 * auto-publish one, on `/operations-settings/campaign-engine`. Off by
 * default and read fail-closed by every engine path; only a SUPER_ADMIN
 * reads or writes it, and the screen asks for an explicit confirmation.
 */
export type CampaignEngineSettings = {
  enabled: boolean;
  recentChanges: OperationsSettingsChange[];
};

/**
 * The provider-review switch: the same shape as the auto-publish one, on
 * its own endpoint (`/operations-settings/provider-reviews`). Off by
 * default and fail-closed on the API side; only a SUPER_ADMIN reads or
 * writes it, which is every operator this app admits.
 */
export type ProviderReviewSettings = MarketplacePublishSettings;
/** REL-002 Faz 3: the customer service-issue switch, same shape. */
export type ServiceIssueSettings = MarketplacePublishSettings;

/* ---- provider reviews ---------------------------------------------------- */

// The reasons, resolutions, actions and their labels live in `./reviews`,
// which is client-safe (the moderation form is a Client Component and cannot
// pull in this module's next/headers import). Re-exported here so server code
// keeps one import.
export * from './reviews';

/** The provider's own figures — every live review, no public threshold. */
export type ReviewSummary = {
  count: number;
  average: number | null;
  distribution: Record<'1' | '2' | '3' | '4' | '5', number>;
};

/** One row of the provider's list, as the operator reads it through the provider route. */
export type ProviderReviewItem = {
  id: string;
  rating: number;
  comment: string | null;
  commentRemoved: boolean;
  createdAt: string;
  request: { id: string; requestNumber: string | null; categoryName: string };
  myReport: {
    reason: ReviewReportReason;
    createdAt: string;
    resolution: ReviewReportResolution | null;
  } | null;
};

export type ProviderReviewsPage = {
  summary: ReviewSummary;
  items: ProviderReviewItem[];
  nextCursor: string | null;
};

/** One report on the operator's queue, with enough of its review to triage it. */
export type ReviewReportQueueItem = {
  report: {
    id: string;
    reason: ReviewReportReason;
    note: string | null;
    createdAt: string;
    resolvedAt: string | null;
    resolution: ReviewReportResolution | null;
  };
  review: {
    id: string;
    rating: number;
    commentExcerpt: string;
    commentRemoved: boolean;
    removed: boolean;
    createdAt: string;
  };
  provider: { id: string; businessName: string };
  request: { id: string; requestNumber: string | null; categoryName: string };
  lastDecision: {
    action: ReviewModerationAction;
    reason: ReviewReportReason | null;
    createdAt: string;
  } | null;
};

export type ReviewReportQueue = {
  items: ReviewReportQueueItem[];
  nextCursor: string | null;
};

/**
 * Everything an operator may see about one review: the text even after its
 * removal, the customer's name, every report with its note, and the log.
 */
export type AdminReviewDetail = {
  id: string;
  rating: number;
  comment: string | null;
  commentRemoved: boolean;
  commentRemovedAt: string | null;
  removed: boolean;
  removedAt: string | null;
  createdAt: string;
  provider: { id: string; businessName: string };
  request: {
    id: string;
    requestNumber: string | null;
    categoryName: string;
    city: string;
    district: string;
    customerName: string;
  };
  reports: Array<{
    id: string;
    reason: ReviewReportReason;
    note: string | null;
    createdAt: string;
    resolvedAt: string | null;
    resolution: ReviewReportResolution | null;
    resolutionNote: string | null;
    reporter: { id: string; businessName: string };
    resolvedBy: { id: string; name: string | null } | null;
  }>;
  moderation: Array<{
    id: string;
    action: ReviewModerationAction;
    reason: ReviewReportReason | null;
    note: string | null;
    createdAt: string;
    performedBy: { id: string; name: string | null };
  }>;
};

/** The customer's review state for one request, as the operator reads it on the request screen. */
export type CustomerReviewState = {
  eligibility: 'ok' | 'disabled' | 'not-completed' | 'window-closed' | 'already-reviewed' | 'removed';
  windowEndsAt: string | null;
  provider: { id: string; businessName: string } | null;
  review: {
    id: string;
    rating: number;
    comment: string | null;
    createdAt: string;
    commentRemoved: boolean;
    removed: boolean;
    removalReason: ReviewReportReason | null;
  } | null;
};

/* ---- request reports ----------------------------------------------------- */

/**
 * A provider's reason for reporting a request. The same seven keys double as
 * the operator's removal reasons, so a reporter's reason can be carried over
 * one-to-one when the report is upheld.
 */
export const REPORT_REASON_KEYS = [
  'SPAM',
  'FAKE_OR_TEST',
  'CONTAINS_CONTACT_INFO',
  'WRONG_CATEGORY',
  'INAPPROPRIATE_CONTENT',
  'DUPLICATE',
  'OTHER',
] as const;

export type ReportReason = (typeof REPORT_REASON_KEYS)[number];
export type RemovalReason = ReportReason;

export type RequestReportResolution = 'DISMISSED' | 'REQUEST_REMOVED';

/**
 * The operator's spelling of a reporter's reason. Mirrors the API's
 * `REPORT_REASON_ADMIN_LABELS` (`request-report-copy.ts`), copied because the
 * admin app cannot import the API. Shown to operators only.
 */
export const REPORT_REASON_ADMIN_LABELS: Record<ReportReason, string> = {
  SPAM: 'Spam / anlamsız',
  FAKE_OR_TEST: 'Sahte / deneme',
  CONTAINS_CONTACT_INFO: 'İletişim bilgisi içeriyor',
  WRONG_CATEGORY: 'Yanlış kategori',
  INAPPROPRIATE_CONTENT: 'Uygunsuz içerik',
  DUPLICATE: 'Mükerrer',
  OTHER: 'Diğer',
};

/**
 * What the customer is told when their request is removed — the exact sentence
 * the API stores as the request's rejection reason and mails out. Mirrors the
 * API's `REMOVAL_REASON_CUSTOMER_LABELS`; shown beside each removal option so
 * the operator sees the words the customer will read before choosing them.
 */
export const REMOVAL_REASON_CUSTOMER_LABELS: Record<RemovalReason, string> = {
  SPAM: 'Talep içeriği platform kurallarına uygun bulunmadı',
  FAKE_OR_TEST: 'Talep gerçek bir hizmet ihtiyacı olarak değerlendirilemedi',
  CONTAINS_CONTACT_INFO: 'Talep metninde iletişim bilgisi paylaşımı',
  WRONG_CATEGORY: 'Talep seçilen hizmet kategorisine uygun değil',
  INAPPROPRIATE_CONTENT: 'Talep içeriği uygunsuz bulundu',
  DUPLICATE: 'Aynı hizmet için birden fazla talep açılmış',
  OTHER: 'Talep platform kurallarına uygun bulunmadı',
};

export const REPORT_RESOLUTION_LABELS: Record<RequestReportResolution, string> = {
  DISMISSED: 'Uygun bulundu',
  REQUEST_REMOVED: 'Talep kaldırıldı',
};

export function reportReasonLabel(reason: string): string {
  return (REPORT_REASON_ADMIN_LABELS as Record<string, string>)[reason] ?? reason;
}

export function reportResolutionLabel(resolution: string): string {
  return (REPORT_RESOLUTION_LABELS as Record<string, string>)[resolution] ?? resolution;
}

/** One row of the operator's report queue: a request, with its reports folded in. */
export type RequestReportQueueItem = {
  request: {
    id: string;
    requestNumber: string | null;
    status: ServiceRequestStatus;
    categoryName: string;
    city: string;
    district: string;
    submittedAt: string;
    descriptionExcerpt: string;
  };
  reportCount: number;
  reasons: ReportReason[];
  reporters: Array<{ id: string; businessName: string }>;
  firstReportedAt: string;
  lastResolution: { resolution: RequestReportResolution; resolvedAt: string } | null;
  /**
   * Derived by the API, never stored: the last decision removed the request
   * and an operator has since put it back.
   */
  reopened: boolean;
};

export type RequestReportQueue = {
  items: RequestReportQueueItem[];
  nextCursor: string | null;
  /** Every request in this view, not this page's — the dashboard's `reportedRequests` for the open view. */
  total: number;
};

/** One report of one request, as the detail page lists them. Operator-only. */
export type RequestReport = {
  id: string;
  reason: ReportReason;
  /** The reporter's free text. Never shown outside the admin panel. */
  note: string | null;
  createdAt: string;
  reporter: { id: string; businessName: string };
  resolvedAt: string | null;
  resolution: RequestReportResolution | null;
  resolutionNote: string | null;
  resolvedBy: { id: string; name: string | null } | null;
};

/* ---- support tickets ----------------------------------------------------- */

export const SUPPORT_TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as const;

export type SupportTicketStatus = (typeof SUPPORT_TICKET_STATUSES)[number];

/**
 * The two desks the queue holds, in the order the filter offers them.
 *
 * Hizmet alan first because it is the older half of the queue and by far the
 * larger one; the order is otherwise arbitrary and is fixed here so the select,
 * the row badge and the tests all read it from one place.
 */
export const SUPPORT_TICKET_REQUESTER_ROLES = ['CUSTOMER', 'PROVIDER'] as const;

export type SupportTicketRequesterRole = (typeof SUPPORT_TICKET_REQUESTER_ROLES)[number];

const SUPPORT_TICKET_REQUESTER_ROLE_LABELS: Record<SupportTicketRequesterRole, string> = {
  CUSTOMER: 'Hizmet alan',
  PROVIDER: 'Hizmet veren',
};

/**
 * What a desk is called on screen.
 *
 * Falls back to printing the raw value rather than guessing, for the reason
 * {@link supportTicketStatusLabel} does: a build that meets a third desk should
 * show an operator a word they can search for, not silently file it under one
 * of the two it knows.
 */
export function supportTicketRequesterRoleLabel(role: string): string {
  return SUPPORT_TICKET_REQUESTER_ROLE_LABELS[role as SupportTicketRequesterRole] ?? role;
}

/**
 * The badge a row wears to say which side of the marketplace is waiting.
 *
 * Two visibly different tags rather than one neutral chip with different text:
 * the queue is scanned, not read, and an operator picking a hizmet veren's
 * ticket out of a page of hizmet alan ones should not have to read a word to
 * find it.
 */
export function supportTicketRequesterRoleBadgeClass(role: string): string {
  return role === 'PROVIDER' ? 'tag tag-ink' : 'tag tag-neutral';
}

const SUPPORT_TICKET_STATUS_LABELS: Record<SupportTicketStatus, string> = {
  OPEN: 'Açık',
  IN_PROGRESS: 'İşlemde',
  RESOLVED: 'Çözüldü',
  CLOSED: 'Kapatıldı',
};

export function supportTicketStatusLabel(status: string): string {
  return SUPPORT_TICKET_STATUS_LABELS[status as SupportTicketStatus] ?? status;
}

export function supportTicketStatusBadgeClass(status: string): string {
  switch (status) {
    case 'OPEN':
      return 'badge badge-warning';
    case 'IN_PROGRESS':
      return 'badge badge-info';
    case 'RESOLVED':
      return 'badge badge-success';
    case 'CLOSED':
      return 'badge badge-muted';
    default:
      return 'badge';
  }
}

/**
 * What the button for one transition says.
 *
 * The API decides which transitions a ticket may make and returns them; this
 * only decides how each one reads. A move the table does not allow never gets a
 * label because it never gets a button.
 */
export function supportTicketTransitionLabel(status: string): string {
  switch (status) {
    case 'OPEN':
      return 'Yeniden aç';
    case 'IN_PROGRESS':
      return 'İşleme al';
    case 'RESOLVED':
      return 'Çözüldü olarak işaretle';
    case 'CLOSED':
      return 'Talebi kapat';
    default:
      return supportTicketStatusLabel(status);
  }
}

/** What a recorded status change says on the timeline. */
export function supportTicketStatusChangeLabel(toStatus: string): string {
  switch (toStatus) {
    case 'OPEN':
      return 'Talep yeniden açık duruma alındı.';
    case 'IN_PROGRESS':
      return 'Talep işleme alındı.';
    case 'RESOLVED':
      return 'Talep çözüldü olarak işaretlendi.';
    case 'CLOSED':
      return 'Talep kapatıldı.';
    default:
      return `Talep durumu ${supportTicketStatusLabel(toStatus)} olarak güncellendi.`;
  }
}

/**
 * One ticket in the operator's queue.
 *
 * The requester block is the identity an operator needs in order to answer —
 * the name and the address every other admin screen already shows — and nothing
 * more. No phone, no password state, no session, no payment fact.
 *
 * It is called `requester` rather than `customer` because the queue now holds
 * both sides of the marketplace, and `requesterRole` says which this one is.
 * That value is the ticket's own snapshot from the moment it was opened, not
 * the account's current role, so a row keeps saying what it said even if the
 * account behind it changes.
 */
export type SupportTicketListEntry = {
  id: string;
  subject: string;
  status: SupportTicketStatus;
  requesterRole: SupportTicketRequesterRole;
  lastActivityAt: string;
  resolvedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  requester: { id: string; name: string | null; email: string | null };
};

export type SupportTicketListResponse = {
  items: SupportTicketListEntry[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  /** Behind the status filter's options, within the desk currently chosen. */
  statusCounts: Record<SupportTicketStatus, number>;
  /** And behind the desk filter's options, under the status filter chosen. */
  requesterRoleCounts: Record<SupportTicketRequesterRole, number>;
};

export const CONTACT_MESSAGE_STATUSES = ['NEW', 'HANDLED'] as const;

export type ContactMessageStatus = (typeof CONTACT_MESSAGE_STATUSES)[number];

/** U-09: one message from the public contact page. The address is unproven. */
export type ContactMessageEntry = {
  id: string;
  topic: ContactMessageTopic;
  name: string;
  email: string;
  body: string;
  status: ContactMessageStatus;
  createdAt: string;
  handledAt: string | null;
  /** `email` is absent unless the viewer holds ADMIN_USERS_READ (RBAC-002). */
  handledBy: { id: string; name: string | null; email?: string | null } | null;
};

export type ContactMessageListResponse = {
  items: ContactMessageEntry[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  statusCounts: Record<ContactMessageStatus, number>;
};

export type SupportTicketTimelineEntry =
  | PackageRefundTimelineEntry
  | {
      kind: 'MESSAGE';
      id: string;
      /** PROVIDER joined the pair when the desk opened to hizmet verenler. */
      authorRole: 'CUSTOMER' | 'ADMIN' | 'PROVIDER';
      /** True when this operator wrote it themselves. */
      mine: boolean;
      body: string;
      createdAt: string;
    }
  | {
      kind: 'STATUS_CHANGE';
      id: string;
      fromStatus: SupportTicketStatus | null;
      toStatus: SupportTicketStatus;
      createdAt: string;
    };

export type SupportTicketDetail = SupportTicketListEntry & {
  canReply: boolean;
  /** Exactly the moves this ticket may make right now, decided by the API. */
  allowedTransitions: SupportTicketStatus[];
  /** CMP-006 PR-B: what the requester chose the ticket to be about. */
  topic: 'GENERAL' | 'PACKAGE_AND_CREDIT_REFUND';
  /**
   * CMP-006 PR-B: null unless this operator holds PACKAGE_REFUND_READ. The
   * candidates are filled only when this operator may open a request here now.
   */
  packageRefund: {
    request: { id: string; status: PackageRefundRequestStatus } | null;
    canOpen: boolean;
    candidatePurchases: {
      id: string;
      purchaseNumber: string | null;
      packageName: string;
      priceAmount: number;
      currency: string;
      paidAt: string | null;
      recommendation: PackageRefundRecommendation;
    }[];
  } | null;
  timeline: SupportTicketTimelineEntry[];
};

// ── Paket iadeleri (CMP-006 PR-B) ──────────────────────────────────────────

export type PackageRefundRequestStatus =
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'REJECTED'
  | 'APPROVED_PENDING_SETTLEMENT'
  | 'SETTLED'
  | 'SETTLEMENT_FAILED'
  | 'WITHDRAWN';

export const PACKAGE_REFUND_STATUSES: PackageRefundRequestStatus[] = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'APPROVED_PENDING_SETTLEMENT',
  'SETTLED',
  'SETTLEMENT_FAILED',
  'REJECTED',
  'WITHDRAWN',
];

export type PackageRefundRecommendation = 'REFUNDABLE' | 'EXCEPTION_ONLY' | 'NOT_APPLICABLE';
export type PackageRefundExceptionGround =
  | 'STATUTORY_RIGHT'
  | 'UNAUTHORIZED_TRANSACTION'
  | 'DUPLICATE_CHARGE'
  | 'PLATFORM_SERVICE_FAULT';

export const PACKAGE_REFUND_EXCEPTION_GROUNDS: PackageRefundExceptionGround[] = [
  'STATUTORY_RIGHT',
  'UNAUTHORIZED_TRANSACTION',
  'DUPLICATE_CHARGE',
  'PLATFORM_SERVICE_FAULT',
];

export type PackageRefundEligibility = {
  purchaseId: string;
  recommendation: PackageRefundRecommendation;
  summary: string;
  reasons: { code: string; blocking: boolean; explanation: string }[];
  blockingCodes: string[];
  evaluatedAt: string;
  paidAt: string | null;
  windowEndsAt: string | null;
};

export type PackageRefundTimelineEntry = {
  kind: 'PACKAGE_REFUND_EVENT';
  id: string;
  action: string;
  toStatus: PackageRefundRequestStatus;
  statusLabel: string;
  fromStatus: PackageRefundRequestStatus | null;
  actorKind: 'PROVIDER' | 'ADMIN' | 'PAYMENT_WEBHOOK';
  actor: { id: string; name: string | null } | null;
  note: string | null;
  createdAt: string;
};

export type PackageRefundPurchase = {
  id: string;
  purchaseNumber: string | null;
  packageName: string;
  creditAmount: number;
  priceAmount: number;
  currency: string;
  paidAt: string | null;
};

export type PackageRefundListItem = {
  id: string;
  status: PackageRefundRequestStatus;
  statusLabel: string;
  origin: 'PROVIDER' | 'ADMIN';
  submittedRecommendation: PackageRefundRecommendation;
  approvalKind: 'NORMAL' | 'EXCEPTION' | null;
  exceptionGround: PackageRefundExceptionGround | null;
  supportTicketId: string;
  createdAt: string;
  updatedAt: string;
  provider: { id: string; businessName: string };
  purchase: PackageRefundPurchase;
};

export type PackageRefundListResponse = {
  items: PackageRefundListItem[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  statusCounts: Record<PackageRefundRequestStatus, number>;
};

type StaffRef = { id: string; name: string | null } | null;

export type PackageRefundDetail = PackageRefundListItem & {
  purchase: PackageRefundPurchase & { kind: string; status: string; refundedAt: string | null };
  /** The linked ticket's content: present only for a session holding SUPPORT_READ; `supportTicketId` always (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
  supportTicket?: { id: string; subject: string; status: SupportTicketStatus; topic: string };
  createdBy: { id: string; name: string | null; role: string };
  reviewStartedBy: StaffRef;
  approvedBy: StaffRef;
  rejectedBy: StaffRef;
  settlementFailedBy: StaffRef;
  submittedEligibility: PackageRefundEligibility;
  approvalEligibility: PackageRefundEligibility | null;
  currentEligibility: PackageRefundEligibility;
  exceptionReason: string | null;
  rejectionReason: string | null;
  settlementFailureReason: string | null;
  reviewStartedAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  withdrawnAt: string | null;
  settledAt: string | null;
  settledByWebhook: boolean;
  settlementFailedAt: string | null;
  /** True when a signed webhook that did not prove a full refund recorded the failure. */
  settlementFailedByWebhook: boolean;
  creditClawbackCredits: number;
  termsEvidence: { documentVersion: string; acceptedAt: string } | null;
  events: PackageRefundTimelineEntry[];
  flowOpen: boolean;
  allowedActions: {
    take: boolean;
    approveNormal: boolean;
    approveException: boolean;
    reject: boolean;
    markSettlementFailed: boolean;
  };
  exceptionBlockedByMakerChecker: boolean;
  /**
   * True when only maker ≠ checker keeps this viewer from approving — a normal
   * approval as well as an exception (ADMIN-DESTRUCTIVE-CONFIRMATION-001 Paket A).
   * Optional for an API that predates it.
   */
  approvalBlockedByMakerChecker?: boolean;
};

export function packageRefundStatusBadgeClass(status: PackageRefundRequestStatus): string {
  switch (status) {
    case 'SETTLED':
      return 'badge badge-good';
    case 'REJECTED':
    case 'SETTLEMENT_FAILED':
      return 'badge badge-bad';
    case 'WITHDRAWN':
      return 'badge badge-muted';
    default:
      return 'badge badge-warn';
  }
}

export const PACKAGE_REFUND_STATUS_LABELS: Record<PackageRefundRequestStatus, string> = {
  SUBMITTED: 'Gönderildi',
  UNDER_REVIEW: 'İnceleniyor',
  REJECTED: 'Reddedildi',
  APPROVED_PENDING_SETTLEMENT: 'Onaylandı, ödeme iadesi bekleniyor',
  SETTLED: 'Ödeme iadesi tamamlandı',
  SETTLEMENT_FAILED: 'Ödeme iadesi tamamlanamadı',
  WITHDRAWN: 'Geri çekildi',
};

export const PACKAGE_REFUND_RECOMMENDATION_LABELS: Record<PackageRefundRecommendation, string> = {
  REFUNDABLE: 'Normal iadeye uygun',
  EXCEPTION_ONLY: 'Yalnız istisna ile',
  NOT_APPLICABLE: 'İade edilecek ödeme yok',
};

export const PACKAGE_REFUND_EXCEPTION_GROUND_LABELS: Record<PackageRefundExceptionGround, string> = {
  STATUTORY_RIGHT: 'Zorunlu kanuni hak',
  UNAUTHORIZED_TRANSACTION: 'Doğrulanmış yetkisiz işlem',
  DUPLICATE_CHARGE: 'Çift tahsilat',
  PLATFORM_SERVICE_FAULT: 'TakTick kaynaklı hizmet kusuru',
};

export const PACKAGE_REFUND_ACTOR_LABELS: Record<PackageRefundTimelineEntry['actorKind'], string> = {
  PROVIDER: 'Hizmet veren',
  ADMIN: 'Yönetici',
  PAYMENT_WEBHOOK: 'Ödeme sağlayıcısı bildirimi',
};

// ── Vitrin (showcase) ───────────────────────────────────────────────────────

export type ShowcaseCardKind = 'SERVICE' | 'PROMOTION';

export type ShowcaseCardStatus =
  | 'DRAFT'
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'ARCHIVED';

export type ShowcaseVersionReview = 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED';

export type ShowcaseCardArea = {
  id: string;
  scope: 'CITY' | 'DISTRICT' | 'NEIGHBORHOOD';
  city: string;
  district: string | null;
  neighborhood: string | null;
  /** Server-derived comparison key; the identity the narrowing rule uses. */
  areaKey: string;
  label: string;
};

export type ShowcaseCardReviewRecord = {
  id: string;
  decision: ShowcaseVersionReview;
  note: string | null;
  createdAt: string;
  /** `email` only for a session holding ADMIN_USERS_READ (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
  reviewedBy: { id: string; name: string | null; email?: string } | null;
};

export type ShowcaseCardVersion = {
  id: string;
  versionNumber: number;
  kind: ShowcaseCardKind;
  title: string;
  summary: string;
  scopeIncluded: string[];
  scopeExcluded: string[];
  /**
   * The provider's own price to their own customer, in minor units. Not money
   * TakTick handles — it is deliberately named apart from
   * `PackagePurchase.priceAmountSnapshot`, which is what the platform charges.
   */
  listedServicePriceAmount: number | null;
  listedServiceCurrency: string;
  imageUrl: string | null;
  responseSlaUrgentHours: number;
  responseSlaNormalHours: number;
  priceTermsVersion: string | null;
  priceTermsAcceptedAt: string | null;
  reviewStatus: ShowcaseVersionReview;
  submittedAt: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  areas: ShowcaseCardArea[];
  review: ShowcaseCardReviewRecord | null;
};

export type ShowcaseCard = {
  id: string;
  kind: ShowcaseCardKind;
  status: ShowcaseCardStatus;
  category: { id: string; name: string; slug: string; kind: CategoryKind; status: string };
  liveVersion: ShowcaseCardVersion | null;
  draftVersion: ShowcaseCardVersion | null;
  /**
   * The newest refused version while nothing has superseded it: no draft, and
   * no live version newer than it. Also set for a refused revision of a live
   * card (API-HARDENING-001), so screens that prefer `liveVersion` keep doing so.
   */
  rejectedVersion: ShowcaseCardVersion | null;
  suspendedAt: string | null;
  suspendReason: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ShowcaseProviderSummary = {
  id: string;
  businessName: string;
  status: ProviderStatus;
};

export type ShowcaseVersionListEntry = ShowcaseCardVersion & {
  card: ShowcaseCard;
  provider: ShowcaseProviderSummary;
};

/**
 * One version with everything an operator needs to decide about it.
 *
 * `provider.serviceAreas` is the reason this is a different shape from the list:
 * judging a claim about "İstanbul/Kadıköy" means seeing the coverage the
 * business itself declared, so the operator can tell a legitimate card from one
 * reaching past what its owner does.
 *
 * `autoPublish` is non-null only on a version the narrowing rule published
 * without an operator. It is here so a reviewer looking at a card's history can
 * tell those apart from the ones somebody decided.
 */
export type ShowcaseVersionDetail = ShowcaseCardVersion & {
  card: ShowcaseCard;
  provider: ShowcaseProviderSummary & {
    contactName: string;
    city: string;
    district: string;
    serviceAreas: Array<{
      scope: 'CITY' | 'DISTRICT' | 'NEIGHBORHOOD';
      city: string;
      district: string | null;
      neighborhood: string | null;
    }>;
  };
  autoPublish: {
    id: string;
    previousVersionId: string;
    removedAreaKeys: string[];
    createdAt: string;
  } | null;
  /**
   * The reserved right this card would go live under — null when it holds
   * none. Only meaningful for a first publication: a revision replaces an
   * already-live card and consumes no right of its own, so a reviewer only
   * needs this to judge whether approval is possible at all.
   */
  entitlement: {
    packageName: string;
    durationDays: number;
    /** SHOWCASE-ALLOWANCE-001 — free offers the run this right becomes will carry. */
    freeOfferCount: number;
    expiresAt: string;
    pausedForReview: boolean;
    valid: boolean;
  } | null;
};

export type ShowcaseCardListEntry = ShowcaseCard & { provider: ShowcaseProviderSummary };

export const SHOWCASE_CARD_STATUS_LABELS: Record<ShowcaseCardStatus, string> = {
  DRAFT: 'Taslak',
  PENDING_REVIEW: 'İncelemede',
  APPROVED: 'Onaylı',
  REJECTED: 'Reddedildi',
  SUSPENDED: 'Askıya alındı',
  ARCHIVED: 'Arşivlendi',
};

export const SHOWCASE_VERSION_REVIEW_LABELS: Record<ShowcaseVersionReview, string> = {
  DRAFT: 'Taslak',
  PENDING: 'İncelemede',
  APPROVED: 'Onaylı',
  REJECTED: 'Reddedildi',
};

export const SHOWCASE_CARD_KIND_LABELS: Record<ShowcaseCardKind, string> = {
  SERVICE: 'Hizmet vitrini',
  PROMOTION: 'Genel tanıtım',
};

export function showcaseStatusBadgeClass(status: ShowcaseCardStatus): string {
  switch (status) {
    case 'APPROVED':
      return 'badge badge-good';
    case 'PENDING_REVIEW':
      return 'badge badge-warn';
    case 'REJECTED':
    case 'SUSPENDED':
      return 'badge badge-bad';
    default:
      return 'badge badge-muted';
  }
}

export function showcaseReviewBadgeClass(review: ShowcaseVersionReview): string {
  switch (review) {
    case 'APPROVED':
      return 'badge badge-good';
    case 'PENDING':
      return 'badge badge-warn';
    case 'REJECTED':
      return 'badge badge-bad';
    default:
      return 'badge badge-muted';
  }
}

// ── Vitrin phase two: the catalogue, the paid runs and the direct leads ──────

export type ShowcasePlacementStatus =
  | 'PENDING_ACTIVATION'
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'EXPIRED'
  | 'CANCELLED';

export type ShowcasePlacementSuspendReason =
  | 'ADMIN_ACTION'
  | 'CATEGORY_CLOSED'
  | 'SYSTEM_PUBLISH_BLOCK'
  | 'CARD_ARCHIVED'
  | 'AREA_NO_LONGER_COVERED'
  | 'PROVIDER_NOT_APPROVED';

export type ShowcaseLeadStatus =
  | 'OPEN'
  | 'ANSWERED'
  | 'BREACHED'
  | 'RELEASED'
  | 'CLOSED_UNANSWERED';

export type ShowcaseLeadUrgency = 'URGENT' | 'NORMAL';

export type ShowcaseLeadFallbackDecision = 'RELEASE' | 'KEEP_CLOSED';

export type ShowcaseLeadCloseReason =
  | 'CUSTOMER_KEPT_CLOSED'
  | 'CUSTOMER_CANCELLED'
  | 'MODERATION_REJECTED'
  | 'REQUEST_EXPIRED';

/**
 * A vitrin package as the operator maintains it.
 *
 * The slug is read-only after creation, and the screen says why: it is the key
 * into the payment provider's variant map, so renaming one detaches every
 * future checkout from the variant it was mapped to — and the failure surfaces
 * as a provider who paid and got a VARIANT_MISMATCH.
 */
export type ShowcasePackage = {
  id: string;
  name: string;
  slug: string;
  priceAmount: number;
  currency: string;
  durationDays: number;
  /**
   * How long a purchased-but-unused right stays reserved for one card, in
   * days, counted from payment. Review time does not consume it — a version
   * sitting in the queue does not burn the clock the way an operator's delay
   * would.
   */
  activationWindowDays: number;
  /**
   * SHOWCASE-ALLOWANCE-001 — free vitrin offers one run bought with this
   * package carries (1–50). Snapshotted at checkout, so an edit governs later
   * purchases only.
   */
  freeOfferCount: number;
  allowedCardKind: ShowcaseCardKind | null;
  maxAreas: number | null;
  requiresAdminApproval: boolean;
  description: string | null;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type ShowcasePlacementSuspension = {
  id: string;
  reason: ShowcasePlacementSuspendReason;
  /** Whether this interval pushed the run's end forward. Snapshotted, not derived. */
  extendsClock: boolean;
  startedAt: string;
  endedAt: string | null;
  endAtBefore: string;
  endAtAfter: string | null;
  note: string | null;
  actor: { id: string; name: string | null } | null;
};

export type ShowcasePlacement = {
  id: string;
  status: ShowcasePlacementStatus;
  cardId: string;
  kind: ShowcaseCardKind;
  category: { id: string; name: string; slug: string };
  version: { id: string; versionNumber: number; title: string };
  packageName: string;
  priceAmount: number;
  currency: string;
  durationDays: number;
  /** SHOWCASE-ALLOWANCE-001 — free offers this run was sold with (package snapshot). */
  freeOfferCount: number;
  freeOffers: { total: number; used: number; remaining: number; status: 'ACTIVE' | 'VOID' } | null;
  startAt: string;
  endAt: string;
  suspendedAt: string | null;
  suspendReason: ShowcasePlacementSuspendReason | null;
  extendedDays: number;
  cancelledAt: string | null;
  createdAt: string;
  leadCount: number;
  areas: Array<{ id: string; scope: string; active: boolean; label: string }>;
  provider?: ShowcaseProviderSummary & { city: string; district: string };
  suspensions?: ShowcasePlacementSuspension[];
  versionChanges?: Array<{
    id: string;
    fromVersionId: string;
    toVersionId: string;
    trigger: 'ADMIN_APPROVAL' | 'AREA_NARROWING';
    createdAt: string;
  }>;
  /**
   * Who cancelled the run (API-HARDENING-001). Detail read only. Null when the
   * run is not cancelled — and also when it was cancelled before the operator
   * was recorded, which is why a cancelled run with no row says "kayıt yok"
   * rather than naming anybody.
   */
  cancellation?: {
    actor: { id: string; name: string | null };
    note: string | null;
    cancelledAt: string;
  } | null;
  /**
   * CAMPAIGN-ENTITLEMENT-001: the run's free-offer allowance. Detail read only;
   * null for a run that ended before allowances and was not live at rollout.
   * `usages` is absent without OFFERS_READ.
   */
  offerAllowance?: ShowcaseOfferAllowance | null;
};

/** SHOWCASE-ALLOWANCE-004 — `OfferAllowanceVoidReason`, the closed set of void reasons. */
export type OfferAllowanceVoidReason = 'FRAUD' | 'ABUSE' | 'TERMS_VIOLATION' | 'OPERATOR_ERROR' | 'OTHER';

export const OFFER_ALLOWANCE_VOID_REASON_LABELS: Record<OfferAllowanceVoidReason, string> = {
  FRAUD: 'Sahte veya kurgu talep',
  ABUSE: 'Kötüye kullanım',
  TERMS_VIOLATION: 'Vitrin paket koşullarının ihlali',
  OPERATOR_ERROR: 'Operatör veya sistem hatası',
  OTHER: 'Diğer',
};

export type ShowcaseOfferAllowance = {
  id: string;
  status: 'ACTIVE' | 'VOID';
  quotaTotal: number;
  quotaUsed: number;
  remaining: number;
  /** Slots counted at rollout for answers given under the old unlimited rule. */
  legacyFreeOffers: number;
  /** Category credits the free answers would have cost. */
  subsidyCredits: number;
  validFrom: string;
  grantedAt: string;
  /**
   * SHOWCASE-ALLOWANCE-004 — the run's leads still waiting for their owner's
   * free answer. The void dialog shows it and posts it back as an expectation.
   */
  openLeads: number;
  /** SHOWCASE-ALLOWANCE-004 — the void, as recorded; all null on an ACTIVE grant. */
  voidedAt: string | null;
  voidReason: OfferAllowanceVoidReason | null;
  /** Internal note. Staff-only; never mailed and never shown to the provider. */
  voidNote: string | null;
  voidedBy: { id: string; name: string | null } | null;
  /** The slots the void took away (0 on an ACTIVE grant). */
  voidedRemaining: number;
  usages?: Array<{
    ordinal: number;
    offerId: string;
    offerNumber: string | null;
    offerStatus: OfferStatus;
    requestId: string;
    listCreditCostSnapshot: number;
    consumedAt: string;
  }>;
};

/**
 * A direct lead, for the operator's queue.
 *
 * Read-only. An operator's power over a lead is exercised through the request
 * it belongs to — refusing the request closes the lead in the same transaction
 * — and there is deliberately no route that releases one on the customer's
 * behalf: the database refuses a release without their own decision, and an
 * admin endpoint bypassing that would make the constraint decorative.
 *
 * No customer telephone number or e-mail address, exactly as on the provider's
 * inbox.
 */
/**
 * One provider accepting one version of the price-responsibility text.
 *
 * Append-only on the API side and read-only here: there is no admin route that
 * writes or clears one, deliberately. A record of consent an operator could
 * edit would say what the platform wanted rather than what a business agreed
 * to, and the table would stop being evidence.
 */
export type ShowcasePriceTermsAcceptance = {
  id: string;
  /** Null for a package-first acceptance: it is scoped to the business, not a card. */
  cardId: string | null;
  providerId: string;
  termsVersion: string;
  termsTextSnapshot: string;
  acceptedAt: string;
  scope: 'CARD' | 'PACKAGE';
  provider: { id: string; businessName: string; status: string };
  card: { id: string; kind: string; status: string; categoryId: string } | null;
  acceptedByUser: { id: string; name: string | null; email: string | null };
};

export type ShowcaseAdminLead = {
  id: string;
  status: ShowcaseLeadStatus;
  urgencyBucket: ShowcaseLeadUrgency;
  slaHoursSnapshot: number;
  slaDueAt: string;
  breachedAt: string | null;
  fallbackAskedAt: string | null;
  fallbackDecision: ShowcaseLeadFallbackDecision | null;
  fallbackDecidedAt: string | null;
  releasedAt: string | null;
  closedAt: string | null;
  closeReason: ShowcaseLeadCloseReason | null;
  respondedAt: string | null;
  createdAt: string;
  kindSnapshot: ShowcaseCardKind;
  listedPriceSnapshot: number | null;
  cardId: string;
  cardVersion: { id: string; versionNumber: number; title: string };
  provider: ShowcaseProviderSummary;
  request: {
    id: string;
    requestNumber: string | null;
    status: string;
    qualityScore: number;
    city: string;
    district: string;
    /** Non-null while the request is still reserved for one business. */
    directShowcaseProviderId: string | null;
    category: { id: string; name: string; slug: string };
    submittedAt: string;
  };
};

export const SHOWCASE_PLACEMENT_STATUS_LABELS: Record<ShowcasePlacementStatus, string> = {
  PENDING_ACTIVATION: 'Başlatılıyor',
  ACTIVE: 'Yayında',
  SUSPENDED: 'Yayında değil',
  EXPIRED: 'Süresi doldu',
  CANCELLED: 'İptal edildi',
};

/**
 * Why a run is off the air — and whether the paid clock is running.
 *
 * The clock is stated in the label rather than left to a second column, because
 * it is the operationally important half: an operator deciding whether to
 * compensate a provider needs to know whether the platform already did.
 */
export const SHOWCASE_SUSPEND_REASON_LABELS: Record<ShowcasePlacementSuspendReason, string> = {
  ADMIN_ACTION: 'Operatör kararı — süre durdu',
  CATEGORY_CLOSED: 'Kategori kapalı — süre durdu',
  SYSTEM_PUBLISH_BLOCK: 'Sistemsel yayın engeli — süre durdu',
  CARD_ARCHIVED: 'Sağlayıcı kartı arşivledi — süre işliyor',
  AREA_NO_LONGER_COVERED: 'Kart bölgesi kapsam dışı — süre işliyor',
  PROVIDER_NOT_APPROVED: 'Sağlayıcı onaylı değil — süre işliyor',
};

export const SHOWCASE_LEAD_STATUS_LABELS: Record<ShowcaseLeadStatus, string> = {
  OPEN: 'Yanıt bekliyor',
  ANSWERED: 'Teklif verildi',
  BREACHED: 'Süre doldu',
  RELEASED: 'Pazara açıldı',
  CLOSED_UNANSWERED: 'Kapandı',
};

export const SHOWCASE_LEAD_URGENCY_LABELS: Record<ShowcaseLeadUrgency, string> = {
  URGENT: 'Acil',
  NORMAL: 'Normal',
};

export function showcasePlacementBadgeClass(status: ShowcasePlacementStatus): string {
  switch (status) {
    case 'ACTIVE':
      return 'badge badge-good';
    case 'PENDING_ACTIVATION':
      return 'badge badge-warn';
    case 'SUSPENDED':
      return 'badge badge-warn';
    case 'CANCELLED':
      return 'badge badge-bad';
    default:
      return 'badge badge-muted';
  }
}

export function showcaseLeadBadgeClass(status: ShowcaseLeadStatus): string {
  switch (status) {
    case 'OPEN':
      return 'badge badge-warn';
    case 'ANSWERED':
      return 'badge badge-good';
    case 'BREACHED':
      return 'badge badge-bad';
    case 'RELEASED':
      return 'badge badge-muted';
    default:
      return 'badge badge-muted';
  }
}

// ────────────────────────────── Campaigns (CMP-002 S1) ──────────────────────────────

export type CampaignStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ENDED';

export type CampaignActor = { id: string; name: string | null };

export type Campaign = {
  id: string;
  key: string;
  name: string;
  status: CampaignStatus;
  /** The version the engine evaluates while ACTIVE/PAUSED; null until the first activation (S2B2). */
  activeVersionId: string | null;
  /** Cumulative across versions, never decremented. */
  redemptionCount: number;
  budgetConsumedCredits: number;
  createdAt: string;
  updatedAt: string;
  createdBy: CampaignActor;
};

export type CampaignVersionSummary = {
  id: string;
  versionNumber: number;
  trigger: string;
  eligibilityFacts: string[];
  factSetKey: string | null;
  benefitType: string;
  benefitCredits: number;
  benefitExpiresInDays: number;
  maxRedemptionsPerProvider: number;
  maxRedemptionsGlobal: number | null;
  maxRedemptionsPerDay: number | null;
  budgetCredits: number | null;
  /** CMP-003 S3: revokes per UTC day before the campaign pauses itself; null = no threshold. */
  maxRevokesPerDay: number | null;
  windowStartAt: string | null;
  windowEndAt: string | null;
  stackPolicy: string;
  priority: number;
  /** CMP-006 PR-D: WEB | MOBILE | ALL — part of the immutable version; ALL on every version before the field. */
  channel: CampaignChannel;
  /** CAMPAIGN-CREDIT-POLICY-001: part of the immutable version; null only for a benefit that grants no credit. */
  spendPriority: CampaignSpendPriority | null;
  adminDeductPolicy: CampaignAdminDeductPolicy | null;
  createdAt: string;
  createdBy: CampaignActor;
};

export type CampaignSpendPriority = 'PROMO_FIRST' | 'PAID_FIRST';
export type CampaignAdminDeductPolicy = 'PAID_ONLY' | 'ALLOW_PROMO';
export type CampaignCreditPolicy = { spendPriority: CampaignSpendPriority; adminDeductPolicy: CampaignAdminDeductPolicy };

export type CampaignVersion = CampaignVersionSummary & { definition: unknown };

export type CampaignChannel = 'WEB' | 'MOBILE' | 'ALL';
export type CampaignSourceChannel = 'WEB' | 'MOBILE' | 'UNKNOWN';

/**
 * CMP-006 PR-D. The API's own answer to "would the activation gate find a
 * producer of this version's channel now?" — the panel only reflects it.
 */
export type CampaignChannelReadiness = {
  channel: CampaignChannel;
  available: boolean;
  missingSources: string[];
};

export type CampaignAuditAction =
  | 'CREATED'
  | 'VERSION_CREATED'
  | 'ACTIVATED'
  | 'VERSION_ACTIVATED'
  | 'PAUSED'
  | 'RESUMED'
  | 'ENDED'
  | 'AUTO_PAUSED'
  | 'REDEMPTION_REVOKED'
  | 'EVENT_RETRY_REQUESTED';

export type CampaignAuditEntry = {
  id: string;
  action: CampaignAuditAction;
  campaignVersionId: string | null;
  /** The person, or null for the system's own acts (CMP-004 S4: a payment reversal's revoke or auto-pause). */
  actor: CampaignActor | null;
  summary: {
    versionNumber?: number | null;
    previousActiveVersionNumber?: number | null;
    trigger?: string;
    benefitCredits?: number;
    benefitExpiresInDays?: number;
    maxRedemptionsPerProvider?: number;
    /** CMP-006 PR-D: on VERSION_CREATED / VERSION_ACTIVATED; absent on older rows (= ALL). */
    channel?: CampaignChannel;
    /** CAMPAIGN-CREDIT-POLICY-001: on VERSION_CREATED / VERSION_ACTIVATED; absent on older rows. */
    creditPolicy?: CampaignCreditPolicy | null;
    changedFields?: string[];
    reason?: string;
    /** SYSTEM on a payment reversal's revoke / auto-pause (actor null since CMP-004 S4; nominal on older rows), ADMIN otherwise. */
    actorKind?: 'SYSTEM' | 'ADMIN';
    source?: string;
    revokeCount?: number;
    maxRevokesPerDay?: number;
    redemptionId?: string;
    revokedCredits?: number;
    spentAtRevoke?: number;
    triggerEventKey?: string;
    previousStatus?: string;
    attemptCount?: number;
    /** BUG-OPS-002: on ENDED since then — DRAFT means a draft closed without ever running; absent on older rows. */
    fromStatus?: CampaignStatus;
  } | null;
  createdAt: string;
};

// ───────────────────────── operations desk (CMP-003 S3) ─────────────────────────

export type CampaignRedemptionStatus = 'GRANTED' | 'REVOKED' | 'EXPIRED';
export type PromoCreditLotStatus = 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'REVOKED';

export type CampaignRedemption = {
  id: string;
  status: CampaignRedemptionStatus;
  versionNumber: number;
  trigger: string;
  triggerEventKey: string;
  provider: { id: string; businessName: string };
  purchaseId: string | null;
  grantedCredits: number;
  grantedAt: string;
  grantTransactionId: string | null;
  /** `remainingCredits` is the ledger's: present only for a session holding FINANCE_LEDGER_READ (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002). */
  lot: { id: string; status: PromoCreditLotStatus; remainingCredits?: number; expiresAt: string } | null;
  revokedAt: string | null;
  revokeReason: 'PAYMENT_REVERSED' | 'ADMIN_REVOKED' | null;
  spentAtRevoke: number | null;
  revokedCredits: number | null;
  revokedBy: CampaignActor | null;
  revokeNote: string | null;
  revokedByWebhookEventId: string | null;
};

export type CampaignTriggerEventStatus = 'PENDING' | 'PROCESSING' | 'EVALUATED' | 'SETTLED' | 'RETRY_WAIT';

export type CampaignEvaluationEvent = {
  id: string;
  triggerEventKey: string;
  trigger: string;
  providerId: string;
  purchaseId: string | null;
  status: CampaignTriggerEventStatus;
  attemptCount: number;
  evaluationCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  nextAttemptAt: string;
  leaseUntil: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  settledByCampaignId: string | null;
  settledAt: string | null;
  /** CMP-006 PR-D: server-derived; UNKNOWN when nobody could vouch for it. */
  sourceChannel: CampaignSourceChannel;
  lastOutcome: { outcome: string; reasonCode: string | null; evaluatedAt: string } | null;
  retryable: boolean;
};

export type CampaignRedemptionPage = { items: CampaignRedemption[]; nextCursor: string | null };
export type CampaignEvaluationEventPage = { items: CampaignEvaluationEvent[]; nextCursor: string | null };

export function campaignRedemptionStatusLabel(status: CampaignRedemptionStatus | string): string {
  const labels: Record<string, string> = { GRANTED: 'Verildi', REVOKED: 'Geri alındı', EXPIRED: 'Süresi doldu' };
  return labels[status] ?? status;
}

export function promoLotStatusLabel(status: PromoCreditLotStatus | string): string {
  const labels: Record<string, string> = { ACTIVE: 'Aktif', EXHAUSTED: 'Tükendi', EXPIRED: 'Süresi doldu', REVOKED: 'Geri alındı' };
  return labels[status] ?? status;
}

export function campaignEventStatusLabel(status: CampaignTriggerEventStatus | string): string {
  const labels: Record<string, string> = {
    PENDING: 'Bekliyor',
    PROCESSING: 'İşleniyor',
    EVALUATED: 'Değerlendirildi',
    SETTLED: 'Hak ediş verildi',
    RETRY_WAIT: 'Yeniden deneme bekliyor',
  };
  return labels[status] ?? status;
}

export function campaignRevokeReasonLabel(reason: string | null): string {
  if (reason === 'PAYMENT_REVERSED') return 'Ödeme iadesi';
  if (reason === 'ADMIN_REVOKED') return 'Yönetici kararı';
  return reason ?? '—';
}

/** Read-only view of the evaluation queue (S2B2 rev. 2); no screen acts on it. */
export type CampaignEvaluationQueue = {
  pending: number;
  processing: number;
  retryWait: number;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
};

export type CampaignListResponse = {
  /** Read from OperationsSettings, fail-closed; no admin screen writes it. */
  engineEnabled: boolean;
  evaluationQueue: CampaignEvaluationQueue;
  items: Array<Campaign & { currentVersion: CampaignVersionSummary | null; activeVersion: CampaignVersionSummary | null }>;
  /** Every campaign, counted exactly (ADMIN-BACKEND-TRUTH-002). */
  total: number;
  /** `?before=` this id reads the page before; null on the first page. */
  previousCursor: string | null;
  nextCursor: string | null;
};

export type CampaignDetailResponse = {
  engineEnabled: boolean;
  evaluationQueue: CampaignEvaluationQueue;
  campaign: Campaign;
  currentVersion: CampaignVersion | null;
  activeVersion: CampaignVersion | null;
  /** CMP-006 PR-D: channel readiness of the stored and the running version, as the activation gate would judge now. */
  currentVersionChannel: CampaignChannelReadiness | null;
  activeVersionChannel: CampaignChannelReadiness | null;
  versions: CampaignVersion[];
  audit: CampaignAuditEntry[];
};

export type CampaignRuleError = { path: string; code: string; message: string };

export type CampaignValidationResponse = {
  valid: boolean;
  errors: CampaignRuleError[];
  summary: {
    trigger: string;
    factSetKey: string | null;
    eligibilityFacts: string[];
    conditionCount: number;
    benefitCredits: number;
    benefitExpiresInDays: number;
    /** CMP-006 PR-D. */
    channel?: string;
    /** CAMPAIGN-CREDIT-POLICY-001. */
    creditPolicy?: CampaignCreditPolicy | null;
  } | null;
};

export function campaignStatusLabel(status: CampaignStatus | string): string {
  const labels: Record<string, string> = {
    DRAFT: 'Taslak',
    ACTIVE: 'Etkin',
    PAUSED: 'Duraklatıldı',
    ENDED: 'Sona erdi',
  };
  return labels[status] ?? status;
}

export function campaignStatusBadgeClass(status: CampaignStatus | string): string {
  switch (status) {
    case 'ACTIVE':
      return 'badge badge-good';
    case 'PAUSED':
      return 'badge badge-warn';
    case 'ENDED':
      return 'badge badge-muted';
    default:
      return 'badge badge-info';
  }
}

// ───────────────────────────── PR-0: admin roles ─────────────────────────────

/** One role as the panel lists it. */
export type AdminRoleSummary = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  permissions: AdminPermission[];
  activeAssignmentCount: number;
};

export type AdminRoleDetail = Omit<AdminRoleSummary, 'activeAssignmentCount'> & {
  assignments: {
    id: string;
    assignedAt: string;
    user: { id: string; name: string | null; email: string | null; role: UserRole; isActive: boolean };
  }[];
};

export type AdminUserRoles = {
  userId: string;
  role: UserRole;
  isSuperAdmin: boolean;
  assignments: {
    id: string;
    assignedAt: string;
    revokedAt: string | null;
    role: { id: string; key: string; name: string; isActive: boolean; permissions: AdminPermission[] };
  }[];
};

export function listAdminRoles() {
  return apiFetch<AdminRoleSummary[]>('/admin/roles');
}

export function getAdminRole(id: string) {
  return apiFetch<AdminRoleDetail>(`/admin/roles/${id}`);
}

/**
 * The grantable catalogue, and (REL-002 Faz 4) the permissions reserved for a
 * super admin: those are never a role's to hold — the API refuses them with
 * 400 PERMISSION_RESERVED_FOR_SUPER_ADMIN — so the role editor never offers
 * them as a checkbox, only names them.
 */
export function listAdminPermissionCatalogue() {
  return apiFetch<{ permissions: AdminPermission[]; reservedForSuperAdmin?: AdminPermission[] }>('/admin/permissions');
}

/** The catalogue minus anything reserved for a super admin — what a role may be given. */
export function grantablePermissions(catalogue: {
  permissions: AdminPermission[];
  reservedForSuperAdmin?: AdminPermission[];
}): AdminPermission[] {
  const reserved = new Set(catalogue.reservedForSuperAdmin ?? []);
  return catalogue.permissions.filter((permission) => !reserved.has(permission));
}

export function listAdminUserRoles(userId: string) {
  return apiFetch<AdminUserRoles>(`/admin/users/${userId}/roles`);
}

/**
 * The Turkish label for one permission, built from its own name.
 *
 * A hand-written dictionary of 76 entries would drift the first time a
 * permission is added and nobody updates it; this derives the area and the verb
 * from the value itself, so a new permission reads sensibly on the day it
 * appears. The area names below are the only hand-written part, and a missing
 * one falls back to the raw prefix rather than to nothing.
 */
/** The cancellation record a cancel writes (PR #118). Admin surfaces only. */
export type RequestCancellation = {
  actorKind: 'CUSTOMER' | 'STAFF';
  /**
   * `email`: a staff actor's only with ADMIN_USERS_READ, a customer actor's only with
   * CUSTOMERS_READ; absent otherwise (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002).
   */
  actor: { id: string; name: string | null; email?: string | null; role: string };
  previousStatus: ServiceRequestStatus;
  acceptedOfferId: string | null;
  winnerRefundDecision: 'NOT_MATCHED' | 'REFUNDED' | 'WITHHELD' | 'NOTHING_TO_REFUND';
  withholdReason: string | null;
  closedOfferIds: string[];
  refundedOfferIds: string[];
  createdAt: string;
};

export const WINNER_REFUND_DECISION_LABELS: Record<RequestCancellation['winnerRefundDecision'], string> = {
  NOT_MATCHED: 'Eşleşme yoktu',
  REFUNDED: 'Kazanan teklifin kredisi iade edildi',
  WITHHELD: 'Kazanan teklifin kredisi iade edilmedi (gerekçeli)',
  NOTHING_TO_REFUND: 'Kazanan teklif için iade edilecek kredi yoktu',
};

export function adminPermissionLabel(permission: AdminPermission): {
  area: string;
  action: string;
} {
  const AREAS: Record<string, string> = {
    DASHBOARD: 'Panel',
    CAMPAIGNS: 'Kampanya',
    CAMPAIGN: 'Kampanya',
    // PR-0: the catalogue read (categories and packages, published or not)
    // had no area name and was grouped under its raw prefix.
    CATALOG: 'Katalog',
    CATEGORIES: 'Kategori',
    QUESTIONS: 'Form soruları',
    COMPANY: 'Şirket ayarları',
    OPERATIONS: 'Operasyon ayarları',
    SCHEDULERS: 'Zamanlanmış işler',
    MARKETPLACE: 'Pazaryeri yayını',
    CREDIT: 'Kredi paketleri',
    CREDITS: 'Kredi bakiyesi',
    FINANCE: 'Finans',
    PACKAGE: 'Paket satın almaları',
    PAYMENTS: 'Ödeme yapılandırması',
    OFFERS: 'Teklifler',
    OFFER: 'Teklif iadeleri',
    REQUESTS: 'Talepler',
    REQUEST: 'Talep bildirimleri',
    CONTACT: 'İletişim paylaşımı',
    CUSTOMERS: 'Hizmet alanlar',
    CUSTOMER: 'Hizmet alan notları',
    PROVIDERS: 'Hizmet verenler',
    PROVIDER: 'Hizmet veren işlemleri',
    SHOWCASE: 'Vitrin',
    SUPPORT: 'Destek',
    NOTIFICATION: 'Bildirimler',
    UPLOADS: 'Yüklemeler',
    ADMIN: 'Admin hesapları',
    // SEO-004: the search-engine screens.
    SEO: 'SEO ve adresler',
  };
  const ACTIONS: Record<string, string> = {
    READ: 'okuma',
    WRITE: 'yazma',
    STATUS: 'durum değiştirme',
    DELETE: 'silme',
    MODERATE: 'moderasyon',
    DECIDE: 'karar verme',
    ISSUE: 'oluşturma',
    REVOKE: 'geri alma',
    RETRY: 'yeniden deneme',
    EXECUTE: 'toplu çalıştırma',
    CANCEL: 'iptal',
    TOGGLE: 'açma/kapama',
    GRANT: 'yükleme',
    DEDUCT: 'düşme',
    LIFECYCLE: 'yaşam döngüsü',
    RECALC: 'yeniden hesaplama',
    REOPEN: 'yeniden açma',
  };

  // CMP-006 PR-B: the refund queue is its own area, and its two write
  // permissions name roles in a maker-checker pair rather than verbs.
  const PACKAGE_REFUND: Record<string, string> = {
    PACKAGE_REFUND_READ: 'okuma',
    PACKAGE_REFUND_REQUEST_CREATE: 'talep açma ve işleme alma',
    PACKAGE_REFUND_APPROVE: 'onay, ret ve mutabakat kaydı',
  };
  if (PACKAGE_REFUND[permission]) {
    return { area: 'Paket iadeleri', action: PACKAGE_REFUND[permission] };
  }

  // OBS-ALERT-002: the alert recipients and the e-mail routing switch, one area.
  const OPS_ALERT: Record<string, string> = {
    OPS_ALERT_RECIPIENTS_READ: 'alıcıları görme (maskeli)',
    OPS_ALERT_RECIPIENTS_WRITE: 'alıcı ekleme ve düzenleme',
    OPS_ALERT_RECIPIENTS_DELETE: 'alıcı silme',
    OPS_ALERT_RECIPIENTS_REVEAL: 'alıcı adresini açık görme (yalnız SUPER_ADMIN; her görüntüleme kayıt altına alınır)',
    OPS_ALERT_RECIPIENTS_TEST: 'test bildirimi gönderme',
    OPS_ALERT_ROUTING_MANAGE: 'e-posta yönlendirmesini değiştirme',
  };
  if (OPS_ALERT[permission]) {
    return { area: 'Operasyon alarmları', action: OPS_ALERT[permission] };
  }

  // CMP-006 PR-C: two permissions whose last word is not a verb.
  if (permission === 'PROVIDER_REGISTRATION_READ_SENSITIVE') {
    return { area: 'Hizmet verenler', action: 'işletme kayıt numarasının ham değerini görme (her görüntüleme kayıt altına alınır)' };
  }
  if (permission === 'PROMOTION_ELIGIBILITY_REVIEW') {
    return { area: 'Kampanya', action: 'promosyon uygunluk incelemesi ve kararı' };
  }

  // SEO-004: two write permissions in one area, so each names what it writes.
  if (permission === 'SEO_CONTENT_WRITE') {
    return { area: 'SEO ve adresler', action: 'kategori SEO başlığı, açıklaması ve içerik blokları' };
  }
  if (permission === 'SEO_REDIRECTS_WRITE') {
    return { area: 'SEO ve adresler', action: 'yönlendirmeler ve 404 önerisi kararları' };
  }

  // REL-002 Faz 3: the customer service-issue switch, with the other
  // operations switches.
  if (permission === 'SERVICE_ISSUE_SETTING_WRITE') {
    return { area: 'Operasyon ayarları', action: 'hizmet aksaklığı bildirimini açma/kapama' };
  }

  // REL-002 Faz 4: incident decisions and provider reliability. The
  // correction is reserved for a super admin; no role can be given it.
  const SERVICE_INCIDENTS: Record<string, string> = {
    SERVICE_INCIDENTS_READ: 'okuma',
    SERVICE_INCIDENTS_ADJUDICATE: 'karar verme',
    SERVICE_INCIDENTS_CORRECT: 'karar düzeltme (yalnız süper yönetici)',
  };
  if (SERVICE_INCIDENTS[permission]) {
    return { area: 'Hizmet aksaklıkları', action: SERVICE_INCIDENTS[permission] };
  }
  const PROVIDER_RELIABILITY: Record<string, string> = {
    PROVIDER_RELIABILITY_READ: 'okuma',
    PROVIDER_RELIABILITY_MANAGE: 'inceleme yönetimi',
  };
  if (PROVIDER_RELIABILITY[permission]) {
    return { area: 'Hizmet veren güvenilirliği', action: PROVIDER_RELIABILITY[permission] };
  }

  // PR #118: the operations cancel and its one audited exception.
  if (permission === 'REQUESTS_CANCEL') {
    return { area: 'Talepler', action: 'iptal (eşleşmiş talep dahil; kredi iadeleriyle)' };
  }
  if (permission === 'REQUESTS_CANCEL_WITHOUT_REFUND') {
    return { area: 'Talepler', action: 'kazanan teklifin kredisini iade etmeden iptal (gerekçe zorunlu)' };
  }
  // REL-002 Faz 5: Round 4+ from MATCH_REVIEW, reserved for a super admin.
  if (permission === 'MATCH_REVIEW_OPEN_ROUND') {
    return { area: 'Talepler', action: 'eşleşme incelemesinden yeni tur açma (yalnız süper yönetici)' };
  }
  // SHOWCASE-ALLOWANCE-004: voiding a run's free offers, reserved for a super admin.
  if (permission === 'SHOWCASE_ALLOWANCE_VOID') {
    return { area: 'Vitrin', action: 'ücretsiz teklif hakkını iptal etme (yalnız süper yönetici)' };
  }

  const parts = permission.split('_');
  const area = AREAS[parts[0] ?? ''] ?? parts[0] ?? permission;
  const action = ACTIONS[parts[parts.length - 1] ?? ''] ?? permission;
  return { area, action };
}

// ---------------------------------------------------------------------------
// ADMIN-ACTION-AUDIT-001 — the audit read contract
// (apps/api/src/common/admin-audit.ts). One entry shape for every domain.
// ---------------------------------------------------------------------------

export type AdminAuditDomain =
  | 'ADMIN_ROLE'
  | 'STAFF_ACCOUNT'
  | 'CUSTOMER'
  | 'PROVIDER'
  | 'COMPANY_SETTINGS'
  | 'CATEGORY'
  | 'CREDIT_PACKAGE'
  | 'SHOWCASE_PACKAGE'
  // SEO-004: redirect and 404-suggestion writes (SeoAuditLog).
  | 'SEO_REDIRECT'
  | 'SEO_NOT_FOUND_PATH'
  // OBS-ALERT-002: operations-alert recipients and the routing events.
  | 'OPS_ALERT_RECIPIENT'
  // G11-A (K1): an operator's re-send of one notification.
  | 'NOTIFICATION'
  // A-02: request moderation and completion, purchases closed by hand.
  | 'SERVICE_REQUEST'
  | 'PACKAGE_PURCHASE';

export type AuditRef = { id: string; name: string | null };
export type AuditValue = string | number | boolean | null | AuditRef | AuditRef[] | string[];
export type AuditChange = { field: string; from: AuditValue; to: AuditValue };

export type AdminAuditEntry = {
  id: string;
  domain: AdminAuditDomain;
  action: string;
  /** `email` is absent unless the viewer holds ADMIN_USERS_READ (RBAC-002). */
  actor: { id: string; name: string | null; email?: string | null } | null;
  target: { type: AdminAuditDomain; id: string; label?: string | null } | null;
  changes: AuditChange[];
  reason: string | null;
  note?: string | null;
  createdAt: string;
  targetUser?: { id: string; name: string | null; email?: string | null } | null;
  payload?: Record<string, unknown>;
  /** A-02: the question a category entry is about. */
  question?: AuditRef;
  /** A-02: whether staff or the request's own customer acted. */
  actorKind?: 'STAFF' | 'CUSTOMER' | 'PROVIDER';
};

export type AdminAuditPage = {
  items: AdminAuditEntry[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
};

function auditQuery(page: number | undefined): string {
  return page && page > 1 ? `?page=${page}` : '';
}

export function getAdminRoleAudit(roleId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/admin/roles/${roleId}/audit${auditQuery(page)}`);
}

export function getAdminUserRoleAudit(userId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/admin/users/${userId}/role-audit${auditQuery(page)}`);
}

export function getStaffStatusHistory(userId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/users/${userId}/status-history${auditQuery(page)}`);
}

export function getCustomerStatusHistory(customerId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/customers/${customerId}/status-history${auditQuery(page)}`);
}

export function getProviderStatusHistory(providerId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/providers/${providerId}/status-history${auditQuery(page)}`);
}

/** A-02/A-07: details corrected and services bound by staff. */
export function getProviderChangeHistory(providerId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/providers/${providerId}/change-history${auditQuery(page)}`);
}

export function getRequestHistory(requestId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/service-requests/${requestId}/history${auditQuery(page)}`);
}

export function getPackagePurchaseHistory(purchaseId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/package-purchases/${purchaseId}/history${auditQuery(page)}`);
}

export function getCompanySettingsHistory(page?: number) {
  return apiFetch<AdminAuditPage>(`/company-settings/history${auditQuery(page)}`);
}

export function getCategoryHistory(slug: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/admin/categories/${encodeURIComponent(slug)}/history${auditQuery(page)}`);
}

export function getCreditPackageHistory(packageId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/admin/offer-packages/${packageId}/history${auditQuery(page)}`);
}

export function getShowcasePackageHistory(packageId: string, page?: number) {
  return apiFetch<AdminAuditPage>(`/admin/showcase/packages/${packageId}/history${auditQuery(page)}`);
}

// ---------------------------------------------------------------------------
// OBS-ALERT-002 — operations-alert e-mail recipients and routing
// (apps/api/src/modules/ops-alerts/). Server-side callers only: each call
// carries the staff session, and the mutations are reached through server
// actions that verify a confirmation proof first. The API's refusals arrive
// as ApiError with a `code` (see RECIPIENT_ERROR_TEXT).
// ---------------------------------------------------------------------------

function jsonBody(body: object): RequestInit {
  return { body: JSON.stringify(body) };
}

export function listOpsAlertRecipients() {
  return apiFetch<RecipientView[]>('/ops-alerts/recipients');
}

export function createOpsAlertRecipient(body: CreateRecipientBody) {
  return apiFetch<RecipientView>('/ops-alerts/recipients', { method: 'POST', ...jsonBody(body) });
}

export function updateOpsAlertRecipient(id: string, body: UpdateRecipientBody) {
  return apiFetch<RecipientView>(`/ops-alerts/recipients/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(body) });
}

/** 204: resolves with nothing. */
export function deleteOpsAlertRecipient(id: string, body: DeleteRecipientBody) {
  return apiFetch<void>(`/ops-alerts/recipients/${encodeURIComponent(id)}`, { method: 'DELETE', ...jsonBody(body) });
}

export function pauseOpsAlertRecipient(id: string, body: PauseRecipientBody) {
  return apiFetch<RecipientView>(`/ops-alerts/recipients/${encodeURIComponent(id)}/pause`, { method: 'POST', ...jsonBody(body) });
}

export function resumeOpsAlertRecipient(id: string, body: ResumeRecipientBody) {
  return apiFetch<RecipientView>(`/ops-alerts/recipients/${encodeURIComponent(id)}/resume`, { method: 'POST', ...jsonBody(body) });
}

/** Replacing an address deletes the old recipient and returns the new one. */
export function replaceOpsAlertRecipientAddress(id: string, body: ReplaceRecipientAddressBody) {
  return apiFetch<RecipientView>(`/ops-alerts/recipients/${encodeURIComponent(id)}/replace-address`, {
    method: 'POST',
    ...jsonBody(body),
  });
}

/** The one response that carries an address in full: audited, never cached. Hold it only in the dialog. */
export function revealOpsAlertRecipient(id: string) {
  return apiFetch<RecipientReveal>(`/ops-alerts/recipients/${encodeURIComponent(id)}/reveal`, { method: 'POST', body: '{}' });
}

export function testOpsAlertRecipient(id: string) {
  return apiFetch<RecipientTestResult>(`/ops-alerts/recipients/${encodeURIComponent(id)}/test`, { method: 'POST', body: '{}' });
}

/** Every recipient's history and the routing events. */
export function getOpsAlertRecipientsAudit(page?: number) {
  return apiFetch<Omit<AdminAuditPage, 'items'> & { items: RecipientAuditEntry[] }>(
    `/ops-alerts/recipients/audit${auditQuery(page)}`,
  );
}

export function getOpsAlertRecipientAudit(id: string, page?: number) {
  return apiFetch<Omit<AdminAuditPage, 'items'> & { items: RecipientAuditEntry[] }>(
    `/ops-alerts/recipients/${encodeURIComponent(id)}/audit${auditQuery(page)}`,
  );
}

export function getOpsAlertRouting() {
  return apiFetch<RoutingState>('/ops-alerts/routing');
}

/** SUPER_ADMIN only (OPS_ALERT_ROUTING_MANAGE). Imports OPS_ALERT_EMAIL as a managed recipient. */
export function importOpsAlertEnvRecipient() {
  return apiFetch<RecipientView>('/ops-alerts/routing/import-env', { method: 'POST', body: '{}' });
}

export function previewOpsAlertCutover() {
  return apiFetch<RoutingPreview>('/ops-alerts/routing/cutover/preview', { method: 'POST', body: '{}' });
}

export function applyOpsAlertCutover(body: ApplyCutoverBody) {
  return apiFetch<RoutingState>('/ops-alerts/routing/cutover', { method: 'POST', ...jsonBody(body) });
}

export function previewOpsAlertRevert() {
  return apiFetch<RoutingPreview>('/ops-alerts/routing/revert/preview', { method: 'POST', body: '{}' });
}

export function applyOpsAlertRevert(body: ApplyRevertBody) {
  return apiFetch<RoutingState>('/ops-alerts/routing/revert', { method: 'POST', ...jsonBody(body) });
}

export function rewrapOpsAlertRecipients() {
  return apiFetch<RewrapResult>('/ops-alerts/routing/rewrap', { method: 'POST', body: '{}' });
}

export function rehashOpsAlertRecipients() {
  return apiFetch<RehashResult>('/ops-alerts/routing/rehash', { method: 'POST', body: '{}' });
}
