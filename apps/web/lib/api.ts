export * from './formatters';
export * from './request-reports';
export * from './reviews';
import type { CategoryDeliveryModel, RequestDeliveryMode, ServiceAreaScope } from '@taktic/shared';
import type { ProviderRequestReport } from './request-reports';
import type { PublicReviewSummary, ReviewSummary } from './reviews';
import {
  DEFAULT_UNVIEWED_OFFER_REFUND_WINDOW_HOURS,
  unviewedOfferRefundNotice,
  type OfferRefundSettlement,
} from './formatters';
// Re-exported by the `export *` above; imported by name as well because a
// re-export does not put the name in this module's own scope.
import type { SupportTicketStatus } from './formatters';

import { cache } from 'react';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { readMarketplacePublishPolicy } from './request-next-steps';
import type { BusinessRegistrationView } from './business-registration';
import type { RequestReachState } from './request-lifecycle';

const apiUrl = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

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
 * The request column a question is bound to, when it is bound to one.
 *
 * A bound question is not rendered as its own input: it renames the built-in
 * field it names, and can make it mandatory for this category. The answer stays
 * in the column the rest of the product already reads.
 */
export type QuestionSystemField = 'ADDRESS' | 'BUDGET' | 'DESCRIPTION' | 'PREFERRED_DATE';

/**
 * How a condition compares the expected values against the answer.
 *
 * ANY — at least one of them was chosen. ALL — every one of them was. They
 * differ only for a multi-select source; the API refuses ALL anywhere else.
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
  key: string;
  label: string;
  helpText: string | null;
  type: QuestionType;
  isRequired: boolean;
  options: QuestionOption[] | null;
  systemField?: QuestionSystemField | null;
  isRouter?: boolean;
  conditions?: QuestionCondition[];
  routerRules?: QuestionRouterRule[];
  sortOrder: number;
};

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

export type CategoryKind = 'GROUP' | 'LEAF' | 'ROUTER';

export type Category = {
  id: string;
  name: string;
  slug: string;
  /** SEO-004: the packaged illustration's key; it does not follow the slug. */
  illustrationKey?: string | null;
  description: string | null;
  imageUrl?: string | null;
  coverImageUrl?: string | null;
  iconKey?: CategoryIconKey | string | null;
  /**
   * LEAF for every category the public catalogue lists. A ROUTER is reachable
   * by slug — it is the question that decides which leaf the customer meant —
   * and is never listed.
   */
  kind?: CategoryKind;
  /**
   * MATCH-001: how the service is delivered — ON_SITE, REMOTE or HYBRID.
   * Absent on an API older than the field, which every reader treats as ON_SITE.
   */
  deliveryModel?: CategoryDeliveryModel;
  sortOrder: number;
  questions?: Question[];
  /** When the row last changed; the sitemap's `lastmod`, and nothing else reads it. */
  updatedAt?: string;
  /**
   * Whether the category's page may be indexed (SEO-003), decided by the API
   * — the same rule the sitemap lists it by. Only on the public detail; read
   * as `=== true`, so absent is closed.
   */
  seoIndexable?: boolean;
  /**
   * SEO-004, public detail only. The page's own `<title>` and meta
   * description as an operator wrote them; null falls back (name, then the
   * description-derived text). Plain text.
   */
  seoTitle?: string | null;
  seoDescription?: string | null;
  /** The editorial blocks the index rule reads — plain text, rendered as text. */
  editorialDecisionGuide?: string | null;
  editorialPriceFactors?: string | null;
  editorialFaq?: CategoryFaqItem[] | null;
};

export type CategoryFaqItem = { question: string; answer: string };

/** One step of a routed flow, as the customer's browser carries it. */
export type RouterSelection = {
  questionKey: string;
  optionKey: string;
};

/** What POST /categories/routing/resolve answers. */
export type RoutingResolution = {
  entryCategorySlug: string;
  categorySlug: string;
  categoryName: string;
  kind: CategoryKind;
  pendingRouterQuestionKey: string | null;
  isFinal: boolean;
};

export type ServiceRequest = {
  id: string;
  status: string;
};

export type AuthUser = {
  id: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  role: 'SUPER_ADMIN' | 'CUSTOMER' | 'PROVIDER' | 'ADMIN';
  isActive: boolean;
  /**
   * When the account proved its own `phone` (User.phoneVerifiedAt). Only on
   * the session's own user; display only — the API decides what it grants.
   */
  phoneVerifiedAt?: string | null;
  /** When the account proved its own `email` (User.emailVerifiedAt). Same terms. */
  emailVerifiedAt?: string | null;
};

export type CustomerServiceRequest = {
  id: string;
  requestNumber: string | null;
  status: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  city: string;
  district: string;
  /** MATCH-001: the mode this request was created with; absent reads ON_SITE. */
  deliveryMode?: RequestDeliveryMode;
  /*
   * What the customer typed into the form, as they typed it. Each is null when
   * the form field was left empty — the API never fills one in — and optional
   * here only so an older answer without the column still reads. The detail
   * screen shows a row per value and no row for a null.
   */
  neighborhood?: string | null;
  addressNote?: string | null;
  /** Minor units (kuruş), like every amount the API stores. */
  budgetMin?: number | null;
  budgetMax?: number | null;
  description?: string | null;
  /** The preferred range's two ends as stored instants; the end is null on a legacy single date. */
  preferredDate: string | null;
  preferredDateEnd: string | null;
  urgency: string | null;
  /**
   * QUALITY-SCORE-001: the customer sees the label and what they could add —
   * never the number or how it was worked out (that is the business's view).
   * Tips are empty on a request scored before the current model.
   */
  qualityLabel: RequestQualityLabel;
  qualityTips: RequestQualityTip[];
  /** null until the customer proves control of customerPhone with a one-time code. */
  phoneVerifiedAt: string | null;
  /**
   * True only while the one thing the request waits for is that proof: the
   * gate is on, the number is unproven and the request is still SUBMITTED.
   * The owner's own reads carry it; `SUBMITTED` alone never means this.
   * Optional so an older API answer reads as "not waiting on you".
   */
  awaitingPhoneVerification?: boolean;
  /** When the request went live — at birth, on verification, or by an operator. */
  approvedAt?: string | null;
  /** When an operator last moderated it; null on a request nobody moderated. */
  moderatedAt?: string | null;
  /** Only while REJECTED; null on a request refused before the standard reasons. */
  rejection?: Rejection | null;
  /** Set by the expiry scheduler when the request's 14-day window ran out. */
  expiredAt: string | null;
  /** Set when the customer marked the job done; the review window runs from here. */
  completedAt?: string | null;
  submittedAt: string;
  offersCount: number;
  /**
   * The offers that wait for the customer's decision: live ones of the round
   * the request is in now. Optional so an older API answer still reads.
   */
  pendingOffersCount?: number;
  /**
   * The customer's own review of the matched provider — enough for the row to
   * say "you rated this 4" or "your review was removed", and no more. The
   * comment lives on the review screen, not here.
   */
  review?: { id: string; rating: number; removedAt: string | null } | null;
  category: {
    id: string;
    name: string;
    slug: string;
    illustrationKey?: string | null;
  };
  /**
   * The vitrin lead this request came from, when it came from one.
   *
   * Null on every request submitted through the ordinary form, which is nearly
   * all of them. It is on the customer's own list rather than behind a second
   * endpoint because the decision it can carry has to be findable: the fallback
   * question is mailed once and never chased.
   */
  showcaseLead?: CustomerRequestShowcaseLead | null;
};

/**
 * One answer the customer gave to a category question, from
 * `GET /service-requests/my/:id`. `displayValue` is the answer in words — the
 * option's label for a select, the text for a text field — so the screen
 * never prints an option key.
 */
export type CustomerRequestAnswer = {
  questionKey: string;
  questionLabel: string;
  questionType: string;
  value: unknown;
  displayValue: string;
};

/** The single-request read: the list row plus the answers. Owner only. */
export type CustomerServiceRequestDetail = CustomerServiceRequest & {
  answers: CustomerRequestAnswer[];
  /**
   * G-10 / PR-A: where a live request stands with the businesses that could
   * answer it — a state, never a count or a name. Optional so an older API
   * answer reads as "unknown", which every sentence treats neutrally.
   */
  reach?: { state: RequestReachState };
  /** REL-002 Faz 3; optional so an older API answer still reads. */
  currentRound?: CustomerMatchRound;
  rounds?: CustomerMatchRoundHistory[];
  serviceIssue?: CustomerServiceIssueView;
};

export type MatchRoundStatus = 'OPEN' | 'MATCHED' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED' | 'FAILED';

export type ServiceIssueReason =
  | 'PROVIDER_NO_SHOW'
  | 'WORK_NOT_STARTED'
  | 'WORK_NOT_COMPLETED'
  | 'PROVIDER_STOPPED_WORK'
  | 'PROVIDER_CANCELLED_BEFORE_START'
  | 'OTHER';

/** Where the request's matching stands right now (REL-002). */
export type CustomerMatchRound = {
  id: string;
  roundNumber: number;
  status: MatchRoundStatus;
  openedAt: string;
  publishedAt: string | null;
  expiresAt: string | null;
  matchedAt: string | null;
  failedAt: string | null;
};

/** One round of the request's history, as its owner may see it. */
export type CustomerMatchRoundHistory = CustomerMatchRound & {
  isCurrent: boolean;
  completedAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  provider: { businessName: string } | null;
  offerId: string | null;
  /** The owner's own report on a FAILED round; never the provider's side. */
  issue: { incidentNumber: string; reason: ServiceIssueReason; reportedAt: string; status: 'RECORDED' } | null;
  /** That round's conversation, read-only once the round ended. */
  messageThreadId: string | null;
};

/**
 * Whether the owner may report a service issue now — computed on the server
 * from the accepted offer's promised days and the server's clock. The screen
 * renders it and never judges a date itself.
 */
export type CustomerServiceIssueView = {
  canReport: boolean;
  roundId: string | null;
  availableReasons: ServiceIssueReason[];
  reasons: { reason: ServiceIssueReason; available: boolean; opensOn: string | null }[];
  nextOpensOn: string | null;
  unavailableReason: 'FEATURE_DISABLED' | 'NOT_MATCHED' | 'SCHEDULE_MISSING' | 'NOT_YET_AVAILABLE' | null;
  supportOnly: boolean;
  maxAutoRoundsReached: boolean;
  consequence: 'REOPEN' | 'ADMIN_REVIEW' | null;
};

/** The customer's own view of their vitrin lead. Nothing about the placement. */
export type CustomerRequestShowcaseLead = {
  id: string;
  status: ShowcaseLeadStatus;
  urgencyBucket: ShowcaseLeadUrgency;
  slaHours: number;
  slaDueAt: string;
  breachedAt: string | null;
  fallbackAskedAt: string | null;
  fallbackDecision: ShowcaseLeadFallbackDecision | null;
  fallbackDecidedAt: string | null;
  releasedAt: string | null;
  closedAt: string | null;
  closeReason: ShowcaseLeadCloseReason | null;
  createdAt: string;
  cardTitle: string;
  kind: ShowcaseCardKind;
  listedServicePriceAmount?: number | null;
  provider: { id: string; businessName: string };
};

export type ProviderStatus = 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';

/** D3: the standard reason of a refusal — all its recipient is told about why. */
export type Rejection = { label: string; nextStep: string };

/**
 * A service as the application form offers it.
 *
 * Narrower than `Category` on purpose, and served by its own endpoint: it says
 * what a business needs to pick a service and nothing about how ready that
 * service is, which is the operator's question and stays on their panel.
 */
export type ProviderEnrollmentCategory = {
  id: string;
  name: string;
  slug: string;
  iconKey: string | null;
  imageUrl: string | null;
  illustrationKey?: string | null;
  parent: { id: string; name: string; slug: string } | null;
  /** LIVE takes requests today; UPCOMING has not been released yet. */
  availability: 'LIVE' | 'UPCOMING';
  /** MATCH-001: a REMOTE-only provider needs no service area; absent reads ON_SITE. */
  deliveryModel?: CategoryDeliveryModel;
};

export type ProviderServiceCategory = {
  id: string;
  category: {
    id: string;
    name: string;
    slug: string;
  };
};

export type ProviderServiceArea = {
  id: string;
  /** Derived by the API from the levels below; a client never sends it. */
  scope: ServiceAreaScope;
  city: string;
  district: string | null;
  neighborhood: string | null;
};

/**
 * `GET /providers/:id` narrows its payload by viewer: anonymous and unrelated
 * callers get the public business card only. Everything the API strips from the
 * public projection is optional here, and `visibility` says which shape arrived.
 */
export type ProviderVisibility = 'public' | 'owner' | 'admin';

export type ProviderProfile = {
  id: string;
  userId?: string | null;
  /** Set only when a guest application was claimed; that is what freezes the
   * contact address. A profile a provider created for themselves has none. */
  claimedAt?: string | null;
  visibility?: ProviderVisibility;
  businessName: string;
  contactName?: string;
  phone?: string;
  email?: string | null;
  suspendedAt?: string | null;
  /** Only on the owner's own reads, and only while REJECTED; null on an older refusal. */
  rejection?: Rejection | null;
  city: string;
  district: string;
  addressNote?: string | null;
  description: string | null;
  status: ProviderStatus;
  /** CMP-006 PR-C: type and masked number only; absent on the public shape. */
  businessRegistration?: BusinessRegistrationView;
  /** The unverified legacy tax pair, the number masked; absent on the public shape. */
  taxType?: string | null;
  taxNumberMasked?: string | null;
  user?: {
    id: string;
    email: string | null;
    phone: string | null;
    name: string | null;
    role: 'SUPER_ADMIN' | 'CUSTOMER' | 'PROVIDER' | 'ADMIN';
  } | null;
  serviceCategories: ProviderServiceCategory[];
  /**
   * Unreleased services this provider has joined — present on their own view
   * and the operator's, and on nobody else's. Absent from the public shape
   * entirely, which is why it is optional here.
   */
  upcomingServiceCategories?: ProviderServiceCategory[];
  serviceAreas: ProviderServiceArea[];
  /** Public projection only: whether the profile page may be indexed (SEO-003). Read as `=== true`. */
  seoIndexable?: boolean;
};

export type ProviderDashboard = {
  provider: ProviderProfile | null;
  creditBalance?: number;
  activeOffersCount?: number;
  recentOffersCount?: number;
  matchingApprovedRequestsCount?: number;
  /** The business's own figures — every live review, no public threshold. */
  reviewSummary?: ReviewSummary;
};

export type RequestQualityLabel = 'LOW' | 'MEDIUM' | 'HIGH';

/** One component the customer could still add; see qualityTipText. */
export type RequestQualityTip = 'DESCRIPTION' | 'OPTIONAL_QUESTIONS' | 'BUDGET' | 'TIMING';

/**
 * One row of a request's quality breakdown. `points`, `max` and `passed` are
 * on every row the API has ever written. The rest belong to the current model
 * (QUALITY-SCORE-001) and are absent on a row written before it:
 * `applicable: false` is a row that left the denominator, and the counts say
 * why a row scored what it did.
 */
export type RequestQualityBreakdownComponent = {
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

export type ProviderRequestAnswer = {
  id: string;
  questionKey: string;
  questionLabel: string;
  questionType: string;
  value: unknown;
  /** The answer in words; see lib/answer-text. */
  displayValue?: string;
  createdAt: string;
};

export type ExistingOfferSummary = {
  id: string;
  status: OfferStatus;
  /** Set exactly when `status` is CANCELLED: the request was taken down or cancelled. */
  cancelledAt: string | null;
  priceAmount: number;
  creditCost: number;
  creditSpentTransactionId: string | null;
  creditRefundedTransactionId: string | null;
  creditRefundedAt: string | null;
  refundEligibility: RefundEligibility;
  /**
   * Server-worded Turkish for an offer the platform closed, null for every
   * other status. Rendered as-is: the sentence is the API's, not the screen's.
   */
  closureNotice: string | null;
  submittedAt: string;
};

/** Why an otherwise matching request cannot be offered on. */
export type OfferBlockedReason = 'CATEGORY_INACTIVE' | 'CATEGORY_PRICE_UNSET';

export type ProviderRequestListItem = {
  id: string;
  /** The reference both sides quote. Optional so an older API answer still reads. */
  requestNumber?: string | null;
  category: {
    id: string;
    name: string;
    slug: string;
    illustrationKey?: string | null;
    isActive: boolean;
    offerCreditCost: number | null;
  };
  /**
   * Credits this offer would cost, taken from the request's category. `null`
   * exactly when `canOffer` is false, and `offerBlockedReason` says why.
   */
  offerCreditCost: number | null;
  canOffer: boolean;
  offerBlockedReason: OfferBlockedReason | null;
  city: string;
  district: string;
  neighborhood: string | null;
  /**
   * MATCH-001: the request's own delivery mode. REMOTE reached this provider
   * regardless of their service areas; the screens say "Uzaktan" next to the
   * place. Optional so an API older than the field still reads (ON_SITE).
   */
  deliveryMode?: RequestDeliveryMode;
  budgetMin: number | null;
  budgetMax: number | null;
  preferredDate: string | null;
  preferredDateEnd: string | null;
  urgency: string | null;
  qualityScore: number;
  qualityLabel: RequestQualityLabel;
  submittedAt: string;
  createdAt: string;
  answersCount: number;
};

export type ProviderRequestDetail = Omit<ProviderRequestListItem, 'answersCount'> & {
  /** Whether the customer wrote one. Its text opens only with an accepted offer. */
  hasAddressNote?: boolean;
  description: string | null;
  qualityScoreBreakdown: Record<string, RequestQualityBreakdownComponent> | null;
  existingOffer: ExistingOfferSummary | null;
  providerCreditBalance?: number;
  /**
   * This provider's own report on the request, or null. Never another
   * provider's — the API scopes the lookup to the caller.
   */
  myReport: ProviderRequestReport | null;
  answers: ProviderRequestAnswer[];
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

/**
 * Where an offer stands under the 48-hour unviewed-offer refund rule.
 *
 * `null` — on `policyStatus` — is not a fourth state. It means the offer was
 * submitted before the rule shipped, and the panel renders no policy state at
 * all for it rather than inventing one.
 */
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
  unviewedRefundPolicy: boolean;
  /**
   * The window this offer was sold under and the exact moment its credit
   * becomes refundable — this offer's own snapshot, not the platform's current
   * setting. Null for an offer outside the rule.
   */
  windowHours: number | null;
  eligibleAt: string | null;
  policyStatus: UnviewedRefundPolicyStatus | null;
  policyStatusLabel: string | null;
};

export type ProviderOffer = {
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
  /** The net of the refund (CMP-004 S4); null until the offer is refunded. */
  creditRefundSettlement: OfferRefundSettlement | null;
  /**
   * BUG-OFFER-REFUND-ACCEPT-001: when an acceptance charged a refunded offer
   * again, and when (if ever) that second charge was refunded, with its net.
   */
  creditRechargedAt: string | null;
  creditRechargeRefundedAt: string | null;
  creditRechargeRefundSettlement: OfferRefundSettlement | null;
  refundEligibility: RefundEligibility;
  /** See ExistingOfferSummary.closureNotice. */
  closureNotice: string | null;
  submittedAt: string;
  viewedAt: string | null;
  acceptedAt: string | null;
  rejectedAt: string | null;
  withdrawnAt: string | null;
  /** Set exactly when `status` is CANCELLED: the request was taken down or cancelled. */
  cancelledAt: string | null;
  request: {
    id: string;
    requestNumber: string | null;
    city: string;
    /** City and district only — see providerOfferInclude on the API side. */
    district: string;
    budgetMin: number | null;
    budgetMax: number | null;
    preferredDate: string | null;
    preferredDateEnd: string | null;
    urgency: string | null;
    qualityScore: number;
    status: string;
    category: {
      id: string;
      name: string;
      slug: string;
    };
  };
  /**
   * The brief, served by the offer-detail route and only for an offer the API
   * itself sees as ACCEPTED. Null for every other status, and absent from the
   * offers list entirely — hence optional, and never a source the screen has
   * to gate on its own. It carries no contact detail and no street-level location: who the
   * customer is and how to reach them stays with the contact-sharing flow.
   */
  acceptedWorkScope?: ProviderAcceptedWorkScope | null;
  /**
   * REL-002 Faz 3: what became of the match this offer won (detail route
   * only). FAILED: the customer reported a service issue; the offer stays
   * ACCEPTED and paid, the request is closed to this business.
   */
  matchOutcome?: 'ACTIVE' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | null;
  /** Whether the request's own screen would open for this business now. */
  canOpenRequest?: boolean;
  /** H-05: when the job this offer won was marked done; null for every other offer. */
  jobCompletedAt: string | null;
  matchFailure?: { failedAt: string; incidentNumber: string; reason: ServiceIssueReason } | null;
};

export type ProviderAcceptedWorkScope = {
  description: string | null;
  requiredAnswers: Array<{
    questionKey: string;
    questionLabel: string;
    questionType: string;
    value: unknown;
    displayValue?: string;
  }>;
};

export type RequestOfferPreview = {
  id: string;
  offerNumber: string | null;
  provider: {
    id: string;
    businessName: string;
    city: string;
    district: string;
    /**
     * The provider's public rating, read from the provider rather than the
     * offer: null below the public threshold and null for everybody while the
     * switch is off, decided by the API so this card and the vitrin agree.
     */
    reviewSummary: PublicReviewSummary;
  };
  status: OfferStatus;
  priceAmount: number;
  currency: string;
  estimatedStartDate: string | null;
  estimatedCompletionDate: string | null;
  message: string;
  warrantyNote: string | null;
  creditCost: number;
  creditRefundedAt: string | null;
  submittedAt: string;
  /** When the customer opened it; null until they do. */
  viewedAt: string | null;
};

export type RequestOfferDetail = RequestOfferPreview & {
  requestId: string;
  acceptedAt: string | null;
  rejectedAt: string | null;
};

/**
 * Whether contact sharing is on, and which text the request form must link to.
 * Comes from the API so the flag has exactly one source of truth; carries no
 * personal data.
 */
export type ContactDisclosureConfig = {
  enabled: boolean;
  disclosureUrl: string | null;
  disclosureVersion: string | null;
};

/**
 * The details a matched party may see about the other one. These only ever
 * arrive from the dedicated matched-contact routes — no offer projection
 * carries them, before or after the match.
 */
export type MatchedProviderContact = {
  requestId: string;
  offerId: string;
  revealedAt: string;
  disclosureVersion: string;
  provider: {
    id: string;
    businessName: string;
    contactName: string;
    phone: string;
    email: string | null;
    city: string;
    district: string;
  };
};

export type MatchedCustomerContact = {
  requestId: string;
  offerId: string;
  revealedAt: string;
  disclosureVersion: string;
  customer: {
    customerName: string;
    customerPhone: string;
    customerEmail: string | null;
  };
  /** Absent on an API from before the address note moved here. */
  location?: {
    city: string;
    district: string;
    neighborhood: string | null;
    addressNote: string | null;
  };
};

/**
 * Reads the disclosure config, treating any failure as "off".
 *
 * A form that cannot reach the API must not render an acknowledgement it cannot
 * describe — and with the feature off there is nothing to show anyway.
 */
export async function getContactDisclosure(): Promise<ContactDisclosureConfig> {
  try {
    return await apiFetch<ContactDisclosureConfig>('/contact-sharing/disclosure');
  } catch {
    return { enabled: false, disclosureUrl: null, disclosureVersion: null };
  }
}

/**
 * Why a matched party cannot be shown the other side's details right now.
 *
 * A closed set, and each member is a different sentence on screen. Collapsing
 * them into "no data" is what made a failed match look like an empty one: the
 * customer had accepted an offer, the platform had told them the match was
 * complete, and the section that was supposed to carry the phone number simply
 * was not rendered — with nothing anywhere saying why.
 */
export type MatchedContactUnavailableReason =
  /** The deployment has contact sharing switched off. */
  | 'sharing-off'
  /** Matched, but no reveal is on record — the match predates the sharing. */
  | 'not-recorded'
  /** The API could not be reached, or answered in a way this screen cannot use. */
  | 'unreachable';

export type MatchedContactResult<T> =
  | { state: 'ready'; contact: T }
  /** The viewer is not one of the two parties. Nothing is rendered, by design. */
  | { state: 'hidden' }
  | { state: 'unavailable'; reason: MatchedContactUnavailableReason };

/**
 * Loads matched contact details, and says which kind of "no" it got.
 *
 * 403 and 401 stay silent: the caller is not a party to this match, and a
 * screen that explained itself there would be telling a stranger that a match
 * exists. Everything else is a state a party is entitled to an explanation
 * for — the screens above decide whether the viewer is one.
 */
export async function loadMatchedContact<T>(path: string): Promise<MatchedContactResult<T>> {
  try {
    return { state: 'ready', contact: await apiFetch<T>(path) };
  } catch (error) {
    if (!(error instanceof ApiError)) {
      return { state: 'unavailable', reason: 'unreachable' };
    }

    if (error.status === 403 || error.status === 401) {
      return { state: 'hidden' };
    }

    if (error.status === 409) {
      return { state: 'unavailable', reason: 'sharing-off' };
    }

    if (error.status === 404) {
      return { state: 'unavailable', reason: 'not-recorded' };
    }

    return { state: 'unavailable', reason: 'unreachable' };
  }
}

/**
 * What to tell a matched party when the details cannot be shown.
 *
 * Says what happened and what to do, and nothing about the other party — these
 * render on a screen that was supposed to be carrying a phone number, so the
 * one thing they must not do is leak a fragment of it.
 */
export const MATCHED_CONTACT_UNAVAILABLE_MESSAGES: Record<
  MatchedContactUnavailableReason,
  string
> = {
  'sharing-off':
    'İletişim bilgisi paylaşımı bu kurulumda kapalı olduğu için karşı tarafın bilgileri gösterilemiyor. Eşleşmeniz geçerlidir; destek ekibiyle iletişime geçebilirsiniz.',
  'not-recorded':
    'Bu eşleşme için iletişim paylaşımı kaydı bulunmuyor, bu yüzden bilgiler gösterilemiyor. Eşleşmeniz geçerlidir; destek ekibiyle iletişime geçebilirsiniz.',
  unreachable:
    'İletişim bilgileri şu anda yüklenemedi. Eşleşmeniz duruyor; lütfen sayfayı yenileyin, sorun sürerse destek ekibiyle iletişime geçin.',
};

/**
 * The provider's sentence for an offer they won. A match that is over closes
 * the customer's details on purpose, and the API's 404 cannot say so by
 * itself: told "no sharing record", a business that finished the job would go
 * looking for a fault that is not there.
 */
export function providerContactUnavailableMessage(
  reason: MatchedContactUnavailableReason,
  offer: { jobCompletedAt?: string | null; matchOutcome?: ProviderOffer['matchOutcome'] },
): string {
  if (offer.jobCompletedAt || offer.matchOutcome === 'COMPLETED') {
    return 'İş tamamlandığı için müşterinin iletişim bilgileri artık gösterilmiyor.';
  }
  if (offer.matchOutcome === 'FAILED' || offer.matchOutcome === 'CANCELLED') {
    return 'Eşleşme sona erdiği için müşterinin iletişim bilgileri artık gösterilmiyor.';
  }
  return MATCHED_CONTACT_UNAVAILABLE_MESSAGES[reason];
}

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
};

/** What an offer package sells. */
export type OfferPackageType = 'ONE_TIME_CREDITS' | 'MONTHLY_QUOTA' | 'CATEGORY_UNLIMITED';

export type ProviderEntitlementStatus = 'ACTIVE' | 'EXPIRED' | 'PAST_DUE' | 'CANCELLED';

export type EntitlementRenewalFailureCode =
  | 'PROVIDER_UNSUPPORTED'
  | 'PAYMENT_METHOD_MISSING'
  | 'PAYMENT_DECLINED'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_REJECTED'
  | 'PROVIDER_TIMEOUT'
  | 'AUTO_RENEW_DISABLED'
  | 'ENTITLEMENT_NOT_RENEWABLE';

export type EntitlementScopeEntry = {
  categoryId: string;
  name: string;
  kind: 'GROUP' | 'LEAF' | 'ROUTER';
};

/**
 * One 30-day period the provider bought.
 *
 * Deliberately carries no payment credential: the API never selects the stored
 * payment-method reference into any response, and the admin view reports only
 * whether one exists.
 */
export type ProviderEntitlement = {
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
  /** Inside its own clock and ACTIVE — the only state that pays for offers. */
  usable: boolean;
  /** Paid for, but not started yet: an early renewal waiting its turn. */
  queued: boolean;
  quotaTotal: number | null;
  quotaRemaining: number | null;
  dailyOfferLimit: number | null;
  dailyOfferUsed: number | null;
  scope: EntitlementScopeEntry[];
  autoRenewEnabled: boolean;
  autoRenewConsentAt: string | null;
  cancelledAt: string | null;
  lastRenewalAttemptAt: string | null;
  lastRenewalFailureCode: EntitlementRenewalFailureCode | null;
  periodIndex: number;
  createdAt: string;
};

/**
 * Whether automatic renewal can be offered at all.
 *
 * Read from the bound payment adapter, not from configuration. When
 * `available` is false the screens say so as a fact and offer manual renewal —
 * there is no disabled switch and no "coming soon".
 */
export type AutoRenewCapability = {
  available: boolean;
  unsupportedReason: 'NO_STORED_PAYMENT_METHOD' | 'NO_LIVE_MODE' | null;
  message: string | null;
  periodDays: number;
};

export type ProviderEntitlements = {
  providerId: string;
  autoRenew: AutoRenewCapability;
  entitlements: ProviderEntitlement[];
};

export type OfferPackageScopeEntry = {
  categoryId: string;
  name: string;
  kind: 'GROUP' | 'LEAF' | 'ROUTER';
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
};

export type PurchasableOfferPackage = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  type: OfferPackageType;
  priceAmount: number;
  currency: string;
  creditAmount: number;
  quotaCredits: number | null;
  periodDays: number | null;
  dailyOfferLimit: number | null;
  scope: OfferPackageScopeEntry[];
  purchasable: boolean;
  unavailableCode: string | null;
  unavailableReason: string | null;
};

export type OfferPackageCatalogue = {
  providerId: string;
  periodDays: number;
  packages: PurchasableOfferPackage[];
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
};

/** One promotion lot the provider can still spend from (CMP-004 S4). */
export type ProviderPromoLot = {
  id: string;
  remainingCredits: number;
  expiresAt: string;
  campaignName: string;
  /**
   * CAMPAIGN-CREDIT-POLICY-001: where this lot stands against paid credit —
   * PROMO_FIRST pays before it, PAID_FIRST only after it is gone.
   */
  spendPriority: 'PROMO_FIRST' | 'PAID_FIRST';
};

/**
 * The provider's own spendable promotion: total and the live lots, soonest
 * expiry first. Served by `GET /providers/me/credits/promo` — the session's
 * provider, no id on the request — never by the id-taking credits route.
 */
export type ProviderPromoCredits = { spendableCredits: number; lots: ProviderPromoLot[] };

export type ProviderCredits = {
  providerId: string;
  balance: number;
  transactions: ProviderCreditTransaction[];
};

/**
 * Which payment adapter the API is wired to.
 *
 * `mock` renders the in-app, clearly-labelled test checkout this application
 * has always had. `lemon-squeezy-test` opens a Lemon Squeezy **sandbox** hosted
 * page. Neither collects real money, and there is no live value: live payment
 * collection is not part of this build.
 */
export type PaymentProviderKind = 'mock' | 'lemon-squeezy-test';

export type PaymentMode = {
  provider: PaymentProviderKind;
  mode: 'test';
  liveEnabled: false;
  /** False where no purchase can be opened; the screens then explain instead of offering a button. */
  checkoutAvailable: boolean;
};

/**
 * CMP-006 PR-A. The purchase terms a credit-package checkout must show and
 * have accepted — or `required: false` while the API's release gate is
 * closed, in which case the checkout form is exactly what it always was.
 *
 * `legalReviewStatus: 'PENDING'` means the text is a draft awaiting legal
 * review; the screen labels it TASLAK and never calls it an approved contract.
 * The API serves a draft only on a local stack or in tests.
 */
export type PurchaseTerms =
  | { required: false }
  | {
      required: true;
      documentKey: string;
      version: string;
      legalReviewStatus: 'PENDING' | 'APPROVED';
      /**
       * CMP-006 PR-B.1: true under `PURCHASE_TERMS_GATE=test` — the TEST
       * document set, never served on production. The screen then says
       * "Test ortamı — üretim sözleşmesi değildir".
       */
      testMode: boolean;
      documents: { key: string; title: string; text: string }[];
    };

export type AdminPaymentConfig = PaymentMode & {
  configurableKeys: string[];
  /** Names of unfilled settings. The API never returns their values. */
  missingConfig: string[];
  ready: boolean;
};

/**
 * What starting a checkout returns.
 *
 * `checkout.url` is null when the provider has no hosted page — the mock
 * adapter — and the web app renders its own checkout screen instead. Nothing in
 * this response loads credits: the purchase stays PENDING until a
 * signature-verified webhook says otherwise.
 */
export type CheckoutSessionResponse = {
  purchase: PackagePurchase;
  checkout: {
    provider: PaymentProviderKind;
    mode: 'test';
    url: string | null;
    expiresAt: string | null;
    reused: boolean;
  };
};

export type PackagePurchaseStatus = 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED' | 'EXPIRED' | 'REFUNDED';

export type PackagePurchase = {
  id: string;
  purchaseNumber: string | null;
  providerId: string;
  /**
   * Which catalogue the row was sold from. A credit package loads credits on
   * payment; a vitrin package grants a publication right instead, and the
   * screens after payment go to different places for the two.
   */
  kind: 'OFFER_PACKAGE' | 'SHOWCASE_PACKAGE';
  /** The credit package, or null for a vitrin package purchase. */
  packageId: string | null;
  status: PackagePurchaseStatus;
  creditAmountSnapshot: number;
  priceAmountSnapshot: number;
  currencySnapshot: string;
  packageNameSnapshot: string;
  /** SHOWCASE-ALLOWANCE-001 — free offers a vitrin purchase was sold with; null on a credit package. */
  freeOfferCountSnapshot: number | null;
  providerNote: string | null;
  adminNote: string | null;
  mockPaymentReference: string | null;
  mockPaymentFailureReason: string | null;
  paymentProvider: PaymentProviderKind | null;
  providerCheckoutUrl: string | null;
  providerCheckoutExpiresAt: string | null;
  paymentFailureCode: string | null;
  manualReviewReason: string | null;
  manualReviewAt: string | null;
  paidAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  refundedAt: string | null;
  creditTransactionId: string | null;
  /**
   * API-HARDENING-001: the payment was captured but its credit is held
   * (it would pass the balance bound). Null for an ordinary purchase. While
   * OPEN the purchase still reads PENDING and must not be offered for payment.
   */
  creditHold?: {
    status: 'OPEN' | 'SETTLED' | 'REFUND_REPORTED';
    chargedAmountMinor: number;
    currency: string;
    creditAmount: number;
    openedAt: string;
    resolvedAt: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
  provider?: {
    id: string;
    businessName: string;
    contactName: string;
    email: string | null;
    city: string;
    district: string;
    status: ProviderStatus;
  };
  package?: {
    id: string;
    name: string;
    slug?: string;
    creditAmount: number;
    priceAmount: number;
    currency: string;
    isActive: boolean;
  };
};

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

/** The published refund policy: the window, and the sentence built from it. */
export type RefundPolicy = {
  unviewedOfferRefundWindowHours: number;
  unviewedOfferRefundNotice: string;
};

/**
 * The refund window a new offer would be created with, for the screens that
 * describe the promise before an offer exists.
 *
 * Falls back to the product default when the API cannot be reached, because the
 * alternative is a page that either fails or prints a sentence with a hole in
 * it. The default is the value the platform itself uses when no operator has
 * saved one, so the fallback is the same answer the API would have given on a
 * fresh deployment — not a guess.
 *
 * A screen about an offer that *exists* must not call this: it has the offer's
 * own snapshot in `refundEligibility.windowHours`, and that is the term the
 * provider was actually sold.
 */
export async function getRefundPolicy(): Promise<RefundPolicy> {
  try {
    return await apiFetch<RefundPolicy>('/refund-policy');
  } catch {
    return {
      unviewedOfferRefundWindowHours: DEFAULT_UNVIEWED_OFFER_REFUND_WINDOW_HOURS,
      unviewedOfferRefundNotice: unviewedOfferRefundNotice(
        DEFAULT_UNVIEWED_OFFER_REFUND_WINDOW_HOURS,
      ),
    };
  }
}

/**
 * Whether a marketplace request is published the moment it is sent, for the
 * form that has to say what happens next.
 *
 * Read on every page load with the `cache: 'no-store'` every `apiFetch` uses,
 * so an operator flipping the switch is reflected on the next request the
 * customer makes — no client cache holds the old sentence.
 *
 * Fail-closed, in two layers: a fetch that fails or times out is "off", and a
 * body that is not the documented shape with a literal `true` is "off" as well
 * (see {@link readMarketplacePublishPolicy}). The review sentence is the
 * promise the platform can keep whatever the switch says; the instant one is
 * not, so it is never shown on a guess.
 *
 * Display only. The API decides the request's real status from the same switch
 * when the request is posted; nothing here is sent back.
 */
export async function getMarketplacePublishPolicy(): Promise<boolean> {
  try {
    return readMarketplacePublishPolicy(await apiFetch<unknown>('/marketplace-publish-policy'));
  } catch {
    return false;
  }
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
    throw new ApiError(response.status, await response.text());
  }

  return response.json() as Promise<T>;
}

/**
 * Runs a fetch and turns "not found" (and, for detail screens, "not yours")
 * into a proper 404 page rather than an error boundary.
 *
 * 403 is in the list on purpose. A signed-in customer who opens somebody else's
 * request, or a provider who opens a request outside its categories, is not
 * having an accident the error boundary should apologise for — and confirming
 * "this exists, you just may not see it" is more than they should learn. The
 * 404 copy already says both things: the record may be gone, or it may not be
 * yours.
 */
export async function fetchOrNotFound<T>(loader: () => Promise<T>): Promise<T> {
  try {
    return await loader();
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 404 || error.status === 403 || error.status === 400)
    ) {
      notFound();
    }

    throw error;
  }
}

/** Gaps a restart or a proxy produces; worth one more try. */
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const CURRENT_USER_RETRY_DELAY_MS = 300;

/**
 * One lookup per render: the layout and the page below it get the same answer,
 * rather than a header that says "signed out" above a signed-in page.
 */
const loadCurrentUser = cache(async (): Promise<AuthUser | null> => {
  try {
    return await apiFetch<AuthUser>('/auth/me');
  } catch (error) {
    if (isNoSession(error)) return null;
    // `fetch` itself rejecting means the API could not be reached.
    if (error instanceof ApiError && !TRANSIENT_STATUSES.has(error.status)) throw error;
  }

  await new Promise((resolve) => setTimeout(resolve, CURRENT_USER_RETRY_DELAY_MS));
  try {
    return await apiFetch<AuthUser>('/auth/me');
  } catch (error) {
    if (isNoSession(error)) return null;
    throw error;
  }
});

function isNoSession(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/**
 * Who is signed in, or null when the API says nobody is.
 *
 * Throws when the API cannot answer. "I could not find out" must never read as
 * "nobody": every panel page turns null into a redirect to the login screen,
 * so a one-second gap used to sign people out in front of their own data. The
 * route's error boundary offers to try again instead.
 */
export async function getCurrentUser(): Promise<AuthUser | null> {
  return loadCurrentUser();
}

/**
 * The same answer for a page that only words itself by it (a header, a
 * marketing page, a receipt) and must stay up while the API is away. Never use
 * it to decide a redirect or whose details a form carries.
 */
export async function getCurrentUserForDisplay(): Promise<AuthUser | null> {
  try {
    return await loadCurrentUser();
  } catch (error) {
    console.error('Could not read the current session', error instanceof ApiError ? error.status : 'unreachable');
    return null;
  }
}

/**
 * The signed-in customer's own account, as the settings screens read it.
 *
 * Deliberately a different shape from {@link AuthUser}: it carries the city the
 * session payload has no reason to hold, and `hasPassword`, which is what tells
 * the password screen whether there is a password to change at all. An account
 * the platform created for a guest request has none until the activation link
 * is followed.
 */
export type CustomerAccountProfile = {
  /** When the next verification link may be asked for; null or absent: now. */
  emailVerificationResendAt?: string | null;
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  role: AuthUser['role'];
  hasPassword: boolean;
  /**
   * The account's own proofs (User.emailVerifiedAt / User.phoneVerifiedAt),
   * for the badges on the settings screen. Optional so an older answer reads
   * as "not proven" rather than failing.
   */
  emailVerifiedAt?: string | null;
  phoneVerifiedAt?: string | null;
};

export async function getAccountProfile(): Promise<CustomerAccountProfile | null> {
  try {
    return await apiFetch<CustomerAccountProfile>('/account/profile');
  } catch {
    return null;
  }
}

/* ── Post-match messaging ──────────────────────────────────────────────────
 *
 * Everything below describes what the API actually returns to one of the two
 * matched parties. It is deliberately narrow: a counterpart's display name, the
 * job the conversation belongs to, and message bodies. No telephone number, no
 * e-mail address, no address note or neighbourhood, no credit or payment fact,
 * and nothing at all about a competing offer — those live behind the
 * matched-contact routes and stay there.
 */

export type MessageSenderRole = 'CUSTOMER' | 'PROVIDER';

export type ThreadMessage = {
  id: string;
  threadId: string;
  senderUserId: string;
  senderRole: MessageSenderRole;
  body: string;
  createdAt: string;
  /** Opaque paging position. Only ever handed back to the API. */
  cursor: string;
};

export type MessageThreadSummary = {
  id: string;
  requestId: string;
  offerId: string;
  /** Which side of this conversation the signed-in person is. */
  viewerRole: MessageSenderRole;
  counterpart: { name: string };
  request: {
    id: string;
    requestNumber: string | null;
    city: string;
    district: string;
    category: { id: string; name: string; slug: string };
  };
  lastMessageAt: string | null;
  /** Whether the other party has seen the viewer's own last message; false if they never wrote. */
  counterpartHasRead: boolean;
  createdAt: string;
  /**
   * REL-002 Faz 3: ACTIVE while the match is live; READ_ONLY once its round
   * ended (FAILED, COMPLETED, CANCELLED) — readable by the two of you, no new
   * message and no read mark. Optional so an older API answer reads as active.
   */
  mode?: 'ACTIVE' | 'READ_ONLY';
  closedReason?: 'FAILED' | 'COMPLETED' | 'CANCELLED' | null;
};

export type MessageThreadListEntry = MessageThreadSummary & {
  unreadCount: number;
  lastMessage: ThreadMessage | null;
};

export type MessageThreadDetail = MessageThreadSummary & {
  unreadCount: number;
  messages: ThreadMessage[];
  hasMoreBefore: boolean;
  olderCursor: string | null;
  latestCursor: string | null;
};

export type MessagePage = {
  messages: ThreadMessage[];
  hasMoreBefore: boolean;
  olderCursor: string | null;
  latestCursor: string | null;
  /** The same read mark the thread itself carries, so a poll can move it. */
  counterpartHasRead?: boolean;
};

export type MessageUnreadCount = {
  total: number;
  threads: number;
};

/**
 * Why a matched party has no conversation to open.
 *
 * A closed set, and each member is a different sentence on screen. It mirrors
 * MatchedContactUnavailableReason above and exists for the same reason: a match
 * that cannot carry a message screen must say so, rather than rendering an
 * empty one that reads as "nobody has written yet".
 */
export type ThreadUnavailableReason =
  | 'sharing-off'
  | 'not-recorded'
  | 'customer-not-registered'
  | 'provider-not-registered';

export const THREAD_UNAVAILABLE_MESSAGES: Record<ThreadUnavailableReason, string> = {
  'sharing-off':
    'İletişim paylaşımı bu kurulumda kapalı olduğu için mesajlaşma açılamıyor. Eşleşmeniz geçerlidir; destek ekibiyle iletişime geçebilirsiniz.',
  'not-recorded':
    'Bu eşleşme için iletişim paylaşımı kaydı bulunmuyor, bu yüzden mesajlaşma açılamıyor. Eşleşmeniz geçerlidir; destek ekibiyle iletişime geçebilirsiniz.',
  'customer-not-registered':
    'Bu talep bir kullanıcı hesabına bağlı olmadığı için mesajlaşma açılamıyor. Müşteriye iletişim bilgilerinden ulaşabilirsiniz.',
  'provider-not-registered':
    'Hizmet verenin işletme profili henüz bir hesaba bağlı olmadığı için mesajlaşma açılamıyor. İletişim bilgilerinden ulaşabilirsiniz.',
};

/**
 * The unread badge, or null when it could not be read.
 *
 * Null is not zero and is never rendered as one: a badge that says "0" because
 * the API was unreachable tells somebody there is nothing waiting for them when
 * there may well be. The sidebars render a dash instead.
 */
export async function loadUnreadMessageCount(): Promise<MessageUnreadCount | null> {
  try {
    return await apiFetch<MessageUnreadCount>('/messages/unread-count');
  } catch {
    return null;
  }
}

export type ResolveThreadResult =
  | { state: 'ready'; thread: MessageThreadSummary }
  /** The viewer is not a party to this match. Nothing is rendered, by design. */
  | { state: 'hidden' }
  | { state: 'unavailable'; reason: ThreadUnavailableReason }
  | { state: 'error' };

/**
 * Opens the conversation for a match, and says which kind of "no" it got.
 *
 * 404 and 403 stay silent for the same reason the matched-contact loader's do:
 * the caller is not one of the two parties, and a screen that explained itself
 * there would be telling a stranger that a match exists.
 */
export async function resolveMessageThread(requestId: string): Promise<ResolveThreadResult> {
  try {
    const thread = await apiFetch<MessageThreadSummary>('/messages/threads/resolve', {
      method: 'POST',
      body: JSON.stringify({ requestId }),
    });
    return { state: 'ready', thread };
  } catch (error) {
    if (!(error instanceof ApiError)) {
      return { state: 'error' };
    }

    if (error.status === 404 || error.status === 403 || error.status === 401) {
      return { state: 'hidden' };
    }

    if (error.status === 409) {
      const reason = readThreadUnavailableReason(error.body);
      return reason ? { state: 'unavailable', reason } : { state: 'error' };
    }

    return { state: 'error' };
  }
}

function readThreadUnavailableReason(body: string): ThreadUnavailableReason | null {
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    const reason = parsed?.reason;
    return typeof reason === 'string' && reason in THREAD_UNAVAILABLE_MESSAGES
      ? (reason as ThreadUnavailableReason)
      : null;
  } catch {
    return null;
  }
}

/* ---- support tickets ----------------------------------------------------- */

/** Which side of the marketplace opened a ticket. Frozen when it was opened. */
export type SupportTicketRequesterRole = 'CUSTOMER' | 'PROVIDER';

/**
 * What the support screens read — the same shapes for hizmet alan and hizmet
 * veren, because they are the same screens.
 *
 * The shapes mirror the API's projections exactly, and what is missing from
 * them is the point: no owner block (the reader is the owner), nothing about
 * which operator answered, and no account, payment or security fact. A ticket
 * is a subject, a status, some timestamps and what was said.
 */
export type SupportTicketSummary = {
  id: string;
  subject: string;
  status: SupportTicketStatus;
  /**
   * The reader's own desk, on the reader's own ticket — so never news to them.
   * It is here because the API returns it, not because these screens branch on
   * it: they do not, which is what keeps the two panels showing one interface.
   */
  requesterRole: SupportTicketRequesterRole;
  /** CMP-006 PR-B: what the requester chose the ticket to be about. */
  topic: SupportTicketTopic;
  /** The last message or status change, whichever came later. */
  lastActivityAt: string;
  resolvedAt: string | null;
  closedAt: string | null;
  createdAt: string;
};

export type SupportTicketTopic = 'GENERAL' | 'PACKAGE_AND_CREDIT_REFUND';

export type PackageRefundRequestStatus =
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'REJECTED'
  | 'APPROVED_PENDING_SETTLEMENT'
  | 'SETTLED'
  | 'SETTLEMENT_FAILED'
  | 'WITHDRAWN';

/** The purchase a refund request is about, as the provider sees it. */
export type PackageRefundPurchaseSummary = {
  id: string;
  purchaseNumber: string | null;
  packageName: string;
  creditAmount: number;
  priceAmount: number;
  currency: string;
  paidAt: string | null;
};

/**
 * CMP-006 PR-B. The provider's own refund request on one of their tickets —
 * the status and the purchase, never an operator's name, reason or decision
 * detail. `canWithdraw` is the API's answer, not a guess from the status.
 */
export type ProviderPackageRefundRequest = {
  id: string;
  status: PackageRefundRequestStatus;
  statusLabel: string;
  canWithdraw: boolean;
  createdAt: string;
  purchase: PackageRefundPurchaseSummary;
};

/**
 * One purchase the support form may offer. Since CMP-006 PR-B.1 the API lists
 * only purchases a normal refund request can be opened for right now, so
 * every item is selectable; `ticketSubject` is the subject the server will
 * write, shown on the form as it is and never sent back.
 */
export type PackageRefundOption = {
  id: string;
  purchaseNumber: string | null;
  packageName: string;
  creditAmount: number;
  priceAmount: number;
  currency: string;
  paidAt: string | null;
  windowEndsAt: string | null;
  ticketSubject: string;
};

export type PackageRefundOptions = {
  /** False with the flow closed, or with nothing requestable. The refund type is then not offered at all. */
  available: boolean;
  /** True under `PURCHASE_TERMS_GATE=test`: the form says it is a test environment. */
  testMode: boolean;
  purchases: PackageRefundOption[];
};

/**
 * What the refund topic may offer this provider, or a closed answer on any
 * failure: the form falls back to the general topic rather than to an error.
 */
export async function loadPackageRefundOptions(): Promise<PackageRefundOptions> {
  try {
    return await apiFetch<PackageRefundOptions>('/support/package-refund/options');
  } catch {
    return { available: false, testMode: false, purchases: [] };
  }
}

/**
 * CMP-006 PR-B.1. Whether the purchase page may offer "İade talebi oluştur"
 * for this purchase — the API's answer alone, and `false` on any failure.
 */
export async function loadPackageRefundAvailability(purchaseId: string): Promise<boolean> {
  try {
    const answer = await apiFetch<{ available?: unknown }>(
      `/support/package-refund/purchases/${encodeURIComponent(purchaseId)}/availability`,
    );
    return answer.available === true;
  } catch {
    return false;
  }
}

export type SupportTicketTimelineEntry =
  | {
      kind: 'PACKAGE_REFUND_EVENT';
      id: string;
      action: string;
      toStatus: PackageRefundRequestStatus;
      statusLabel: string;
      /** A fixed explanation, present only on a failure the payment provider's notice caused. */
      detail?: string;
      createdAt: string;
    }
  | {
      kind: 'MESSAGE';
      id: string;
      /**
       * Which side of the desk wrote it. PROVIDER joined CUSTOMER and ADMIN
       * when the desk opened to hizmet verenler; the screens still label a
       * message by `mine` rather than by this, so a ticket reads as "Siz" and
       * "Destek ekibi" in both panels.
       */
      authorRole: 'CUSTOMER' | 'ADMIN' | 'PROVIDER';
      /** True when the reader wrote it. */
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

export type SupportTicketDetail = SupportTicketSummary & {
  /**
   * Whether this ticket still takes a message from the customer. Decided by the
   * API, never inferred here: the screen and the server must agree about it, and
   * only one of them can enforce it.
   */
  canReply: boolean;
  /** CMP-006 PR-B: the refund request this ticket carries, if any. */
  packageRefundRequest?: ProviderPackageRefundRequest | null;
  timeline: SupportTicketTimelineEntry[];
};

/**
 * The caller's own tickets — their own desk only — or null when the list could
 * not be read.
 *
 * Null is never rendered as an empty list. "You have no tickets" and "we could
 * not fetch your tickets" are different sentences, and showing the first when
 * the second is true is how somebody concludes their ticket was lost.
 */
export async function loadSupportTickets(): Promise<SupportTicketSummary[] | null> {
  try {
    return await apiFetch<SupportTicketSummary[]>('/support/tickets');
  } catch {
    return null;
  }
}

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
  scope: ServiceAreaScope;
  city: string;
  district: string | null;
  neighborhood: string | null;
  /** Server-derived comparison key. Read-only here; never posted back. */
  areaKey: string;
  /** "İstanbul geneli", "Moda, Kadıköy, İstanbul" — composed by the API. */
  label: string;
};

export type ShowcaseCardReviewRecord = {
  id: string;
  decision: ShowcaseVersionReview;
  /** Present on a rejection and null on an approval. Written for the provider. */
  note: string | null;
  createdAt: string;
  // No reviewer: which operator decided is the platform's audit, not the
  // provider's (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-002); the verdict speaks
  // for "TakTick inceleme ekibi".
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
   * Minor units. The provider's own price to their own customer — TakTick does
   * not collect it and is not a party to it. Null on a PROMOTION card, where the
   * product says no fixed-price claim is made at all.
   */
  listedServicePriceAmount: number | null;
  listedServiceCurrency: string;
  imageUrl: string | null;
  responseSlaUrgentHours: number;
  responseSlaNormalHours: number;
  /** Null on a draft: nobody has accepted anything for a version never submitted. */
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

/**
 * A card carries two versions at once, and the pair is the whole model: the one
 * being served and the one being written. A screen that showed only "the current
 * version" could not say what a customer sees while an edit is in review.
 */
export type ShowcaseCard = {
  id: string;
  kind: ShowcaseCardKind;
  status: ShowcaseCardStatus;
  category: { id: string; name: string; slug: string; kind: CategoryKind; status: string; illustrationKey?: string | null };
  liveVersion: ShowcaseCardVersion | null;
  draftVersion: ShowcaseCardVersion | null;
  /**
   * The most recent refused version while nothing has superseded it — no
   * draft, and no live version newer than it. A rejection clears the draft
   * pointer, and this is what the owner still has to read: the refused first
   * version, or a refused revision of a live card (API-HARDENING-001).
   */
  rejectedVersion: ShowcaseCardVersion | null;
  suspendedAt: string | null;
  suspendReason: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ShowcasePriceTerms = { version: string; text: string };

/**
 * The sale terms as they stand for this business: the version in force, its
 * text, and whether an acceptance of that version is already on file. The
 * package screen shows the checkbox only when `accepted` is false.
 */
export type ShowcasePackageTerms = { version: string; text: string; accepted: boolean; acceptedAt: string | null };

/**
 * One category a card may point at, with the ancestry needed to render it.
 *
 * `depth` and `path` come from the API so the form can show a tree without
 * knowing the category tree — which it must not, because guessing at it would
 * be guessing at what a business is allowed to advertise.
 */
export type ShowcaseEligibleCategory = {
  id: string;
  name: string;
  slug: string;
  kind: CategoryKind;
  depth: number;
  path: string[];
};

/**
 * Two lists rather than one flagged list: the card kinds accept genuinely
 * different shapes, and a form filtering by a flag would be a second place that
 * rule lives.
 */
export type ShowcaseEligibleCategories = {
  service: ShowcaseEligibleCategory[];
  promotion: ShowcaseEligibleCategory[];
};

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

// ── Vitrin phase two: packages, placements, the feed and direct leads ────────

/**
 * A service request's own lifecycle, as these screens read it.
 *
 * Named here rather than imported because the vitrin screens are the first to
 * need the whole set — a direct lead sits at SUBMITTED until its addressee
 * answers it, which is a state no other provider-facing screen renders.
 */
export type ServiceRequestLifecycleStatus =
  | 'SUBMITTED'
  | 'APPROVED'
  | 'REJECTED'
  | 'MATCHED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'MATCH_REVIEW';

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

export type ShowcaseLeadUrgency = 'URGENT' | 'NORMAL';

export type ShowcaseLeadStatus =
  | 'OPEN'
  | 'ANSWERED'
  | 'BREACHED'
  | 'RELEASED'
  | 'CLOSED_UNANSWERED';

export type ShowcaseLeadFallbackDecision = 'RELEASE' | 'KEEP_CLOSED';

export type ShowcaseLeadCloseReason =
  | 'CUSTOMER_KEPT_CLOSED'
  | 'CUSTOMER_CANCELLED'
  | 'MODERATION_REJECTED'
  | 'REQUEST_EXPIRED';

/**
 * What an operator sells.
 *
 * `priceAmount` is what TakTick charges for the placement, in minor units. It is
 * never rendered beside `ShowcaseCardVersion.listedServicePriceAmount`, which is
 * the provider's own price to their own customer — the two are different money
 * and the screens keep them apart.
 */
export type ShowcasePackage = {
  id: string;
  name: string;
  slug: string;
  priceAmount: number;
  currency: string;
  durationDays: number;
  /** How many days a bought right stays usable before it lapses unused. */
  activationWindowDays: number;
  /**
   * SHOWCASE-ALLOWANCE-001 — free vitrin offers a run bought with this package
   * carries. Posted back as `expectedFreeOfferCount` at checkout.
   */
  freeOfferCount: number;
  allowedCardKind: ShowcaseCardKind | null;
  maxAreas: number | null;
  requiresAdminApproval: boolean;
  description: string | null;
  sortOrder: number;
};

export type ShowcasePlacementArea = {
  id: string;
  scope: ServiceAreaScope;
  active: boolean;
  label: string;
};

export type ShowcasePlacementSuspension = {
  id: string;
  reason: ShowcasePlacementSuspendReason;
  /** Whether this interval pushed the run's end date forward. Snapshotted. */
  extendsClock: boolean;
  startedAt: string;
  endedAt: string | null;
  endAtBefore: string;
  endAtAfter: string | null;
  note: string | null;
  actor: { id: string; name: string | null } | null;
};

/**
 * One paid run.
 *
 * `extendedDays` is whole days, computed by the API. Two screens computing it
 * from milliseconds would be two places it could be rounded differently.
 */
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
  /** SHOWCASE-ALLOWANCE-001 — free offers this run was sold with. */
  freeOfferCount: number;
  /** The run's allowance as it stands; null for a run that ended before allowances existed. */
  freeOffers: { total: number; used: number; remaining: number; status: 'ACTIVE' | 'VOID' } | null;
  startAt: string;
  endAt: string;
  suspendedAt: string | null;
  suspendReason: ShowcasePlacementSuspendReason | null;
  extendedDays: number;
  cancelledAt: string | null;
  createdAt: string;
  leadCount: number;
  areas: ShowcasePlacementArea[];
  suspensions?: ShowcasePlacementSuspension[];
};

/**
 * A card as a visitor sees it.
 *
 * `listedServicePriceAmount` is **absent** rather than null on a promotion
 * card: the API does not add the key at all, so a client cannot render a price
 * it was never given or mistake a null for "free".
 *
 * Deliberately absent throughout: the placement id, what the provider paid,
 * when the run ends, and the provider's telephone number or e-mail address.
 */
export type ShowcaseFeedCard = {
  cardId: string;
  kind: ShowcaseCardKind;
  title: string;
  summary: string;
  scopeIncluded: string[];
  scopeExcluded: string[];
  imageUrl: string | null;
  responseSlaUrgentHours: number;
  responseSlaNormalHours: number;
  category: { id: string; name: string; slug: string; illustrationKey?: string | null };
  /** The area that matched the visitor's query, or the closest one. */
  areaLabel: string;
  areaScope: ServiceAreaScope;
  /**
   * Every area this run is on the air in, already worded by the API.
   *
   * The single most load-bearing thing on a card now that the home page shows
   * cards to visitors who have named no location: it is what tells somebody, at
   * a glance, whether the card is for them. Worded server-side because "İstanbul
   * geneli" versus "Kadıköy, İstanbul" is a statement about what the business
   * promised, not a formatting choice.
   */
  areas: ShowcaseFeedCardArea[];
  provider: {
    id: string;
    businessName: string;
    city: string;
    district: string;
    /** The same public rating the offer card carries; see `RequestOfferPreview`. */
    reviewSummary?: PublicReviewSummary;
  };
  listedServicePriceAmount?: number | null;
  listedServiceCurrency?: string;
  /** On `GET /showcase/cards/:id` only: whether the card's page may be indexed (SEO-003). Read as `=== true`. */
  seoIndexable?: boolean;
};

export type ShowcaseFeedCardArea = {
  scope: ServiceAreaScope;
  city: string;
  district: string | null;
  neighborhood: string | null;
  label: string;
};

export type ShowcaseFeed = {
  /**
   * Null when the visitor named no place — which is the home page's ordinary
   * case. A client cannot render a heading about a location nobody chose.
   */
  location: {
    city: string;
    district: string | null;
    neighborhood: string | null;
    label: string;
  } | null;
  cards: ShowcaseFeedCard[];
  nextCursor: string | null;
  /**
   * Whether the shelf page may be indexed (SEO-003): enough indexable live
   * cards on the whole shelf, whatever this page or filter shows. Read as
   * `=== true`.
   */
  seoIndexable?: boolean;
};

/**
 * Where one card stands, as the API resolved it: one state, one next action.
 *
 * The panel does not derive this any more. See `ShowcasePublicationService` on
 * the API side for what went wrong when four screens each worked it out from
 * the card status, the version pair, the placement list and an eligibility dry
 * run — the four could disagree, and on the commonest screen in the feature
 * they did.
 */
export type ShowcasePublicationState =
  | 'DRAFT'
  | 'IN_REVIEW'
  | 'REJECTED'
  | 'NEEDS_PACKAGE'
  | 'EXPIRED'
  | 'ACTIVATING'
  | 'LIVE'
  | 'PAUSED'
  | 'ARCHIVED'
  | 'SUSPENDED';

/** A bought right that is not yet bound to a card. */
export type ShowcaseEntitlementSummary = {
  id: string;
  packageName: string;
  durationDays: number;
  /** Free vitrin offers the run this right becomes will carry. */
  freeOfferCount: number;
  allowedCardKind: ShowcaseCardKind | null;
  expiresAt: string;
};

export type ShowcaseCardPublication = {
  cardId: string;
  state: ShowcasePublicationState;
  endAt: string | null;
  packageName: string | null;
  areaLabels: string[];
  leadCount: number;
  /**
   * The live run's free offer allowance (SHOWCASE-ALLOWANCE-001); null when
   * nothing is on the air. SHOWCASE-ALLOWANCE-004: `status: 'VOID'` (with
   * `remaining: 0`) when the platform cancelled what was left.
   */
  freeOffers: { total: number; used: number; remaining: number; status: 'ACTIVE' | 'VOID' } | null;
  /** SHOWCASE-ALLOWANCE-003 — the live run's sold free offer count; 0 = none, null when nothing is on the air. */
  liveFreeOfferCount: number | null;
  hasPendingRevision: boolean;
  /** Whether the card has ever been on the air — an expired first run reads differently from a lapsed right. */
  hasRunBefore: boolean;
  /** The card has no usable right and needs a package before it can go further. */
  needsPackage: boolean;
  /** The right bound to this card, when one is. */
  entitlement: {
    packageName: string;
    durationDays: number;
    freeOfferCount: number;
    expiresAt: string;
    pausedForReview: boolean;
  } | null;
};

export type ShowcasePublicationList = {
  cards: ShowcaseCardPublication[];
  availableEntitlements: ShowcaseEntitlementSummary[];
  hasPublicationHistory: boolean;
};

/**
 * One direct lead, as the card's owner sees it.
 *
 * There is no customer telephone number and no e-mail address here, and there
 * will not be: contact opens through the accepted-offer path, and a direct lead
 * is not an exception to that rule.
 */
/**
 * CAMPAIGN-ENTITLEMENT-001 — what the provider's next offer on a request would
 * cost, read without spending (`GET /providers/:id/requests/:requestId/offer-cost`).
 *
 * `creditCost` is the figure the form posts back as `expectedCreditCost`; the
 * API refuses a mismatch with 409 CREDIT_COST_CHANGED rather than charging an
 * answer the provider was shown at another price.
 */
export type OfferCostPreview = {
  kind:
    | 'SHOWCASE_ALLOWANCE'
    | 'UNLIMITED'
    | 'MONTHLY_QUOTA'
    | 'CREDITS'
    | 'INSUFFICIENT_CREDITS'
    | 'DAILY_LIMIT';
  creditCost: number;
  categoryCreditCost: number;
  allowance: { quotaTotal: number; quotaUsed: number; remaining: number } | null;
  /**
   * SHOWCASE-ALLOWANCE-004 — the lead's run had free offers and the platform
   * cancelled what was left; `allowance` is then null and the offer costs
   * the category price.
   */
  allowanceVoided: boolean;
};

export type ShowcaseProviderLead = {
  id: string;
  status: ShowcaseLeadStatus;
  urgencyBucket: ShowcaseLeadUrgency;
  slaHours: number;
  slaDueAt: string;
  breachedAt: string | null;
  respondedAt: string | null;
  respondedOfferId: string | null;
  closedAt: string | null;
  closeReason: ShowcaseLeadCloseReason | null;
  createdAt: string;
  card: { id: string; versionId: string; title: string };
  /** SHOWCASE-ALLOWANCE-003 — free offers the lead's run was sold with; 0 = none. */
  freeOfferCount: number;
  kind: ShowcaseCardKind;
  listedServicePriceAmount?: number | null;
  request: {
    id: string;
    requestNumber: string | null;
    /** MATCH_ENDED once this business's match on the request failed (REL-002 Faz 3). */
    status: ServiceRequestLifecycleStatus | 'MATCH_ENDED';
    /** The lead is history: the request is no longer this business's to act on. */
    matchEnded?: boolean;
    categoryId: string;
    category: { id: string; name: string; slug: string; offerCreditCost: number | null };
    city: string;
    district: string;
    neighborhood: string | null;
    description: string | null;
    urgency: string | null;
    preferredDate: string | null;
    preferredDateEnd: string | null;
    budgetMin: number | null;
    budgetMax: number | null;
    qualityScore: number;
    customerName: string;
    submittedAt: string;
    answers: Array<{
      id: string;
      questionKey: string;
      questionLabel: string;
      questionType: string;
      value: unknown;
      displayValue?: string;
    }>;
  };
};

/** The customer's own view of their lead, including the decision they may owe. */
export type ShowcaseCustomerLead = {
  id: string;
  status: ShowcaseLeadStatus;
  urgencyBucket: ShowcaseLeadUrgency;
  slaHours: number;
  slaDueAt: string;
  breachedAt: string | null;
  fallbackAskedAt: string | null;
  fallbackDecision: ShowcaseLeadFallbackDecision | null;
  fallbackDecidedAt: string | null;
  releasedAt: string | null;
  closedAt: string | null;
  closeReason: ShowcaseLeadCloseReason | null;
  createdAt: string;
  cardTitle: string;
  kind: ShowcaseCardKind;
  listedServicePriceAmount?: number | null;
  request: { id: string; requestNumber: string | null; status: ServiceRequestLifecycleStatus };
  provider: { id: string; businessName: string };
};

export const SHOWCASE_PLACEMENT_STATUS_LABELS: Record<ShowcasePlacementStatus, string> = {
  PENDING_ACTIVATION: 'Başlatılıyor',
  ACTIVE: 'Yayında',
  SUSPENDED: 'Yayında değil',
  EXPIRED: 'Süresi doldu',
  CANCELLED: 'İptal edildi',
};

/**
 * Why a run is off the air, written for the person who has to read it.
 *
 * Each sentence also says whether the paid clock is running, because that is the
 * first thing a provider wants to know and the difference is not something they
 * should have to infer from the reason's name.
 */
export const SHOWCASE_SUSPEND_REASON_LABELS: Record<ShowcasePlacementSuspendReason, string> = {
  ADMIN_ACTION: 'Yönetim kararıyla durduruldu — süre işlemiyor',
  CATEGORY_CLOSED: 'Kategori kapatıldı — süre işlemiyor',
  SYSTEM_PUBLISH_BLOCK: 'Sistemsel yayın engeli — süre işlemiyor',
  CARD_ARCHIVED: 'Kartı arşivlediniz — süre işlemeye devam ediyor',
  AREA_NO_LONGER_COVERED: 'Kartın bölgesi hizmet bölgelerinizden çıktı — süre işlemeye devam ediyor',
  PROVIDER_NOT_APPROVED: 'İşletme başvurunuz onaylı değil — süre işlemeye devam ediyor',
};

export const SHOWCASE_LEAD_STATUS_LABELS: Record<ShowcaseLeadStatus, string> = {
  OPEN: 'Yanıt bekliyor',
  ANSWERED: 'Teklif verildi',
  BREACHED: 'Süre doldu',
  RELEASED: 'Genel pazara açıldı',
  CLOSED_UNANSWERED: 'Kapandı',
};

export const SHOWCASE_LEAD_URGENCY_LABELS: Record<ShowcaseLeadUrgency, string> = {
  URGENT: 'Acil',
  NORMAL: 'Normal',
};

export const SHOWCASE_LEAD_CLOSE_REASON_LABELS: Record<ShowcaseLeadCloseReason, string> = {
  CUSTOMER_KEPT_CLOSED: 'Müşteri talebini kapalı tutmayı seçti',
  CUSTOMER_CANCELLED: 'Müşteri talebini iptal etti',
  MODERATION_REJECTED: 'Talep incelemede reddedildi',
  REQUEST_EXPIRED: 'Müşteri karar vermeden süre doldu',
};
