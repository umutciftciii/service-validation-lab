import { findMatchingProviders, recipientFor } from './request-audience';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CreditTransactionType,
  MatchRoundOpenedBy,
  MatchRoundStatus,
  NotificationStatus,
  OfferAllowanceStatus,
  OfferPackageType,
  OfferStatus,
  PackagePurchaseKind,
  PackagePurchaseStatus,
  Prisma,
  ProviderIncidentDecision,
  ProviderReviewReportReason,
  ProviderStatus,
  RequestDeliveryMode,
  ServiceCategoryStatus,
  ServiceRequestReportReason,
  ServiceRequestStatus,
  ShowcaseLeadStatus,
  ShowcaseLeadUrgency,
  ShowcasePlacementStatus,
  ShowcaseVersionReview,
  SupportTicketAuthorRole,
  SupportTicketRequesterRole,
} from '@prisma/client';
import { describeArea } from '../../common/provider-service-area-scope';
import {
  adminProviderReliabilityUrl,
  adminProviderReviewUrl,
  adminRequestUrl,
  adminServiceIncidentUrl,
  adminSupportTicketUrl,
  customerAccountUrl,
  customerNewRequestUrl,
  customerRequestUrl,
  customerReviewUrl,
  customerShowcaseDecisionUrl,
  customerSupportTicketUrl,
  customerSupportUrl,
  providerAccountUrl,
  providerCreditsUrl,
  providerIncidentUrl,
  providerOfferUrl,
  providerProfileUrl,
  providerRequestUrl,
  providerRequestsUrl,
  providerSupportUrl,
  providerReviewsUrl,
  providerShowcaseCardUrl,
  providerShowcaseLeadUrl,
  providerShowcaseNewCardUrl,
  providerShowcasePackagesUrl,
  providerShowcaseUrl,
} from '../../common/web-routes';
import { PrismaService } from '../../prisma/prisma.service';
import { isOfferLedgerReference } from '../credits/offer-ledger-reference';
import { readOfferRefundSettlements, type OfferRefundSettlement } from '../credits/offer-refund-settlement';
import { readContactSharingConfig } from '../contact-sharing/contact-sharing.config';
import {
  maskContactDetailsInNote,
  SERVICE_ISSUE_REASON_LABELS,
} from '../service-issues/service-issue-eligibility';
import { effectiveConfirmedCount } from '../service-incidents/incident-reliability';
import { PROVIDER_OUTCOME_COPY } from '../service-incidents/service-incident-policy';
import {
  currentMatchedOfferId,
  findCurrentRoundReveal,
  MATCH_CHAIN_REQUEST_SELECT,
} from '../match-rounds/match-round-chain';
import { roundNumberFromDedupeSegment } from '../match-rounds/match-round-dedupe';
import {
  DEFAULT_UNVIEWED_OFFER_REFUND_WINDOW_HOURS,
  refundReasonLabel,
} from '../offers/refund-policy';
import {
  REVIEW_REASON_ADMIN_LABELS,
  REVIEW_REASON_CUSTOMER_LABELS,
  REVIEW_SCOPE_LABELS,
  ReviewRemovalScope,
} from '../provider-reviews/provider-review-copy';
import { isReviewWindowOpen, reviewWindowEndsAt } from '../provider-reviews/provider-review-window';
import { REQUEST_EXPIRY_DAYS } from '../request-lifecycle/request-lifecycle.constants';
import {
  REMOVAL_REASON_CUSTOMER_LABELS,
  REPORT_REASON_ADMIN_LABELS,
  RemovalReasonKey,
  removalReasonFromRejectionReason,
} from '../request-reports/request-report-copy';
import {
  readSupportInboxEmail,
  supportReplyToEmail,
} from '../support-tickets/support-inbox.config';
import {
  DedupedDispatchContext,
  DispatchContext,
  NotificationDispatcher,
} from './notification-dispatcher.service';
import { NotificationMessage } from './notification.port';
import { formatDate } from './templates/format';
import {
  TransactionalEmailTemplate,
  transactionalSubject,
} from './templates/transactional-templates';

/**
 * Sends the transactional messages that follow a domain event.
 *
 * One service rather than a send scattered through the domain modules, because
 * every one of them shares the same three properties and each is easy to get
 * wrong one call site at a time:
 *
 * 1. **Never inside the business transaction.** Every method here is called
 *    after the transaction that caused the event has committed, and every one
 *    of them swallows its own failures. A broken mail transport must not roll
 *    back an accepted offer or a submitted request. This mirrors what the guest
 *    activation link and the provider claim invitation already do.
 *
 * 2. **Once per real state transition.** Each send carries a `dedupeKey` built
 *    from the ids (and, where a transition can legitimately recur, the
 *    timestamp) of the thing that happened. The unique index on
 *    (template, dedupeKey) is what makes that a guarantee: a retried request, a
 *    second API instance, or an admin who clicks twice all collide and send
 *    nothing. A failed send is not retried — see NotificationDispatcher.
 *
 * 3. **A snapshot, not a live read.** The values are read once, here, and
 *    handed to the renderer as strings. A profile edited after the fact cannot
 *    change what an already-sent message said, and nothing in the template
 *    re-queries the database.
 *
 * What is *not* here is as deliberate. No method loads a field the recipient is
 * not already entitled to see on their own screens, and the two that carry
 * contact details read the same ContactRevealEvent the contact-sharing
 * endpoints read — so a message can never become a quieter second route to a
 * phone number.
 */
@Injectable()
export class TransactionalMailService {
  private readonly logger = new Logger(TransactionalMailService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
  ) {}

  // ─────────────────────────── 01 · password reset ───────────────────────────

  /**
   * The caller owns the token, so it hands over the URL rather than letting this
   * service reach for one: the raw token exists in memory for exactly as long as
   * the issuing transaction needs it, and it is stored nowhere.
   *
   * No `dedupeKey`. Asking for a second reset link is a legitimate thing to do
   * and must produce a second link; the rate limit, not the audit table, is what
   * bounds it.
   */
  sendPasswordReset(input: {
    userId: string;
    email: string;
    fullName: string | null;
    resetUrl: string;
    requestedAt: Date;
    expiryMinutes: number;
  }) {
    return this.send(
      'password-reset',
      input.email,
      {
        fullName: input.fullName,
        requestedAt: input.requestedAt.toISOString(),
        expiryMinutes: String(input.expiryMinutes),
      },
      { userId: input.userId },
      { actionUrl: input.resetUrl },
    );
  }

  // ───────────────────── 01b · staff authenticator set-up code ───────────────

  /** The caller owns the code, as it owns a reset link; no dedupe key for the same reason. */
  sendStaffAuthenticatorSetup(input: {
    userId: string;
    email: string;
    fullName: string | null;
    setupCode: string;
    requestedAt: Date;
    expiryMinutes: number;
  }) {
    return this.send(
      'staff-authenticator-setup',
      input.email,
      {
        fullName: input.fullName,
        setupCode: input.setupCode,
        requestedAt: input.requestedAt.toISOString(),
        expiryMinutes: String(input.expiryMinutes),
      },
      { userId: input.userId },
    );
  }

  // ───────────────────────── 02 · e-mail verification ────────────────────────

  /** Same reasoning as the reset link, including the absence of a dedupe key. */
  sendEmailVerification(input: {
    userId: string;
    email: string;
    fullName: string | null;
    verifyUrl: string;
    expiryDays: number;
    /** Which copy goes out: the customer welcome, or the provider's panel note. */
    accountKind: 'CUSTOMER' | 'PROVIDER';
  }) {
    return this.send(
      input.accountKind === 'PROVIDER' ? 'provider-email-verification' : 'email-verification',
      input.email,
      {
        fullName: input.fullName,
        expiryDays: String(input.expiryDays),
      },
      { userId: input.userId },
      { actionUrl: input.verifyUrl },
    );
  }

  // ──────────────────── 03 · provider.application_submitted ──────────────────

  async sendProviderApplicationReceived(providerId: string) {
    const provider = await loadProvider(this.prisma, providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'provider-application-received',
      provider.recipient,
      providerApplicationReceivedData(provider),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `application-received:${provider.id}`,
      },
    );
  }

  // ──────────────────── 04 · provider.application_approved ───────────────────

  /**
   * `approvedAt` is part of the key on purpose. A provider suspended and later
   * re-approved has genuinely been approved twice and should hear about it
   * twice; the same approval replayed carries the same timestamp and does not.
   */
  async sendProviderApplicationApproved(providerId: string, approvedAt: Date) {
    const provider = await loadProvider(this.prisma, providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'provider-application-approved',
      provider.recipient,
      providerApplicationApprovedData(provider),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `application-approved:${provider.id}:${approvedAt.toISOString()}`,
      },
    );
  }

  // ─────────────── PROVIDER-STATUS-001 · provider.status_notices ─────────────

  /**
   * The rejection notice. `rejectedAt` is in the key for the reason
   * `approvedAt` is in the approval's: a provider rejected, re-opened and
   * rejected again has been told twice, and the same rejection replayed once.
   * The operator's reason is not in the message.
   */
  async sendProviderApplicationRejected(providerId: string, rejectedAt: Date) {
    await this.sendProviderStatusNotice(
      'provider-application-rejected',
      providerId,
      `application-rejected:${providerId}:${rejectedAt.toISOString()}`,
    );
  }

  /** The suspension notice, keyed on `suspendedAt`. The reason stays with the operator. */
  async sendProviderAccountSuspended(providerId: string, suspendedAt: Date) {
    await this.sendProviderStatusNotice(
      'provider-account-suspended',
      providerId,
      `account-suspended:${providerId}:${suspendedAt.toISOString()}`,
    );
  }

  /**
   * The re-activation notice: a suspended provider approved again is told
   * their account works again — not that their application was approved,
   * which is the first approval's message. Keyed on the new `approvedAt`.
   */
  async sendProviderAccountReactivated(providerId: string, approvedAt: Date) {
    await this.sendProviderStatusNotice(
      'provider-account-reactivated',
      providerId,
      `account-reactivated:${providerId}:${approvedAt.toISOString()}`,
    );
  }

  private async sendProviderStatusNotice(
    template: 'provider-application-rejected' | 'provider-account-suspended' | 'provider-account-reactivated',
    providerId: string,
    dedupeKey: string,
  ) {
    const provider = await loadProvider(this.prisma, providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(template, provider.recipient, providerStatusNoticeData(provider), {
      providerId: provider.id,
      userId: provider.userId,
      dedupeKey,
    });
  }

  // ────────────────────────────── 05 · request.created ───────────────────────

  /**
   * `nextStep` is what the request is waiting for once the receipt is read:
   * an operator's review (the default, and what every receipt said before
   * auto-publish existed) or the customer's own telephone verification, after
   * which the request goes live with nobody in between.
   */
  async sendRequestReceived(
    requestId: string,
    options: { nextStep: RequestReceivedNextStep } = { nextStep: 'review' },
  ) {
    const request = await loadRequest(this.prisma, requestId);
    if (!request?.customerEmail) {
      return;
    }

    await this.send(
      'request-received',
      request.customerEmail,
      { ...requestReceivedData(request), nextStep: options.nextStep },
      {
        requestId: request.id,
        userId: request.customerId,
        dedupeKey: `request-received:${request.id}`,
      },
    );
  }

  // ───────────── 06 + 09 · request.approved → customer, then providers ───────
  //
  // The approval fan-out is no longer sent from here. It is booked as intents
  // by `RequestPublishOutbox.enqueue` inside the transaction that publishes
  // the request, and each intent is rebuilt by `composeRetryMessage` below
  // (`request-published`, `request-available`) when the outbox delivers it.

  // ─────────────────────────────── 07 · offer.created ────────────────────────

  async sendOfferReceived(offerId: string) {
    const offer = await loadOffer(this.prisma, offerId);
    if (!offer?.request.customerEmail) {
      return;
    }

    // The customer's own count of offers they can still act on — the same
    // number their panel shows, which excludes withdrawn ones.
    const openOfferCount = await this.prisma.offer.count({
      where: { requestId: offer.requestId, status: { not: OfferStatus.WITHDRAWN } },
    });

    await this.send(
      'offer-received',
      offer.request.customerEmail,
      offerReceivedData(offer, openOfferCount),
      {
        requestId: offer.requestId,
        userId: offer.request.customerId,
        dedupeKey: `offer-received:${offer.id}`,
      },
    );
  }

  // ──────────────── 08 + 10 · offer.accepted → both sides of the match ───────

  /**
   * The two messages one acceptance produces.
   *
   * Contact details appear in either of them only when the accept transaction
   * really opened them: the flag on, the request's disclosure acceptance
   * current, and the ContactRevealEvent written and agreeing with
   * `matchedOfferId`. That is the same set of conditions the contact endpoints
   * check, read from the same row — with any of them missing the fields are
   * simply not passed and the rows disappear from the design.
   */
  async sendMatchNotifications(offerId: string) {
    const offer = await loadOffer(this.prisma, offerId);
    if (!offer || offer.status !== OfferStatus.ACCEPTED) {
      return;
    }

    const disclosed = await contactDisclosureFor(this.prisma, offer.requestId, offer.id, offer.providerId);

    if (offer.request.customerEmail) {
      await this.send(
        'match-customer',
        offer.request.customerEmail,
        matchCustomerData(offer, disclosed),
        {
          requestId: offer.requestId,
          userId: offer.request.customerId,
          providerId: offer.providerId,
          dedupeKey: `match-customer:${offer.id}`,
        },
      );
    }

    const providerRecipient = recipientFor(offer.provider);
    if (providerRecipient) {
      await this.send(
        'offer-accepted',
        providerRecipient,
        offerAcceptedData(offer, disclosed),
        {
          requestId: offer.requestId,
          providerId: offer.providerId,
          userId: offer.provider.userId,
          dedupeKey: `offer-accepted:${offer.id}`,
        },
      );
    }
  }

  // ───────────────── 11 · offer.rejected → the providers not chosen ──────────

  /**
   * Sent for an offer that was really rejected — by hand or by the accept
   * cascade — and for nothing else.
   *
   * The status is re-read here rather than trusted from the caller, because the
   * one mistake this message must not make is telling a provider who withdrew
   * their own offer that they "were not selected". A WITHDRAWN, CANCELLED or
   * EXPIRED offer produces nothing.
   */
  async sendOfferNotSelected(offerIds: readonly string[]) {
    for (const offerId of offerIds) {
      const offer = await loadOffer(this.prisma, offerId);
      if (!offer || offer.status !== OfferStatus.REJECTED) {
        continue;
      }

      const recipient = recipientFor(offer.provider);
      if (!recipient) {
        continue;
      }

      await this.send(
        'offer-not-selected',
        recipient,
        offerNotSelectedData(offer),
        {
          requestId: offer.requestId,
          providerId: offer.providerId,
          userId: offer.provider.userId,
          dedupeKey: `offer-not-selected:${offer.id}`,
        },
      );
    }
  }

  // ────────────────────────────── 12 · credit.refunded ───────────────────────

  /**
   * Every figure comes from the ledger row the refund wrote: the amount, the
   * balance it produced, and the balance before it. Nothing is recomputed from
   * a live balance, so a purchase that lands a second later cannot rewrite what
   * this message said the refund did.
   */
  async sendCreditRefunded(refundTransactionId: string) {
    const transaction = await this.prisma.providerCreditTransaction.findUnique({
      where: { id: refundTransactionId },
      select: {
        id: true,
        type: true,
        amount: true,
        balanceAfter: true,
        reason: true,
        referenceType: true,
        referenceId: true,
        providerId: true,
      },
    });

    if (!transaction || transaction.type !== CreditTransactionType.OFFER_REFUND) {
      return;
    }

    const provider = await loadProvider(this.prisma, transaction.providerId);
    if (!provider?.recipient) {
      return;
    }

    const offer =
      isOfferLedgerReference(transaction.referenceType) && transaction.referenceId
        ? await loadOffer(this.prisma, transaction.referenceId)
        : null;
    const settlement = await loadRefundSettlement(this.prisma, transaction.id);

    await this.send(
      'credit-refunded',
      provider.recipient,
      creditRefundedData(provider, offer, transaction, settlement),
      {
        providerId: provider.id,
        userId: provider.userId,
        requestId: offer?.requestId ?? null,
        dedupeKey: `credit-refunded:${transaction.id}`,
      },
    );
  }

  // ────────────────── 16 · credits.package_purchase_settled ──────────────────

  /**
   * The receipt for a credit package that has been paid for and loaded.
   *
   * Called after the settling transaction has committed, by both paths that can
   * legitimately produce one: the signature-verified Lemon Squeezy webhook and,
   * in a deployment wired to the mock provider, the in-app payment form. It is
   * never called from inside either transaction, so a settlement that rolls
   * back leaves no message and no audit row behind it.
   *
   * Everything it needs is re-read here from the committed rows, and every one
   * of the three preconditions is checked again rather than trusted from the
   * caller:
   *
   * - the purchase is PAID;
   * - it sold credits (`ONE_TIME_CREDITS`) — a period package moves no balance
   *   and has nothing to say that this message's heading would be true of;
   * - the credit movement exists, and is the PACKAGE_PURCHASE row this purchase
   *   points at. The credits in the message come from that ledger row, so the
   *   figure the provider reads is the figure their balance actually moved by.
   *
   * `dedupeKey` names the purchase. One purchase settles once, so the unique
   * index on (template, dedupeKey) is what makes a redelivered webhook — or a
   * webhook and a mock settlement racing in a misconfigured deployment —
   * produce exactly one receipt.
   */
  async sendPackagePurchaseConfirmation(purchaseId: string) {
    const purchase = await loadPackagePurchase(this.prisma, purchaseId);
    if (!purchase) {
      return;
    }

    const provider = await loadProvider(this.prisma, purchase.providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'package-purchase-confirmation',
      provider.recipient,
      packagePurchaseConfirmationData(provider, purchase),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `package-purchase:${purchase.id}`,
      },
    );
  }

  // ───────────────────────────── vitrin, phase two ────────────────────────────

  /**
   * The placement is live — to the provider who paid for it.
   *
   * Re-reads everything from the committed rows and checks the precondition
   * again rather than trusting the caller: a placement that is not ACTIVE has
   * nothing this message's heading would be true of.
   *
   * `dedupeKey` names the placement. One payment produces one run — the unique
   * index on `purchaseId` says so — and the index on (template, dedupeKey)
   * turns a redelivered webhook into exactly one notice.
   */
  async sendShowcasePlacementActivated(placementId: string) {
    const placement = await loadShowcasePlacement(this.prisma, placementId);
    if (!placement || placement.status !== ShowcasePlacementStatus.ACTIVE) {
      return;
    }

    const provider = await loadProvider(this.prisma, placement.providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'showcase-placement-activated',
      provider.recipient,
      showcasePlacementActivatedData(provider, placement),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `showcase-placement-activated:${placement.id}`,
      },
    );
  }

  // ───────────────────────────── vitrin, phase three ──────────────────────────

  /**
   * The package was paid for — to the provider who bought it.
   *
   * Re-reads the committed purchase and the right it granted, and refuses
   * anything that is not a PAID vitrin purchase with a right behind it: the
   * legacy card-bound purchase, which settled straight into a placement, has
   * its own notice and no right to describe.
   *
   * `dedupeKey` names the purchase. One purchase settles once, so a redelivered
   * webhook — or the webhook and the mock form racing — produce one message.
   */
  async sendShowcasePackagePaymentSucceeded(purchaseId: string) {
    const purchase = await loadSettledShowcasePurchase(this.prisma, purchaseId);
    if (!purchase) {
      return;
    }

    const provider = await loadProvider(this.prisma, purchase.providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'showcase-package-payment-succeeded',
      provider.recipient,
      showcasePaymentSucceededData(provider, purchase),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `showcase-package-payment-succeeded:${purchase.id}`,
      },
    );
  }

  /**
   * The payment did not complete — to the provider who started it.
   *
   * Only a *payment* failure qualifies: a card the mock form declined, or a
   * pending purchase an operator cancelled. A purchase that failed because the
   * checkout could never be opened — `PACKAGE_NOT_MAPPED`, a provider that was
   * down — is this deployment's configuration problem and is refused here:
   * the provider never reached a payment page, and a message telling them
   * their payment failed would be a lie about their card.
   */
  async sendShowcasePackagePaymentFailed(purchaseId: string) {
    const purchase = await loadFailedShowcasePurchase(this.prisma, purchaseId);
    if (!purchase) {
      return;
    }

    const provider = await loadProvider(this.prisma, purchase.providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'showcase-package-payment-failed',
      provider.recipient,
      showcasePaymentFailedData(provider, purchase),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `showcase-package-payment-failed:${purchase.id}`,
      },
    );
  }

  /**
   * A version was approved — one message, whichever of the two facts it
   * produced.
   *
   * The approval is read back from the committed rows, and what the message
   * says follows from what is on the air: a placement ACTIVE on this very
   * version means "approved and live" as a single notice; nothing on the air
   * means "approved", and the way back onto the air is a package. A placement
   * that went up at a *different* moment from the approval is not this
   * method's business — `sendShowcasePlacementActivated` covers it.
   *
   * `dedupeKey` names the version. A version is approved once, so the pair of
   * keys — one per template — makes each approval exactly one message even if
   * the operator's click is replayed.
   */
  async sendShowcaseCardApprovalOutcome(versionId: string) {
    const version = await loadApprovedShowcaseVersion(this.prisma, versionId);
    if (!version) {
      return;
    }

    const provider = await loadProvider(this.prisma, version.card.providerId);
    if (!provider?.recipient) {
      return;
    }

    const live = await loadActivePlacementForVersion(this.prisma, versionId);

    if (live) {
      await this.send(
        'showcase-card-approved-live',
        provider.recipient,
        showcaseCardApprovedLiveData(provider, version, live),
        {
          providerId: provider.id,
          userId: provider.userId,
          dedupeKey: `showcase-card-approved-live:${version.id}`,
        },
      );
      return;
    }

    await this.send(
      'showcase-card-approved',
      provider.recipient,
      showcaseCardApprovedData(provider, version),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `showcase-card-approved:${version.id}`,
      },
    );
  }

  /**
   * A revision of a card that already has approved text was refused
   * (API-HARDENING-001).
   *
   * Only for that case: a card refused before it was ever approved turns
   * REJECTED in the panel, which says so on its own. Read back from the
   * committed rows, so a rejection that rolled back sends nothing; keyed on the
   * version, which is decided once, so a replayed click or a retry is one
   * message. The operator's note is never loaded here.
   */
  async sendShowcaseRevisionRejected(versionId: string) {
    const version = await loadRejectedShowcaseRevision(this.prisma, versionId);
    if (!version) {
      return;
    }

    const provider = await loadProvider(this.prisma, version.card.providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'showcase-card-revision-rejected',
      provider.recipient,
      showcaseRevisionRejectedData(provider, version),
      {
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `showcase-card-revision-rejected:${version.id}`,
      },
    );
  }

  /**
   * A direct lead — to the one business it was addressed to, and to nobody
   * else.
   *
   * This is the message the approval fan-out is deliberately **not** for. A
   * placement's whole promise is that the lead it produces is not shared out,
   * so there is no audience to resolve here and no loop: one recipient, decided
   * by the card's ownership.
   *
   * No customer telephone number and no e-mail address travels. Contact opens
   * through `ContactRevealEvent`, and a direct lead is not an exception to it.
   */
  async sendShowcaseLeadReceived(leadId: string) {
    const lead = await loadShowcaseLead(this.prisma, leadId);
    if (!lead) {
      return;
    }

    const provider = await loadProvider(this.prisma, lead.providerId);
    if (!provider?.recipient) {
      return;
    }

    await this.send(
      'showcase-lead-received',
      provider.recipient,
      {
        fullName: provider.contactName ?? provider.businessName,
        requestNumber: lead.request.requestNumber,
        categoryName: lead.request.category.name,
        locationLabel: describeArea({
          city: lead.request.city,
          district: lead.request.district,
          neighborhood: lead.request.neighborhood,
        }),
        urgencyLabel: showcaseUrgencyLabel(lead.urgencyBucket),
        slaHours: String(lead.slaHoursSnapshot),
        slaDueAt: lead.slaDueAt.toISOString(),
        leadUrl: providerShowcaseLeadUrl(provider.id, lead.id),
        accountUrl: providerAccountUrl(),
      },
      {
        requestId: lead.requestId,
        providerId: provider.id,
        userId: provider.userId,
        dedupeKey: `showcase-lead-received:${lead.id}`,
      },
    );
  }

  /**
   * The deadline passed: the customer's question and the provider's record,
   * both from one call.
   *
   * One event, two messages, and they are sent together for the reason the
   * support-ticket pairs are — a caller that could send half of it eventually
   * would. Each carries its own template and dedupe key, so a replay that
   * managed the customer's copy and failed on the provider's re-sends only the
   * second.
   *
   * The customer's copy is the one that matters: it is the *only* thing that
   * can lead to this request reaching the market, because a breach on its own
   * opens nothing.
   */
  async sendShowcaseLeadBreached(leadId: string) {
    const lead = await loadShowcaseLead(this.prisma, leadId);
    if (!lead || lead.status !== ShowcaseLeadStatus.BREACHED) {
      return;
    }

    const provider = await loadProvider(this.prisma, lead.providerId);
    const slaLabel = `${showcaseUrgencyLabel(lead.urgencyBucket)} — ${lead.slaHoursSnapshot} saat`;

    if (lead.request.customerEmail) {
      await this.send(
        'showcase-lead-breached-customer',
        lead.request.customerEmail,
        {
          fullName: lead.request.customerName,
          requestNumber: lead.request.requestNumber,
          businessName: provider?.businessName ?? null,
          slaLabel,
          slaDueAt: lead.slaDueAt.toISOString(),
          decisionUrl: customerShowcaseDecisionUrl(lead.requestId),
          accountUrl: customerAccountUrl(),
        },
        {
          requestId: lead.requestId,
          userId: lead.request.customerId,
          dedupeKey: `showcase-lead-breached-customer:${lead.id}`,
        },
      );
    }

    if (provider?.recipient) {
      await this.send(
        'showcase-lead-breached-provider',
        provider.recipient,
        {
          fullName: provider.contactName ?? provider.businessName,
          requestNumber: lead.request.requestNumber,
          categoryName: lead.request.category.name,
          slaLabel,
          slaDueAt: lead.slaDueAt.toISOString(),
          leadUrl: providerShowcaseLeadUrl(provider.id, lead.id),
          accountUrl: providerAccountUrl(),
        },
        {
          requestId: lead.requestId,
          providerId: provider.id,
          userId: provider.userId,
          dedupeKey: `showcase-lead-breached-provider:${lead.id}`,
        },
      );
    }
  }

  // ──────────────────────── 16b-16c · request reports ────────────────────────

  /**
   * A request a report took down, told to its customer.
   *
   * Called once, after `RequestReportsService.resolve` has committed the
   * removal — and only from there. The template states that the offers on the
   * request can no longer be acted on, which is true because that same commit
   * CANCELLED them; a caller that had not run the cascade would be sending a
   * sentence that is false. `resolvedAt` is in the key so a request removed,
   * reopened and removed again is told each time.
   *
   * The reason reaches the customer as its fixed label and nothing more. The
   * key deliberately does not carry it: a retry rebuilds it from the request's
   * own `rejectionReason`, which the decision wrote from the same dictionary.
   */
  async sendRequestRemoved(requestId: string, resolvedAt: Date, reason: RemovalReasonKey) {
    const request = await loadRequest(this.prisma, requestId);
    if (!request?.customerEmail) {
      return;
    }

    await this.send('request-removed', request.customerEmail, requestRemovedData(request, reason), {
      requestId: request.id,
      userId: request.customerId,
      dedupeKey: `${RETRY_DEDUPE_PREFIXES['request-removed']}:${request.id}:${resolvedAt.toISOString()}`,
    });
  }

  /**
   * A provider reported a request; the support mailbox is told.
   *
   * Keyed on the report, so each provider's report is one notice. The message
   * names the request, the category and the reason, and links the panel; the
   * reporter's note is not in it — see `requestReportNewForSupport` in the
   * templates. `providerId` on the log names the reporter for the audit
   * screen, which is operator-only.
   */
  async sendRequestReportNewForSupport(reportId: string) {
    const report = await this.prisma.serviceRequestReport.findUnique({
      where: { id: reportId },
      select: {
        id: true,
        reason: true,
        reporterProviderId: true,
        request: { select: { id: true, requestNumber: true, category: { select: { name: true } } } },
      },
    });
    if (!report) {
      return;
    }

    await this.send(
      'request-report-new-for-support',
      readSupportInboxEmail(),
      requestReportNewForSupportData(report),
      {
        requestId: report.request.id,
        providerId: report.reporterProviderId,
        dedupeKey: `${RETRY_DEDUPE_PREFIXES['request-report-new-for-support']}:${report.id}`,
      },
    );
  }

  // ──────────────────────── 16d-16g · provider reviews ───────────────────────

  /**
   * A review arrived; the provider who was rated is told the star count.
   *
   * Keyed on the review row, which is never deleted: one notice per review,
   * however many times the create endpoint's caller retries. Not sent — and
   * not rebuilt — for a review an operator has since removed: the message
   * links a list the review is no longer on.
   *
   * The comment is not in the data bag, and neither is the customer's name or
   * anything else about them. The review is anonymous on the provider's own
   * page, and a mail must not be a quieter route around that.
   *
   * There is no `sendReviewInvitation` counterpart here on purpose: the
   * invitation is enqueued inside the completing transaction and delivered by
   * its outbox through {@link composeRetryMessage}, so that the customer is
   * told exactly once and only if the completion committed.
   */
  async sendReviewReceived(reviewId: string) {
    const review = await loadReview(this.prisma, reviewId);
    if (!review || review.removedAt) {
      return;
    }

    const to = recipientFor(review.provider);
    if (!to) {
      return;
    }

    await this.send('review-received', to, reviewReceivedData(review), {
      requestId: review.request.id,
      providerId: review.provider.id,
      userId: review.provider.userId,
      dedupeKey: `${RETRY_DEDUPE_PREFIXES['review-received']}:${review.id}`,
    });
  }

  /**
   * A provider reported a review; the support mailbox is told.
   *
   * Keyed on the report, so each report is one notice. The message names the
   * business, the request and the reason, and links the operator panel; the
   * reporter's note and the review's comment are not in it — both are read in
   * the panel, behind the operator's own session. `providerId` on the log
   * names the reporter for the audit screen, which is operator-only.
   */
  async sendReviewReportNewForSupport(reportId: string) {
    const report = await loadReviewReport(this.prisma, reportId);
    if (!report) {
      return;
    }

    await this.send(
      'review-report-new-for-support',
      readSupportInboxEmail(),
      reviewReportNewForSupportData(report),
      {
        requestId: report.review.request.id,
        providerId: report.reporterProviderId,
        dedupeKey: `${RETRY_DEDUPE_PREFIXES['review-report-new-for-support']}:${report.id}`,
      },
    );
  }

  /**
   * A review, or just its comment, taken down by an operator; the customer
   * who wrote it is told.
   *
   * Called once, after the moderation transaction has committed — and only
   * from there. `removedAt` is in the key so a review removed, restored and
   * removed again is told each time, exactly as `request-removed` does. The
   * scope and the reason are *not* in the key: a retry reads both back out of
   * the review row and its latest removal, which the decision wrote from the
   * same dictionary. The reason reaches the customer as its fixed label and
   * nothing more — never the reporter, never the operator's note.
   */
  async sendReviewRemoved(reviewId: string, removedAt: Date) {
    const review = await loadReview(this.prisma, reviewId);
    const scope = removalScopeOf(review);
    if (!review?.request.customerEmail || !scope) {
      return;
    }

    const prefix = RETRY_DEDUPE_PREFIXES['review-removed'];
    await this.send(
      'review-removed',
      review.request.customerEmail,
      reviewRemovedData(review, scope),
      {
        requestId: review.request.id,
        userId: review.request.customerId,
        providerId: review.provider.id,
        dedupeKey: `${prefix}:${review.id}:${removedAt.toISOString()}`,
      },
    );
  }

  // ───────────────────────── 17-21 · support tickets ─────────────────────────

  /**
   * A ticket was opened: two messages, and both of them exactly once.
   *
   * The pair is sent from one method rather than two call sites because they
   * are one event, and a caller that could send half of it would eventually
   * send half of it. They still carry a template and a dedupe key each, so the
   * unique index counts them separately: a replay that already sent the owner's
   * copy but failed on the operator's re-sends only the second.
   *
   * Which pair is sent depends on the ticket's desk and on nothing else — see
   * {@link SUPPORT_DESKS}.
   *
   * Called after the creating transaction has committed, like every other
   * method here. A ticket that rolled back has no id worth mailing about.
   */
  async sendSupportTicketOpened(ticketId: string) {
    const ticket = await loadSupportTicket(this.prisma, ticketId);
    if (!ticket) {
      return;
    }

    const desk = SUPPORT_DESKS[ticket.requesterRole];
    const opening = await firstSupportTicketMessage(this.prisma, ticket.id);

    // The operator's copy first: the person waiting has already seen the ticket
    // appear on their own screen, and the mailbox that has to answer has not.
    await this.send(
      desk.newForSupport,
      readSupportInboxEmail(),
      supportInboxData(ticket, {
        messageExcerpt: opening?.body ?? null,
        createdAt: ticket.createdAt.toISOString(),
      }),
      { dedupeKey: `${RETRY_DEDUPE_PREFIXES[desk.newForSupport]}:${ticket.id}` },
    );

    if (!ticket.requesterEmail) {
      return;
    }

    await this.send(
      desk.created,
      ticket.requesterEmail,
      supportRequesterData(ticket, {
        messageExcerpt: opening?.body ?? null,
        createdAt: ticket.createdAt.toISOString(),
      }),
      {
        userId: ticket.requesterId,
        dedupeKey: `${RETRY_DEDUPE_PREFIXES[desk.created]}:${ticket.id}`,
      },
      { replyTo: supportReplyToEmail() },
    );
  }

  /**
   * The person who opened a ticket wrote on it: the support mailbox hears, and
   * nobody else does.
   *
   * Keyed on the message rather than the ticket, because they may write as many
   * times as the ticket's status allows and every one of them is news.
   *
   * The author's role is re-read from the row and then checked against the
   * ticket's own desk, instead of either being trusted from the caller. Two
   * things follow. A message id pointed at this method by mistake — or by a
   * retry rebuilding an old audit row — cannot turn an operator's answer into a
   * "the customer replied" notice, because ADMIN is not a desk. And a message
   * whose author role disagrees with the ticket it sits on, which nothing in
   * this product can write, produces no message at all rather than one filed
   * under the wrong side of the marketplace.
   */
  async sendSupportTicketRequesterMessage(messageId: string) {
    const message = await loadSupportTicketRequesterMessage(this.prisma, messageId);
    if (!message) {
      return;
    }

    const desk = SUPPORT_DESKS[message.ticket.requesterRole];

    await this.send(
      desk.requesterReply,
      readSupportInboxEmail(),
      supportInboxData(message.ticket, {
        messageExcerpt: message.body,
        messageAt: message.createdAt.toISOString(),
      }),
      { dedupeKey: `${RETRY_DEDUPE_PREFIXES[desk.requesterReply]}:${message.id}` },
    );
  }

  /**
   * An operator answered: the person who opened the ticket hears, and hears
   * nothing about who answered.
   *
   * {@link supportRequesterData} is the enforcement rather than a convention —
   * it reads the ticket and the quoted body and has no access to the message's
   * author at all, so there is no field on the payload an operator's identity
   * could arrive in.
   */
  async sendSupportTicketAdminMessage(messageId: string) {
    const message = await loadSupportTicketMessage(
      this.prisma,
      messageId,
      SupportTicketAuthorRole.ADMIN,
    );

    if (!message?.ticket.requesterEmail) {
      return;
    }

    const desk = SUPPORT_DESKS[message.ticket.requesterRole];

    await this.send(
      desk.adminReply,
      message.ticket.requesterEmail,
      supportRequesterData(message.ticket, {
        messageExcerpt: message.body,
        messageAt: message.createdAt.toISOString(),
      }),
      {
        userId: message.ticket.requesterId,
        dedupeKey: `${RETRY_DEDUPE_PREFIXES[desk.adminReply]}:${message.id}`,
      },
      { replyTo: supportReplyToEmail() },
    );
  }

  /**
   * The ticket moved: the customer is told what it moved from and to.
   *
   * Keyed on the recorded change, which is the only thing that makes this
   * countable — a ticket resolved, reopened and resolved again has genuinely
   * changed status three times, and each row is a separate transition with a
   * separate key. A transition the table refused wrote no row, so there is
   * nothing here to mail about.
   *
   * The status printed is the one the change recorded, not the one the ticket
   * holds now. A message that said "çözümlendi" when the operator later closed
   * it would be describing a moment that never existed.
   */
  async sendSupportTicketStatusChanged(statusChangeId: string) {
    const change = await loadSupportTicketStatusChange(this.prisma, statusChangeId);
    if (!change?.ticket.requesterEmail) {
      return;
    }

    const desk = SUPPORT_DESKS[change.ticket.requesterRole];

    await this.send(
      desk.statusChanged,
      change.ticket.requesterEmail,
      supportStatusChangeData(change),
      {
        userId: change.ticket.requesterId,
        dedupeKey: `${RETRY_DEDUPE_PREFIXES[desk.statusChanged]}:${change.id}`,
      },
      { replyTo: supportReplyToEmail() },
    );
  }

  // ─────────────────────────── admin-triggered retry ─────────────────────────

  /**
   * Rebuilds one already-logged message from live domain data.
   *
   * This is the whole of what a retry is allowed to do. It takes no recipient,
   * no template variables and no body from its caller — only the template name
   * and the dedupe key that were written on the audit row when the message was
   * first attempted. The key names the transition ("offer-accepted:<offerId>"),
   * the entity behind it is loaded again here, and the payload is composed by
   * exactly the same builders the first attempt used. An operator therefore
   * cannot influence what a retried message says, and a retried message cannot
   * say something the first one would not have.
   *
   * "Live data" is deliberate in both directions. The guards each transition
   * applies are re-applied: an application that is no longer approved, an offer
   * that is no longer accepted or rejected, a provider who no longer matches
   * the request all compose to null rather than to a message. And contact
   * details are resolved from the ContactRevealEvent again, so a match whose
   * disclosure was never opened — or has since been turned off — is re-rendered
   * without them.
   *
   * Returns null when the message cannot be rebuilt: an unknown or
   * non-reproducible template, a malformed key, a source row that no longer
   * exists, or a recipient the platform no longer holds an address for. The
   * caller records that as a safe failure.
   */
  async composeRetryMessage(
    template: string,
    dedupeKey: string | null,
  ): Promise<NotificationMessage | null> {
    const source = parseRetrySource(template, dedupeKey);
    if (!source) {
      return null;
    }

    const composed = await this.rebuild(source);
    if (!composed) {
      return null;
    }

    return {
      template: source.template,
      to: composed.to,
      subject: transactionalSubject(source.template, composed.data),
      // Carried through the retry: a re-sent support answer that a customer
      // could not reply to would be a different message from the one that
      // failed.
      replyTo: composed.replyTo,
      data: composed.data,
    };
  }

  private async rebuild(source: RetrySource): Promise<ComposedMail | null> {
    switch (source.template) {
      case 'provider-application-received': {
        const provider = await loadProvider(this.prisma, source.ids[0]);
        return provider?.recipient
          ? { to: provider.recipient, data: providerApplicationReceivedData(provider) }
          : null;
      }

      case 'provider-application-approved': {
        const provider = await loadProvider(this.prisma, source.ids[0]);
        // The message says the application was approved, so it may only be
        // rebuilt while that is still true. A suspended or re-rejected
        // application produces nothing.
        if (!provider?.recipient || provider.status !== ProviderStatus.APPROVED) {
          return null;
        }

        return { to: provider.recipient, data: providerApplicationApprovedData(provider) };
      }

      // PROVIDER-STATUS-001: each notice says what is true of the account
      // now, so each may only be rebuilt while its status still holds.
      case 'provider-application-rejected':
      case 'provider-account-suspended':
      case 'provider-account-reactivated': {
        const provider = await loadProvider(this.prisma, source.ids[0]);
        if (!provider?.recipient || provider.status !== PROVIDER_STATUS_NOTICE_STATUS[source.template]) {
          return null;
        }

        return { to: provider.recipient, data: providerStatusNoticeData(provider) };
      }

      case 'request-received': {
        const request = await loadRequest(this.prisma, source.ids[0]);
        return request?.customerEmail
          ? { to: request.customerEmail, data: requestReceivedData(request) }
          : null;
      }

      case 'request-published': {
        const request = await loadRequest(this.prisma, source.ids[0]);
        // Trimmed, as the outbox trimmed it when it masked the recipient: the
        // delivery compares the rebuilt address's mask against the recorded
        // one, and a stray space would make the intent "unavailable".
        const customerEmail = request?.customerEmail?.trim();
        if (!request || !customerEmail || request.status !== ServiceRequestStatus.APPROVED) {
          return null;
        }

        // The reach is read again rather than remembered: what the message
        // says has to be something this platform can stand behind at the
        // moment it is sent. G-10: whether anybody can answer, never how many
        // — the customer is not told a count — and never "it reached them":
        // the businesses' own mails are delivered by the same sweep and may
        // not have gone out yet.
        const [audience, round] = await Promise.all([
          findMatchingProviders(this.prisma, request),
          this.prisma.serviceRequestMatchRound.findFirst({
            where: { currentForRequest: { some: { id: request.id } } },
            select: { expiresAt: true },
          }),
        ]);
        return {
          to: customerEmail,
          data: requestPublishedData(request, audience.length > 0, round?.expiresAt ?? null),
        };
      }

      case 'request-available': {
        const request = await loadRequest(this.prisma, source.ids[0]);
        if (!request || request.status !== ServiceRequestStatus.APPROVED) {
          return null;
        }

        // Only while the round the invitation was for is still the request's
        // current, OPEN round: an invitation to a round that ended is not
        // re-sent as if it were about the next one.
        const round = await keyedRound(this.prisma, request.id, source.roundNumber);
        if (!round?.isCurrent || round.status !== MatchRoundStatus.OPEN) {
          return null;
        }

        // Membership is re-derived from the same matcher the discovery screen
        // uses, not taken from the audit row. A provider who has since been
        // suspended, dropped the category or moved out of the area is no longer
        // in the audience and gets nothing.
        const audience = await findMatchingProviders(this.prisma, request);
        const provider = audience.find((candidate) => candidate.id === source.ids[1]);
        if (!provider?.recipient) {
          return null;
        }

        return {
          to: provider.recipient,
          data: requestAvailableData(request, provider, await creditBalance(this.prisma, provider.id)),
        };
      }

      case 'request-expired-customer': {
        const request = await loadRequest(this.prisma, source.ids[0]);
        // The message says the request expired, so it may only be composed
        // while that is still true. Nothing in this product moves a request out
        // of EXPIRED, but the check is what keeps the rebuild honest rather
        // than trusting the audit row's own claim about the past.
        if (
          !request?.customerEmail ||
          request.status !== ServiceRequestStatus.EXPIRED
        ) {
          return null;
        }

        // The round the notice is about must be the one that expired.
        const round = await keyedRound(this.prisma, request.id, source.roundNumber);
        if (!round?.isCurrent || round.status !== MatchRoundStatus.EXPIRED) {
          return null;
        }

        return { to: request.customerEmail, data: requestExpiredCustomerData(request) };
      }

      case 'request-expired-provider': {
        const request = await loadRequest(this.prisma, source.ids[0]);
        if (!request || request.status !== ServiceRequestStatus.EXPIRED) {
          return null;
        }

        // parseRetrySource already refused a key without both segments; the
        // guard is here because the tuple type cannot say so, and a lookup on
        // `undefined` would be a worse way to find that out.
        const providerId = source.ids[1];
        if (!providerId) {
          return null;
        }

        const round = await keyedRound(this.prisma, request.id, source.roundNumber);
        if (!round?.isCurrent || round.status !== MatchRoundStatus.EXPIRED) {
          return null;
        }

        // Eligibility is re-derived here, not taken from the audit row: the
        // provider must still have an offer in the round that expired and it
        // must still not be withdrawn. A provider who took their offer back
        // between the enqueue and the send is no longer in the audience and
        // gets nothing.
        const offerId = await this.prisma.offer
          .findUnique({
            where: { providerId_matchRoundId: { providerId, matchRoundId: round.id } },
            select: { id: true, status: true },
          })
          .then((row) => (row && row.status !== OfferStatus.WITHDRAWN ? row.id : null));

        if (!offerId) {
          return null;
        }

        const offer = await loadOffer(this.prisma, offerId);
        if (!offer) {
          return null;
        }

        const recipient = recipientFor(offer.provider);
        return recipient
          ? { to: recipient, data: requestExpiredProviderData(request, offer) }
          : null;
      }

      case 'request-cancelled-customer': {
        const cancellation = await loadCancellation(this.prisma, source.ids[0]);
        const email = cancellation?.request.customerEmail?.trim();
        // Composed only while the request is still what the notice says.
        if (!cancellation || !email || cancellation.request.status !== ServiceRequestStatus.CANCELLED) {
          return null;
        }

        return { to: email, data: requestCancelledCustomerData(cancellation) };
      }

      case 'request-cancelled-winner':
      case 'request-cancelled-offer': {
        const offer = await loadCancelledOffer(this.prisma, source.ids[0]);
        if (!offer) {
          return null;
        }
        const cancellation = await loadCancellation(this.prisma, offer.requestId);
        if (!cancellation || cancellation.request.status !== ServiceRequestStatus.CANCELLED) {
          return null;
        }

        // Membership is re-read from the audit row the cancel wrote, never
        // assumed from the key: the winner notice is the accepted offer's
        // alone, and the other notice reaches only an offer the cancel
        // actually closed or refunded.
        const isWinner = cancellation.acceptedOfferId === offer.id;
        const affected =
          cancellation.closedOfferIds.includes(offer.id) || cancellation.refundedOfferIds.includes(offer.id);
        if (source.template === 'request-cancelled-winner' ? !isWinner : isWinner || !affected) {
          return null;
        }

        const recipient = recipientFor(offer.provider);
        return recipient ? { to: recipient, data: requestCancelledOfferData(cancellation, offer) } : null;
      }

      case 'offer-received': {
        const offer = await loadOffer(this.prisma, source.ids[0]);
        // An offer the provider has since withdrawn is not news the customer
        // should receive now, however true it was when it was first sent.
        if (!offer?.request.customerEmail || offer.status === OfferStatus.WITHDRAWN) {
          return null;
        }

        return {
          to: offer.request.customerEmail,
          data: offerReceivedData(offer, await countOpenOffers(this.prisma, offer.requestId)),
        };
      }

      case 'match-customer': {
        const offer = await loadOffer(this.prisma, source.ids[0]);
        if (!offer || offer.status !== OfferStatus.ACCEPTED || !offer.request.customerEmail) {
          return null;
        }

        return {
          to: offer.request.customerEmail,
          data: matchCustomerData(
            offer,
            await contactDisclosureFor(this.prisma, offer.requestId, offer.id, offer.providerId),
          ),
        };
      }

      case 'offer-accepted': {
        const offer = await loadOffer(this.prisma, source.ids[0]);
        if (!offer || offer.status !== OfferStatus.ACCEPTED) {
          return null;
        }

        const recipient = recipientFor(offer.provider);
        if (!recipient) {
          return null;
        }

        return {
          to: recipient,
          data: offerAcceptedData(
            offer,
            await contactDisclosureFor(this.prisma, offer.requestId, offer.id, offer.providerId),
          ),
        };
      }

      case 'offer-not-selected': {
        const offer = await loadOffer(this.prisma, source.ids[0]);
        if (!offer || offer.status !== OfferStatus.REJECTED) {
          return null;
        }

        const recipient = recipientFor(offer.provider);
        return recipient ? { to: recipient, data: offerNotSelectedData(offer) } : null;
      }

      case 'package-purchase-confirmation': {
        const purchase = await loadPackagePurchase(this.prisma, source.ids[0]);
        if (!purchase) {
          return null;
        }

        const provider = await loadProvider(this.prisma, purchase.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: packagePurchaseConfirmationData(provider, purchase) }
          : null;
      }

      // The support family, both desks. Each case names the desk its template
      // belongs to and refuses a ticket that is not on it: a key rebuilt into
      // the wrong half of the family would otherwise re-render a hizmet veren's
      // ticket in the hizmet alan's words, which is the one thing a retry must
      // never be able to do. Nothing in this product moves a ticket between
      // desks, so the guard is a statement rather than a case anybody meets.
      case 'support-ticket-created':
      case 'support-ticket-provider-created': {
        const desk = deskOfTemplate(source.template);
        const ticket = await loadSupportTicket(this.prisma, source.ids[0]);
        if (!ticket?.requesterEmail || ticket.requesterRole !== desk) {
          return null;
        }

        const opening = await firstSupportTicketMessage(this.prisma, ticket.id);
        return {
          to: ticket.requesterEmail,
          replyTo: supportReplyToEmail(),
          data: supportRequesterData(ticket, {
            messageExcerpt: opening?.body ?? null,
            createdAt: ticket.createdAt.toISOString(),
          }),
        };
      }

      case 'support-ticket-new-for-support':
      case 'support-ticket-provider-new-for-support': {
        const desk = deskOfTemplate(source.template);
        const ticket = await loadSupportTicket(this.prisma, source.ids[0]);
        if (!ticket || ticket.requesterRole !== desk) {
          return null;
        }

        const opening = await firstSupportTicketMessage(this.prisma, ticket.id);
        // The mailbox is re-read rather than taken from the audit row, which
        // stores no address at all. A deployment that has since moved its
        // support inbox retries to the inbox it has now — and the retry service
        // compares the rebuilt address against the recorded mask, so a move
        // shows up as a refused retry rather than a message to a stranger.
        return {
          to: readSupportInboxEmail(),
          data: supportInboxData(ticket, {
            messageExcerpt: opening?.body ?? null,
            createdAt: ticket.createdAt.toISOString(),
          }),
        };
      }

      case 'support-ticket-customer-reply':
      case 'support-ticket-provider-reply': {
        const desk = deskOfTemplate(source.template);
        const message = await loadSupportTicketRequesterMessage(this.prisma, source.ids[0]);

        return message && message.ticket.requesterRole === desk
          ? {
              to: readSupportInboxEmail(),
              data: supportInboxData(message.ticket, {
                messageExcerpt: message.body,
                messageAt: message.createdAt.toISOString(),
              }),
            }
          : null;
      }

      case 'support-ticket-admin-reply':
      case 'support-ticket-provider-admin-reply': {
        const desk = deskOfTemplate(source.template);
        const message = await loadSupportTicketMessage(
          this.prisma,
          source.ids[0],
          SupportTicketAuthorRole.ADMIN,
        );

        return message?.ticket.requesterEmail && message.ticket.requesterRole === desk
          ? {
              to: message.ticket.requesterEmail,
              replyTo: supportReplyToEmail(),
              data: supportRequesterData(message.ticket, {
                messageExcerpt: message.body,
                messageAt: message.createdAt.toISOString(),
              }),
            }
          : null;
      }

      case 'support-ticket-status-changed':
      case 'support-ticket-provider-status-changed': {
        const desk = deskOfTemplate(source.template);
        const change = await loadSupportTicketStatusChange(this.prisma, source.ids[0]);
        return change?.ticket.requesterEmail && change.ticket.requesterRole === desk
          ? {
              to: change.ticket.requesterEmail,
              replyTo: supportReplyToEmail(),
              data: supportStatusChangeData(change),
            }
          : null;
      }

      case 'showcase-placement-activated': {
        const placement = await loadShowcasePlacement(this.prisma, source.ids[0]);
        if (!placement || placement.status !== ShowcasePlacementStatus.ACTIVE) {
          return null;
        }
        const provider = await loadProvider(this.prisma, placement.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcasePlacementActivatedData(provider, placement) }
          : null;
      }

      case 'showcase-package-payment-succeeded': {
        const purchase = await loadSettledShowcasePurchase(this.prisma, source.ids[0]);
        if (!purchase) {
          return null;
        }
        const provider = await loadProvider(this.prisma, purchase.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcasePaymentSucceededData(provider, purchase) }
          : null;
      }

      case 'showcase-package-payment-failed': {
        const purchase = await loadFailedShowcasePurchase(this.prisma, source.ids[0]);
        if (!purchase) {
          return null;
        }
        const provider = await loadProvider(this.prisma, purchase.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcasePaymentFailedData(provider, purchase) }
          : null;
      }

      case 'showcase-card-approved-live': {
        const version = await loadApprovedShowcaseVersion(this.prisma, source.ids[0]);
        if (!version) {
          return null;
        }
        // The message says the card is on the air, so it may only be rebuilt
        // while that is still true of this very version.
        const live = await loadActivePlacementForVersion(this.prisma, version.id);
        if (!live) {
          return null;
        }
        const provider = await loadProvider(this.prisma, version.card.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcaseCardApprovedLiveData(provider, version, live) }
          : null;
      }

      case 'showcase-card-approved': {
        const version = await loadApprovedShowcaseVersion(this.prisma, source.ids[0]);
        if (!version) {
          return null;
        }
        const provider = await loadProvider(this.prisma, version.card.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcaseCardApprovedData(provider, version) }
          : null;
      }

      case 'showcase-card-revision-rejected': {
        const version = await loadRejectedShowcaseRevision(this.prisma, source.ids[0]);
        if (!version) {
          return null;
        }
        const provider = await loadProvider(this.prisma, version.card.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcaseRevisionRejectedData(provider, version) }
          : null;
      }

      case 'showcase-placement-ending-7d':
      case 'showcase-placement-ending-3d': {
        // Composed from the run's *current* clock, and only while the notice
        // is still true: the run is on the air and ends within the window the
        // template names. A run that was suspended, ended or extended past the
        // window in between produces nothing rather than a stale sentence.
        const placement = await loadShowcasePlacement(this.prisma, source.ids[0]);
        const daysLeft = source.template === 'showcase-placement-ending-7d' ? 7 : 3;
        if (
          !placement ||
          placement.status !== ShowcasePlacementStatus.ACTIVE ||
          !endsWithin(placement.endAt, daysLeft, new Date())
        ) {
          return null;
        }
        const provider = await loadProvider(this.prisma, placement.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcasePlacementEndingData(provider, placement) }
          : null;
      }

      case 'showcase-placement-expired': {
        const placement = await loadShowcasePlacement(this.prisma, source.ids[0]);
        if (!placement || placement.status !== ShowcasePlacementStatus.EXPIRED) {
          return null;
        }
        const provider = await loadProvider(this.prisma, placement.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcasePlacementExpiredData(provider, placement) }
          : null;
      }

      case 'showcase-allowance-voided': {
        // Rebuilt from the grant, which is permanent once VOID (the DB trigger
        // refuses to change or delete it), so the outbox can always deliver
        // what the void enqueued. Only while it is still VOID — which, by that
        // trigger, is for ever — and never with the reason or the note.
        const grant = await loadVoidedShowcaseAllowance(this.prisma, source.ids[0]);
        if (!grant) {
          return null;
        }
        const provider = await loadProvider(this.prisma, grant.providerId);
        return provider?.recipient
          ? { to: provider.recipient, data: showcaseAllowanceVoidedData(provider, grant) }
          : null;
      }

      case 'request-removed': {
        const request = await loadRequest(this.prisma, source.ids[0]);
        // Rebuilt only while the removal still stands: a request an operator
        // has since reopened must not be told a second time that it was taken
        // down. The reason comes back out of the rejectionReason the decision
        // wrote, through the same dictionary, with OTHER as the floor.
        if (!request?.customerEmail || request.status !== ServiceRequestStatus.REJECTED) {
          return null;
        }

        return {
          to: request.customerEmail,
          data: requestRemovedData(request, removalReasonFromRejectionReason(request.rejectionReason)),
        };
      }

      case 'service-issue-recorded':
      case 'request-match-review':
      case 'provider-incident-opened':
      case 'provider-incident-new': {
        const incident = await loadServiceIncident(this.prisma, source.ids[0]);
        if (!incident) {
          return null;
        }
        if (source.template === 'provider-incident-opened') {
          const recipient = recipientFor(incident.provider);
          return recipient ? { to: recipient, data: providerIncidentOpenedData(incident) } : null;
        }
        if (source.template === 'provider-incident-new') {
          return { to: readSupportInboxEmail(), data: providerIncidentNewData(incident) };
        }
        const email = incident.request.customerEmail?.trim();
        if (!email) {
          return null;
        }
        if (source.template === 'request-match-review') {
          // Only while the request is still waiting for the team.
          return incident.request.status === ServiceRequestStatus.MATCH_REVIEW
            ? { to: email, data: serviceIssueCustomerData(incident) }
            : null;
        }
        return { to: email, data: serviceIssueCustomerData(incident) };
      }

      case 'service-incident-confirmed':
      case 'service-incident-dismissed': {
        // Keyed on the adjudication. Composed only while that adjudication is
        // still the incident's decision: a notice a correction overtook before
        // it was sent says nothing rather than a decision no longer in force.
        const adjudication = await this.prisma.providerIncidentAdjudication.findUnique({
          where: { id: source.ids[0] },
          select: { id: true, decision: true, kind: true, incidentId: true },
        });
        if (!adjudication) {
          return null;
        }
        const incident = await loadServiceIncident(this.prisma, adjudication.incidentId);
        const expected = source.template === 'service-incident-confirmed' ? 'CONFIRMED' : 'DISMISSED';
        if (!incident || incident.effectiveAdjudicationId !== adjudication.id || adjudication.decision !== expected) {
          return null;
        }
        const recipient = recipientFor(incident.provider);
        return recipient
          ? { to: recipient, data: serviceIncidentDecidedData(incident, adjudication.decision, adjudication.kind === 'CORRECTION') }
          : null;
      }

      case 'service-incident-provider-responded': {
        const incident = await loadServiceIncident(this.prisma, source.ids[0]);
        if (!incident || incident.providerRespondedAt === null) {
          return null;
        }
        return { to: readSupportInboxEmail(), data: serviceIncidentProviderRespondedData(incident) };
      }

      case 'provider-reliability-review-opened': {
        const review = await this.prisma.providerReliabilityReview.findUnique({
          where: { id: source.ids[0] },
          select: {
            id: true,
            providerId: true,
            provider: { select: { businessName: true } },
            triggerIncident: { select: { incidentNumber: true } },
          },
        });
        if (!review) {
          return null;
        }
        const confirmed = await effectiveConfirmedCount(this.prisma, review.providerId, new Date());
        return {
          to: readSupportInboxEmail(),
          data: {
            fullName: SUPPORT_INBOX_SALUTATION,
            businessName: review.provider.businessName,
            confirmedCount: String(confirmed),
            incidentNumber: review.triggerIncident?.incidentNumber ?? null,
            adminProviderUrl: adminProviderReliabilityUrl(review.providerId),
            accountUrl: null,
          },
        };
      }

      case 'request-reopened':
      case 'request-manually-reopened': {
        const round = await this.prisma.serviceRequestMatchRound.findUnique({
          where: { id: source.ids[0] },
          select: {
            id: true,
            roundNumber: true,
            status: true,
            openedBy: true,
            publishedAt: true,
            requestId: true,
          },
        });
        // Each template names the opener it is about: the automatic reopen a
        // service issue made, or the round staff opened from MATCH_REVIEW.
        const expectedOpener =
          source.template === 'request-reopened' ? MatchRoundOpenedBy.SERVICE_ISSUE : MatchRoundOpenedBy.ADMIN;
        if (!round || round.openedBy !== expectedOpener) {
          return null;
        }
        const request = await this.prisma.serviceRequest.findUnique({
          where: { id: round.requestId },
          select: {
            id: true,
            status: true,
            currentRoundId: true,
            requestNumber: true,
            customerName: true,
            customerEmail: true,
            category: { select: { name: true } },
          },
        });
        const email = request?.customerEmail?.trim();
        // Only while the reopened round is still the request's current, open
        // one: a reopen notice for a round that has since ended says nothing true.
        if (!request || !email || request.currentRoundId !== round.id || round.status !== MatchRoundStatus.OPEN) {
          return null;
        }
        return {
          to: email,
          data: {
            fullName: request.customerName,
            requestNumber: request.requestNumber,
            categoryName: request.category.name,
            roundNumber: String(round.roundNumber),
            awaitingReview: round.publishedAt ? '' : '1',
            requestUrl: customerRequestUrl(request.id),
            accountUrl: customerAccountUrl(),
          },
        };
      }

      case 'request-report-new-for-support': {
        const report = await this.prisma.serviceRequestReport.findUnique({
          where: { id: source.ids[0] },
          select: {
            id: true,
            reason: true,
            request: { select: { id: true, requestNumber: true, category: { select: { name: true } } } },
          },
        });
        return report
          ? { to: readSupportInboxEmail(), data: requestReportNewForSupportData(report) }
          : null;
      }

      case 'package-refund-status': {
        const event = await loadPackageRefundEvent(this.prisma, source.ids[0]);
        const recipient = event ? recipientFor(event.request.provider) : null;
        return event && recipient && PACKAGE_REFUND_NOTIFIED_STATUSES.has(event.toStatus)
          ? { to: recipient, data: packageRefundStatusData(event) }
          : null;
      }

      case 'review-invitation': {
        const request = await loadRequestForReviewInvitation(this.prisma, source.ids[0]);
        // Rebuilt only while the invitation is still worth acting on: the job
        // is COMPLETED and has an owner to sign in as, the window has not
        // closed, no review has been written and the feature is on. Any of
        // those gone and the outbox records a safe "unavailable" rather than
        // a link to a form that will 404 — or, for an owner-less legacy
        // request, 403 to everybody.
        if (
          !request?.customerEmail ||
          !request.customerId ||
          request.status !== ServiceRequestStatus.COMPLETED ||
          !request.completedAt ||
          !request.matchedOffer
        ) {
          return null;
        }

        if (!isReviewWindowOpen(request.completedAt) || request.reviews.length > 0) {
          return null;
        }

        if (!(await readProviderReviewsEnabled(this.prisma))) {
          return null;
        }

        return {
          to: request.customerEmail,
          data: reviewInvitationData(
            request,
            request.completedAt,
            request.matchedOffer.provider.businessName,
          ),
        };
      }

      case 'review-received': {
        const review = await loadReview(this.prisma, source.ids[0]);
        if (!review || review.removedAt) {
          return null;
        }

        const to = recipientFor(review.provider);
        return to ? { to, data: reviewReceivedData(review) } : null;
      }

      case 'review-report-new-for-support': {
        const report = await loadReviewReport(this.prisma, source.ids[0]);
        return report
          ? { to: readSupportInboxEmail(), data: reviewReportNewForSupportData(report) }
          : null;
      }

      case 'review-removed': {
        const review = await loadReview(this.prisma, source.ids[0]);
        // Rebuilt only while a removal still stands. After RESTORE both
        // timestamps are NULL, the scope is null, and the customer is not told
        // a second time about something that is back on the page.
        const scope = removalScopeOf(review);
        return review?.request.customerEmail && scope
          ? { to: review.request.customerEmail, data: reviewRemovedData(review, scope) }
          : null;
      }

      case 'credit-refunded': {
        const transaction = await loadRefundTransaction(this.prisma, source.ids[0]);
        if (!transaction) {
          return null;
        }

        const provider = await loadProvider(this.prisma, transaction.providerId);
        if (!provider?.recipient) {
          return null;
        }

        const offer =
          isOfferLedgerReference(transaction.referenceType) && transaction.referenceId
            ? await loadOffer(this.prisma, transaction.referenceId)
            : null;
        const settlement = await loadRefundSettlement(this.prisma, transaction.id);

        return {
          to: provider.recipient,
          data: creditRefundedData(provider, offer, transaction, settlement),
        };
      }
    }
  }

  // ──────────────────────────────── plumbing ─────────────────────────────────

  /**
   * The single send path.
   *
   * It never throws. Every caller is already past its own commit point, so the
   * only thing a raised error could achieve is turning a delivered outcome into
   * a failed HTTP response.
   */
  private async send(
    template: TransactionalEmailTemplate,
    to: string,
    data: Record<string, string | null | undefined>,
    context: DispatchContext | DedupedDispatchContext,
    /**
     * The two headers a message can carry beyond its body.
     *
     * An object rather than two positional arguments because they are set by
     * disjoint families — `actionUrl` by the messages that carry a single-use
     * link, `replyTo` by the support-ticket messages a customer may answer —
     * and a call site that had to pass `undefined` past one to reach the other
     * is a call site that will eventually pass it to the wrong one.
     */
    options: { actionUrl?: string; replyTo?: string } = {},
  ) {
    const message = {
      template,
      to,
      subject: transactionalSubject(template, data),
      actionUrl: options.actionUrl,
      replyTo: options.replyTo,
      data,
    };

    try {
      return 'dedupeKey' in context
        ? await this.dispatcher.sendEmailOnce(message, context)
        : await this.dispatcher.sendEmail(message, context);
    } catch (error) {
      // Nothing about the message: not the address, not the subject, not the
      // body. The template name and the failure's own stack are all an operator
      // needs to find this, and NotificationLog carries the rest.
      this.logger.error(
        `Failed to compose ${template}`,
        error instanceof Error ? error.stack : String(error),
      );
      return null;
    }
  }
}

  /**
   * The providers a newly approved request reaches — see request-audience.ts
   * (G-10 PR-B: one batch implementation for the fan-out, its send-time
   * re-check, the customer's reach and the admin queue).
   */
export { findMatchingProviders } from './request-audience';

  /**
   * Whether this match really opened contact details.
   *
   * The audit row is the authority, exactly as it is for the contact endpoints:
   * the feature must be on, the request must be MATCHED to this offer, and the
   * reveal must name this offer and this provider. Anything else is false, and
   * the message goes out without the contact rows.
   */
async function contactDisclosureFor(
  prisma: PrismaService,
  requestId: string,
  offerId: string,
  providerId: string,
): Promise<boolean> {
    if (!readContactSharingConfig().enabled) {
      return false;
    }

    const request = await prisma.serviceRequest.findUnique({
      where: { id: requestId },
      select: MATCH_CHAIN_REQUEST_SELECT,
    });

    if (!request || currentMatchedOfferId(request) !== offerId) {
      return false;
    }

    const reveal = await findCurrentRoundReveal(prisma, request, { offerId: true, providerId: true });

    return reveal?.offerId === offerId && reveal.providerId === providerId;
  }

/**
 * The round a round-scoped dedupe key names (REL-002 §18), and whether it is
 * still the request's current one. `null` when the request has no such round.
 */
async function keyedRound(prisma: PrismaService, requestId: string, roundNumber: number) {
  const round = await prisma.serviceRequestMatchRound.findUnique({
    where: { requestId_roundNumber: { requestId, roundNumber } },
    select: { id: true, status: true, currentForRequest: { select: { id: true }, take: 1 } },
  });

  return round
    ? { id: round.id, status: round.status, isCurrent: round.currentForRequest.length === 1 }
    : null;
}

async function creditBalance(prisma: PrismaService, providerId: string): Promise<number> {
    const latest = await prisma.providerCreditTransaction.findFirst({
      where: { providerId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { balanceAfter: true },
    });

    return latest?.balanceAfter ?? 0;
  }

async function loadProvider(prisma: PrismaService, providerId: string) {
    const provider = await prisma.providerProfile.findUnique({
      where: { id: providerId },
      select: {
        id: true,
        userId: true,
        businessName: true,
        contactName: true,
        email: true,
        status: true,
        user: { select: { email: true } },
        serviceCategories: {
          // Same rule, on the way out: the category list printed in a
          // provider's own e-mail is their service list, and a draft they were
          // attached to in preparation is not part of it.
          where: { category: { status: { not: ServiceCategoryStatus.DRAFT } } },
          orderBy: { createdAt: 'asc' },
          select: { category: { select: { name: true } } },
        },
        serviceAreas: {
          orderBy: [{ city: 'asc' }, { district: 'asc' }, { neighborhood: 'asc' }],
          select: { city: true, district: true, neighborhood: true },
        },
      },
    });

    if (!provider) {
      return null;
    }

    return {
      ...provider,
      recipient: recipientFor(provider),
      categories: joinDistinct(
        provider.serviceCategories.map((entry) => entry.category.name),
      ),
      // The provider's own service areas, so nothing here is a disclosure.
      //
      // Printed with the same sentence every screen uses — "İstanbul geneli",
      // "Kadıköy, İstanbul" — rather than the bare district name it used to be.
      // With one area that read fine; with several it became a list of place
      // names at three different scopes with nothing to tell them apart, so a
      // provider covering all of İstanbul and one covering only Kadıköy were
      // told the same thing.
      areas: joinDistinct(provider.serviceAreas.map(describeArea)),
    };
  }

function loadRequest(prisma: PrismaService, requestId: string) {
    return prisma.serviceRequest.findUnique({
      where: { id: requestId },
      select: {
        id: true,
        requestNumber: true,
        status: true,
        categoryId: true,
        customerId: true,
        customerName: true,
        customerEmail: true,
        city: true,
        district: true,
        neighborhood: true,
        /** MATCH-001: the fan-out's location step reads it; the mail says "Uzaktan". */
        deliveryMode: true,
        preferredDate: true,
        preferredDateEnd: true,
        urgency: true,
        qualityScore: true,
        /** Written by the expiry job in the same update that sets EXPIRED. */
        expiredAt: true,
        /** Written by a removal; a retry of the removal mail reads the reason back out of it. */
        rejectionReason: true,
        category: { select: { name: true, offerCreditCost: true } },
      },
    });
  }

function loadOffer(prisma: PrismaService, offerId: string) {
    return prisma.offer.findUnique({
      where: { id: offerId },
      select: {
        id: true,
        requestId: true,
        providerId: true,
        status: true,
        priceAmount: true,
        message: true,
        estimatedStartDate: true,
        // The window this offer was sold under. Every sentence a message prints
        // about the refund promise is built from it, so a provider is never
        // told "48 saat" about an offer created at 72.
        unviewedRefundPolicy: true,
        unviewedRefundWindowHours: true,
        provider: {
          select: {
            id: true,
            userId: true,
            businessName: true,
            contactName: true,
            phone: true,
            email: true,
            user: { select: { email: true } },
          },
        },
        request: {
          select: {
            requestNumber: true,
            customerId: true,
            customerName: true,
            customerEmail: true,
            customerPhone: true,
            city: true,
            district: true,
            preferredDate: true,
            preferredDateEnd: true,
            urgency: true,
            category: { select: { name: true } },
          },
        },
      },
    });
  }


/**
 * One composed message, before it is handed to the dispatcher.
 *
 * The recipient is resolved here rather than carried on the audit row, because
 * the row deliberately holds only a mask. The retry path re-derives the address
 * from the same domain data the first attempt read, and the caller checks that
 * it still masks to what was recorded before anything is sent.
 */
export type ComposedMail = {
  to: string;
  data: Record<string, string | null | undefined>;
  /** Carried through a retry too: a re-sent support answer must still be answerable. */
  replyTo?: string;
};

// ───────────────────────────── support ticket sources ────────────────────────

/**
 * The columns a support notification is allowed to read.
 *
 * Explicit, and short on purpose. A ticket's own owner is joined for exactly
 * two fields — the name a message greets with and the address it goes to — and
 * nothing else about that account (phone, verification, requests, payments) is
 * selected, so no later edit to this file can widen a support e-mail into an
 * account summary.
 */
const supportTicketSource = {
  id: true,
  subject: true,
  status: true,
  requesterId: true,
  requesterRole: true,
  createdAt: true,
  requester: { select: { name: true, email: true } },
} as const;

type SupportTicketSource = {
  id: string;
  subject: string;
  status: string;
  requesterId: string;
  /**
   * Which desk the ticket sits at, read from the ticket's own snapshot.
   *
   * Every one of the five support messages branches on this and on nothing
   * else — not on the owner's current `User.role`, which can change, and not on
   * anything the caller passed in. A ticket opened by a hizmet veren keeps
   * producing hizmet veren messages for the rest of its life, including on a
   * retry rebuilt years later.
   */
  requesterRole: SupportTicketRequesterRole;
  createdAt: Date;
  requesterName: string | null;
  requesterEmail: string | null;
};

async function loadSupportTicket(
  prisma: PrismaService,
  ticketId: string,
): Promise<SupportTicketSource | null> {
  const ticket = await prisma.supportTicket.findUnique({
    where: { id: ticketId },
    select: supportTicketSource,
  });

  return ticket ? flattenSupportTicket(ticket) : null;
}

function flattenSupportTicket(ticket: {
  id: string;
  subject: string;
  status: string;
  requesterId: string;
  requesterRole: SupportTicketRequesterRole;
  createdAt: Date;
  requester: { name: string | null; email: string | null };
}): SupportTicketSource {
  return {
    id: ticket.id,
    subject: ticket.subject,
    status: ticket.status,
    requesterId: ticket.requesterId,
    requesterRole: ticket.requesterRole,
    createdAt: ticket.createdAt,
    requesterName: ticket.requester.name,
    requesterEmail: ticket.requester.email,
  };
}

/** The opening message, which is an ordinary message row and always the first one. */
function firstSupportTicketMessage(prisma: PrismaService, ticketId: string) {
  return prisma.supportTicketMessage.findFirst({
    where: { ticketId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { body: true },
  });
}

/**
 * The five support messages, per side of the marketplace.
 *
 * A table rather than five `if`s spread across five methods, so "which template
 * does a hizmet veren's ticket use" is answerable by reading one object, and so
 * a sixth support message cannot be added for one desk and forgotten for the
 * other — the type requires both columns to be filled.
 *
 * Ten templates rather than five parameterised by audience, for the reason the
 * template registry gives about the original five: the two copies a single
 * event produces say different things to different people, and a template that
 * decided at render time which reader it had would be one edit away from
 * telling a hizmet veren what only an operator may read. Here it is stronger
 * still — the hizmet veren copies talk about teklifler and krediler, and the
 * hizmet alan copies about talepler, so they are not the same message with a
 * different word in it.
 *
 * The customer column is exactly the five template names that shipped first.
 * They are untouched on purpose: every existing NotificationLog row, every
 * dedupe key already written and every retry that may still be attempted names
 * one of them, and renaming any of them would orphan all three at once.
 */
const SUPPORT_DESKS: Record<
  SupportTicketRequesterRole,
  {
    /** To the person who opened it, confirming it exists. */
    created: RetryableTransactionalTemplate;
    /** To the support mailbox, announcing it. */
    newForSupport: RetryableTransactionalTemplate;
    /** To the support mailbox, when they write again. */
    requesterReply: RetryableTransactionalTemplate;
    /** To them, when an operator answers. */
    adminReply: RetryableTransactionalTemplate;
    /** To them, when an operator moves the ticket. */
    statusChanged: RetryableTransactionalTemplate;
  }
> = {
  [SupportTicketRequesterRole.CUSTOMER]: {
    created: 'support-ticket-created',
    newForSupport: 'support-ticket-new-for-support',
    requesterReply: 'support-ticket-customer-reply',
    adminReply: 'support-ticket-admin-reply',
    statusChanged: 'support-ticket-status-changed',
  },
  [SupportTicketRequesterRole.PROVIDER]: {
    created: 'support-ticket-provider-created',
    newForSupport: 'support-ticket-provider-new-for-support',
    requesterReply: 'support-ticket-provider-reply',
    adminReply: 'support-ticket-provider-admin-reply',
    statusChanged: 'support-ticket-provider-status-changed',
  },
};

/**
 * The desk a support template belongs to, read back out of the table above.
 *
 * Derived rather than restated, so the two directions cannot disagree: a
 * template that {@link SUPPORT_DESKS} files under PROVIDER is a template this
 * function answers PROVIDER for, by construction. Anything that is not a
 * support template — which the callers' `switch` has already excluded — falls
 * back to CUSTOMER, the desk that existed before there were two.
 */
function deskOfTemplate(template: RetryableTransactionalTemplate): SupportTicketRequesterRole {
  const roles = Object.keys(SUPPORT_DESKS) as SupportTicketRequesterRole[];

  return (
    roles.find((role) =>
      (Object.values(SUPPORT_DESKS[role]) as readonly string[]).includes(template),
    ) ?? SupportTicketRequesterRole.CUSTOMER
  );
}

/** How the two desks are named to an operator reading the inbox copy. */
const SUPPORT_REQUESTER_ROLE_LABELS: Record<SupportTicketRequesterRole, string> = {
  [SupportTicketRequesterRole.CUSTOMER]: 'Hizmet alan',
  [SupportTicketRequesterRole.PROVIDER]: 'Hizmet veren',
};

/**
 * The author role a message from each desk carries.
 *
 * The mirror of the same map in the support module's own service. It is stated
 * again here rather than imported because the two are answering different
 * questions — that one stamps a row, this one checks one — and a shared helper
 * would make a message that disagreed with its ticket unrepresentable in the
 * type system while remaining perfectly representable in the table.
 */
const SUPPORT_AUTHOR_ROLES: Record<SupportTicketRequesterRole, SupportTicketAuthorRole> = {
  [SupportTicketRequesterRole.CUSTOMER]: SupportTicketAuthorRole.CUSTOMER,
  [SupportTicketRequesterRole.PROVIDER]: SupportTicketAuthorRole.PROVIDER,
};

/**
 * One message, and only if it was written by the side the caller expects.
 *
 * The role is a predicate in the query rather than a check afterwards, for the
 * same reason the ticket module puts ownership in its `where`: a row that does
 * not match is simply not found, so there is no branch in which an operator's
 * answer has already been loaded into a "the customer replied" code path.
 */
async function loadSupportTicketMessage(
  prisma: PrismaService,
  messageId: string,
  authorRole: SupportTicketAuthorRole,
) {
  const message = await prisma.supportTicketMessage.findFirst({
    where: { id: messageId, authorRole },
    select: {
      id: true,
      body: true,
      createdAt: true,
      // Deliberately not `authorUserId`, and deliberately no join to the
      // author. The customer's copy of an answer must not be able to name the
      // operator who wrote it, and the surest way to keep it that way is for
      // the operator's identity never to be read at all.
      ticket: { select: supportTicketSource },
    },
  });

  return message ? { ...message, ticket: flattenSupportTicket(message.ticket) } : null;
}

/**
 * One message written by the ticket's own owner, whichever desk that is.
 *
 * The role cannot be a predicate in the query the way it is above, because
 * which role counts depends on the ticket the message sits on — so it is loaded
 * and then required to agree with the ticket's desk. A message whose author
 * role disagrees is not something this product can write; if one is ever found,
 * this returns null and no message is sent, rather than filing it under the
 * side of the marketplace it does not belong to.
 *
 * An ADMIN message never agrees with either desk, which is what keeps an
 * operator's answer out of the "they replied" notice.
 */
async function loadSupportTicketRequesterMessage(prisma: PrismaService, messageId: string) {
  const message = await prisma.supportTicketMessage.findUnique({
    where: { id: messageId },
    select: {
      id: true,
      body: true,
      createdAt: true,
      authorRole: true,
      // Deliberately not `authorUserId`, for the reason the loader above gives.
      ticket: { select: supportTicketSource },
    },
  });

  if (!message) {
    return null;
  }

  const ticket = flattenSupportTicket(message.ticket);
  if (message.authorRole !== SUPPORT_AUTHOR_ROLES[ticket.requesterRole]) {
    return null;
  }

  return { ...message, ticket };
}

async function loadSupportTicketStatusChange(prisma: PrismaService, statusChangeId: string) {
  const change = await prisma.supportTicketStatusChange.findUnique({
    where: { id: statusChangeId },
    select: {
      id: true,
      fromStatus: true,
      toStatus: true,
      createdAt: true,
      // `changedById` is not selected: which operator moved the ticket is an
      // internal fact, and this row's only reader is the customer's message.
      ticket: { select: supportTicketSource },
    },
  });

  return change ? { ...change, ticket: flattenSupportTicket(change.ticket) } : null;
}

/**
 * What the three support messages that go to a ticket's owner are told.
 *
 * The ticket, its subject, its status, the quoted message and a link to their
 * own ticket page. There is no operator field on this payload and no way to add
 * one without editing this function, which is the point: the template renders
 * what it is given, so "no operator identity reaches the person who opened the
 * ticket" is enforced where the data is assembled rather than hoped for in six
 * templates.
 *
 * One builder for both desks, unlike the templates: the fields are the same
 * facts about the same ticket, and it is the templates that know what to call
 * them. `ticketUrl` is one link for the same reason — `/destek/:id` is one
 * screen served inside whichever panel the reader belongs to, so there is no
 * second address to get wrong.
 */
function supportRequesterData(ticket: SupportTicketSource, extra: MailData): MailData {
  return {
    fullName: ticket.requesterName,
    ticketReference: ticket.id,
    ticketSubject: ticket.subject,
    status: ticket.status,
    ticketUrl: customerSupportTicketUrl(ticket.id),
    accountUrl: customerAccountUrl(),
    ...extra,
  };
}

/**
 * What the support mailbox's messages are told.
 *
 * The owner's name and address are here and nowhere else — an operator already
 * sees both on the queue screen this message links to, and a notification that
 * withheld them would be a link somebody has to open to find out who is
 * waiting. `accountUrl` is absent: the recipient is a mailbox, not an account
 * with settings.
 *
 * `requesterRoleLabel` is on the payload rather than left to the template
 * because it is a fact about the ticket, not a fact about the message: an
 * operator triaging their inbox should be able to see which desk a mail came
 * from without opening it, and there is exactly one place that decides what
 * each desk is called.
 */
function supportInboxData(ticket: SupportTicketSource, extra: MailData): MailData {
  return {
    fullName: SUPPORT_INBOX_SALUTATION,
    ticketReference: ticket.id,
    ticketSubject: ticket.subject,
    status: ticket.status,
    requesterName: ticket.requesterName,
    requesterEmail: ticket.requesterEmail,
    requesterRoleLabel: SUPPORT_REQUESTER_ROLE_LABELS[ticket.requesterRole],
    ticketUrl: adminSupportTicketUrl(ticket.id),
    accountUrl: null,
    ...extra,
  };
}

/**
 * Who a message to a shared mailbox greets.
 *
 * Every document in this design system opens with exactly one salutation, and
 * the recipient here is a team rather than a person — so the greeting names the
 * team instead of borrowing whichever operator happens to read it.
 */
const SUPPORT_INBOX_SALUTATION = 'Destek Ekibi';

function supportStatusChangeData(change: {
  fromStatus: string | null;
  toStatus: string;
  createdAt: Date;
  ticket: SupportTicketSource;
}): MailData {
  return supportRequesterData(change.ticket, {
    // The statuses the *change* recorded, not the ones the ticket holds now. A
    // ticket resolved and later closed must not rewrite the message that
    // announced the resolution.
    fromStatus: change.fromStatus,
    status: change.toStatus,
    changedAt: change.createdAt.toISOString(),
  });
}


type MailData = ComposedMail['data'];

/** What a freshly received request waits for next; see `sendRequestReceived`. */
export type RequestReceivedNextStep = 'review' | 'verify';

type LoadedProvider = NonNullable<Awaited<ReturnType<typeof loadProvider>>>;
type LoadedRequest = NonNullable<Awaited<ReturnType<typeof loadRequest>>>;
type LoadedOffer = NonNullable<Awaited<ReturnType<typeof loadOffer>>>;
type MatchedProvider = Awaited<ReturnType<typeof findMatchingProviders>>[number];
type RefundTransaction = NonNullable<Awaited<ReturnType<typeof loadRefundTransaction>>>;
type LoadedPackagePurchase = NonNullable<Awaited<ReturnType<typeof loadPackagePurchase>>>;

// ───────────────────────── provider reviews · sources ────────────────────────

/**
 * Whether the provider-review feature is on, read straight from the settings
 * row and failing closed.
 *
 * NotificationsModule is global and imports nothing from the operations
 * settings module, so this reads the one column it needs with the Prisma
 * client it already has. A missing row, a missing column or a failed query
 * all mean "off": a mail that invites a customer to a form that returns 404
 * is worse than no mail.
 */
export async function readProviderReviewsEnabled(
  prisma: Pick<PrismaService, 'operationsSettings'>,
): Promise<boolean> {
  try {
    const row = await prisma.operationsSettings.findUnique({
      where: { id: 'singleton' },
      select: { providerReviewsEnabled: true },
    });
    return row?.providerReviewsEnabled ?? false;
  } catch {
    return false;
  }
}

/**
 * A review with what its three messages need and nothing more. The comment is
 * deliberately not selected: no message carries it, and a field that is never
 * loaded cannot leak through a future data builder.
 */
function loadReview(prisma: PrismaService, reviewId: string) {
  return prisma.providerReview.findUnique({
    where: { id: reviewId },
    select: {
      id: true,
      rating: true,
      removedAt: true,
      commentRemovedAt: true,
      createdAt: true,
      request: {
        select: {
          id: true,
          requestNumber: true,
          customerName: true,
          customerEmail: true,
          customerId: true,
          category: { select: { name: true } },
        },
      },
      provider: {
        select: {
          id: true,
          businessName: true,
          contactName: true,
          email: true,
          userId: true,
          user: { select: { email: true } },
        },
      },
      /** The latest removal, whose reason the customer's notice names. */
      moderation: {
        where: { action: { in: ['REMOVE_COMMENT', 'REMOVE_REVIEW'] } },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { action: true, reason: true, createdAt: true },
      },
    },
  });
}

type LoadedReview = NonNullable<Awaited<ReturnType<typeof loadReview>>>;

/** The report row and the review it names. The note is not selected — see `loadReview`. */
function loadReviewReport(prisma: PrismaService, reportId: string) {
  return prisma.providerReviewReport.findUnique({
    where: { id: reportId },
    select: {
      id: true,
      reason: true,
      reporterProviderId: true,
      review: {
        select: {
          id: true,
          provider: { select: { businessName: true } },
          request: { select: { id: true, requestNumber: true } },
        },
      },
    },
  });
}

type LoadedReviewReport = NonNullable<Awaited<ReturnType<typeof loadReviewReport>>>;

/**
 * The completed request the invitation is rebuilt from. `reviews` is a list
 * relation on the request (one row per provider), taken one deep: the
 * invitation only needs to know whether any review exists yet.
 */
function loadRequestForReviewInvitation(prisma: PrismaService, requestId: string) {
  return prisma.serviceRequest.findUnique({
    where: { id: requestId },
    select: {
      id: true,
      requestNumber: true,
      status: true,
      completedAt: true,
      customerId: true,
      customerName: true,
      customerEmail: true,
      category: { select: { name: true } },
      matchedOffer: { select: { provider: { select: { businessName: true } } } },
      reviews: { select: { id: true }, take: 1 },
    },
  });
}

type LoadedReviewInvitationRequest = NonNullable<
  Awaited<ReturnType<typeof loadRequestForReviewInvitation>>
>;

/**
 * What a removal took down, read from the row itself: the whole review when
 * `removedAt` is set, the comment alone when only `commentRemovedAt` is, and
 * nothing — null — when neither is, which is the state RESTORE leaves behind.
 */
function removalScopeOf(
  review: Pick<LoadedReview, 'removedAt' | 'commentRemovedAt'> | null,
): ReviewRemovalScope | null {
  if (!review) {
    return null;
  }
  if (review.removedAt) {
    return 'REVIEW';
  }
  return review.commentRemovedAt ? 'COMMENT' : null;
}

/**
 * `completedAt` and the business are passed separately because the loader's
 * row types them as nullable and the rebuild has already refused both nulls:
 * the builder states what it needs rather than re-checking it.
 */
function reviewInvitationData(
  request: LoadedReviewInvitationRequest,
  completedAt: Date,
  businessName: string,
): MailData {
  return {
    // The customer's own name, in their own inbox.
    fullName: request.customerName,
    businessName,
    categoryName: request.category.name,
    requestNumber: request.requestNumber,
    windowEndsAt: formatDate(reviewWindowEndsAt(completedAt)),
    reviewUrl: customerReviewUrl(request.id),
    accountUrl: customerAccountUrl(),
  };
}

function reviewReceivedData(review: LoadedReview): MailData {
  return {
    fullName: review.provider.contactName,
    rating: String(review.rating),
    categoryName: review.request.category.name,
    requestNumber: review.request.requestNumber,
    reviewsUrl: providerReviewsUrl(review.provider.id),
    accountUrl: providerAccountUrl(),
  };
}

function reviewReportNewForSupportData(report: LoadedReviewReport): MailData {
  return {
    fullName: SUPPORT_INBOX_SALUTATION,
    reasonLabel: REVIEW_REASON_ADMIN_LABELS[report.reason],
    businessName: report.review.provider.businessName,
    requestNumber: report.review.request.requestNumber ?? report.review.request.id,
    adminReviewUrl: adminProviderReviewUrl(report.review.id),
    accountUrl: null,
  };
}

function reviewRemovedData(review: LoadedReview, scope: ReviewRemovalScope): MailData {
  // The label, never the key, and OTHER's label as the floor for a removal
  // whose moderation row cannot be found.
  const reason: ProviderReviewReportReason = review.moderation[0]?.reason ?? 'OTHER';
  return {
    fullName: review.request.customerName,
    scopeLabel: REVIEW_SCOPE_LABELS[scope],
    reasonLabel: REVIEW_REASON_CUSTOMER_LABELS[reason],
    requestNumber: review.request.requestNumber,
    supportUrl: customerSupportUrl(),
    accountUrl: customerAccountUrl(),
  };
}

/**
 * The payload builders.
 *
 * Every one of them is a pure function of already-loaded rows, and every one is
 * the *only* place its template's variables are assembled. That is what makes a
 * retry render identical to the first attempt by construction rather than by
 * review: there is no second copy of these field lists to drift.
 */
function providerApplicationReceivedData(provider: LoadedProvider): MailData {
  return {
    fullName: provider.contactName,
    businessName: provider.businessName,
    categories: provider.categories,
    areas: provider.areas,
    statusLabel: providerStatusLabel(provider.status),
    // Only for an application that already belongs to an account. A guest
    // application is reached through the claim link, not by editing.
    profileUrl: provider.userId ? providerProfileUrl(provider.id) : null,
  };
}

/** The status a provider notice describes; a retry rebuilds it only while it still holds. */
const PROVIDER_STATUS_NOTICE_STATUS = {
  'provider-application-rejected': ProviderStatus.REJECTED,
  'provider-account-suspended': ProviderStatus.SUSPENDED,
  'provider-account-reactivated': ProviderStatus.APPROVED,
} as const;

/**
 * What the three status notices print (PROVIDER-STATUS-001): who they are to,
 * the business, and the links. An allowlist — nothing of the moderation
 * (reason, note, actor) is read into it, so none can reach the message.
 */
function providerStatusNoticeData(provider: LoadedProvider): MailData {
  return {
    fullName: provider.contactName,
    businessName: provider.businessName,
    supportUrl: providerSupportUrl(),
    requestsUrl: providerRequestsUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

function providerApplicationApprovedData(provider: LoadedProvider): MailData {
  return {
    fullName: provider.contactName,
    businessName: provider.businessName,
    categories: provider.categories,
    areas: provider.areas,
    requestsUrl: providerRequestsUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

function requestReceivedData(request: LoadedRequest): MailData {
  return {
    fullName: request.customerName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    city: request.city,
    district: request.district,
    preferredDate: request.preferredDate?.toISOString() ?? null,
    preferredDateEnd: request.preferredDateEnd?.toISOString() ?? null,
    urgency: request.urgency,
    statusLabel: requestStatusLabel(request.status),
    requestUrl: customerRequestUrl(request.id),
    accountUrl: customerAccountUrl(),
  };
}

function requestPublishedData(
  request: LoadedRequest,
  hasEligibleProviders: boolean,
  expiresAt: Date | null,
): MailData {
  return {
    fullName: request.customerName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    district: request.district,
    deliveryMode: request.deliveryMode,
    hasEligibleProviders: hasEligibleProviders ? 'true' : 'false',
    expiresAt: expiresAt?.toISOString() ?? null,
    requestUrl: customerRequestUrl(request.id),
    accountUrl: customerAccountUrl(),
  };
}

function requestRemovedData(request: LoadedRequest, reason: RemovalReasonKey): MailData {
  return {
    fullName: request.customerName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    // The label, never the key: a customer reads a sentence, not a code.
    reasonLabel: REMOVAL_REASON_CUSTOMER_LABELS[reason],
    supportUrl: customerSupportUrl(),
    newRequestUrl: customerNewRequestUrl(),
    accountUrl: customerAccountUrl(),
  };
}

function requestReportNewForSupportData(report: {
  reason: ServiceRequestReportReason;
  request: { id: string; requestNumber: string | null; category: { name: string } };
}): MailData {
  return {
    fullName: SUPPORT_INBOX_SALUTATION,
    requestNumber: report.request.requestNumber ?? report.request.id,
    categoryName: report.request.category.name,
    reasonLabel: REPORT_REASON_ADMIN_LABELS[report.reason],
    adminRequestUrl: adminRequestUrl(report.request.id),
    accountUrl: null,
  };
}

/** REL-002 Faz 3: what the service-issue notices are rebuilt from. */
function loadServiceIncident(prisma: PrismaService, incidentId: string) {
  return prisma.providerServiceIncident.findUnique({
    where: { id: incidentId },
    select: {
      id: true,
      incidentNumber: true,
      reason: true,
      customerNote: true,
      reportedAt: true,
      offerId: true,
      providerId: true,
      providerRespondedAt: true,
      effectiveAdjudicationId: true,
      round: { select: { roundNumber: true } },
      request: {
        select: {
          id: true,
          status: true,
          requestNumber: true,
          customerName: true,
          customerEmail: true,
          city: true,
          district: true,
          category: { select: { name: true } },
        },
      },
      provider: {
        select: { businessName: true, contactName: true, userId: true, email: true, user: { select: { email: true } } },
      },
    },
  });
}

type LoadedServiceIncident = NonNullable<Awaited<ReturnType<typeof loadServiceIncident>>>;

/** The customer's two notices: their own report, their own request. */
function serviceIssueCustomerData(incident: LoadedServiceIncident): MailData {
  return {
    fullName: incident.request.customerName,
    incidentNumber: incident.incidentNumber,
    requestNumber: incident.request.requestNumber,
    categoryName: incident.request.category.name,
    reasonLabel: SERVICE_ISSUE_REASON_LABELS[incident.reason],
    reportedAt: incident.reportedAt.toISOString(),
    requestUrl: customerRequestUrl(incident.request.id),
    accountUrl: customerAccountUrl(),
  };
}

/**
 * The provider's notice. The request's number, category, city and district —
 * what the discovery card already showed — the reason, and the customer's
 * note with every contact detail masked. No customer name, phone, e-mail or
 * address, and nothing about credit.
 */
function providerIncidentOpenedData(incident: LoadedServiceIncident): MailData {
  return {
    fullName: incident.provider.contactName,
    incidentNumber: incident.incidentNumber,
    requestNumber: incident.request.requestNumber,
    categoryName: incident.request.category.name,
    city: incident.request.city,
    district: incident.request.district,
    reasonLabel: SERVICE_ISSUE_REASON_LABELS[incident.reason],
    maskedNote: maskContactDetailsInNote(incident.customerNote),
    offerUrl: providerOfferUrl(incident.providerId, incident.offerId),
    accountUrl: providerAccountUrl(),
  };
}

/** The support inbox: identifiers and the outcome, never the note. */
function providerIncidentNewData(incident: LoadedServiceIncident): MailData {
  return {
    fullName: SUPPORT_INBOX_SALUTATION,
    incidentNumber: incident.incidentNumber,
    requestNumber: incident.request.requestNumber ?? incident.request.id,
    categoryName: incident.request.category.name,
    businessName: incident.provider.businessName,
    reasonLabel: SERVICE_ISSUE_REASON_LABELS[incident.reason],
    outcomeLabel:
      incident.request.status === ServiceRequestStatus.MATCH_REVIEW
        ? `Tur ${incident.round.roundNumber} başarısız — talep incelemede (otomatik tur yok)`
        : `Tur ${incident.round.roundNumber} başarısız — talep yeniden açıldı`,
    adminRequestUrl: adminRequestUrl(incident.request.id),
    accountUrl: null,
  };
}

/**
 * The provider's decision notice: the outcome in one safe sentence and where
 * to read it. Never the rationale.
 */
function serviceIncidentDecidedData(
  incident: LoadedServiceIncident,
  decision: ProviderIncidentDecision,
  corrected: boolean,
): MailData {
  return {
    fullName: incident.provider.contactName,
    incidentNumber: incident.incidentNumber,
    requestNumber: incident.request.requestNumber,
    categoryName: incident.request.category.name,
    reasonLabel: SERVICE_ISSUE_REASON_LABELS[incident.reason],
    outcomeText: PROVIDER_OUTCOME_COPY[decision],
    corrected: corrected ? 'true' : 'false',
    incidentUrl: providerIncidentUrl(incident.providerId, incident.id),
    accountUrl: providerAccountUrl(),
  };
}

/** The support inbox: identifiers only; the response itself is read in the panel. */
function serviceIncidentProviderRespondedData(incident: LoadedServiceIncident): MailData {
  return {
    fullName: SUPPORT_INBOX_SALUTATION,
    incidentNumber: incident.incidentNumber,
    requestNumber: incident.request.requestNumber ?? incident.request.id,
    categoryName: incident.request.category.name,
    businessName: incident.provider.businessName,
    reasonLabel: SERVICE_ISSUE_REASON_LABELS[incident.reason],
    adminIncidentUrl: adminServiceIncidentUrl(incident.id),
    accountUrl: null,
  };
}

function loadCancellation(prisma: PrismaService, requestId: string) {
  return prisma.serviceRequestCancellation.findUnique({
    where: { requestId },
    select: {
      actorKind: true,
      acceptedOfferId: true,
      winnerRefundDecision: true,
      closedOfferIds: true,
      refundedOfferIds: true,
      createdAt: true,
      request: {
        select: {
          id: true,
          requestNumber: true,
          status: true,
          customerName: true,
          customerEmail: true,
          city: true,
          district: true,
          cancelledAt: true,
          category: { select: { name: true } },
        },
      },
    },
  });
}

function loadCancelledOffer(prisma: PrismaService, offerId: string) {
  return prisma.offer.findUnique({
    where: { id: offerId },
    select: {
      id: true,
      requestId: true,
      providerId: true,
      priceAmount: true,
      creditCost: true,
      provider: {
        select: { userId: true, contactName: true, email: true, user: { select: { email: true } } },
      },
    },
  });
}

type LoadedCancellation = NonNullable<Awaited<ReturnType<typeof loadCancellation>>>;
type LoadedCancelledOffer = NonNullable<Awaited<ReturnType<typeof loadCancelledOffer>>>;

/** The customer's confirmation: their own request and who cancelled it — nothing about providers or money. */
function requestCancelledCustomerData(cancellation: LoadedCancellation): MailData {
  const request = cancellation.request;
  return {
    fullName: request.customerName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    cancelledAt: (request.cancelledAt ?? cancellation.createdAt).toISOString(),
    cancelledBy: cancellation.actorKind,
    matched: cancellation.acceptedOfferId ? '1' : '',
    newRequestUrl: customerNewRequestUrl(),
    accountUrl: customerAccountUrl(),
  };
}

/**
 * A provider's notice. Only what is theirs or was already on the discovery
 * card: the request's number, category, city and district, their own offer
 * amount and what happened to their own credit. No customer name or contact,
 * no other provider, and never the operator's reason for withholding a refund.
 */
function requestCancelledOfferData(
  cancellation: LoadedCancellation,
  offer: LoadedCancelledOffer,
): MailData {
  const request = cancellation.request;
  const refunded = cancellation.refundedOfferIds.includes(offer.id);
  return {
    fullName: offer.provider.contactName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    city: request.city,
    district: request.district,
    offerAmountMinor: String(offer.priceAmount),
    refundedCredits: refunded ? String(offer.creditCost) : null,
    withheld:
      cancellation.acceptedOfferId === offer.id && cancellation.winnerRefundDecision === 'WITHHELD' ? '1' : '',
    closed: cancellation.closedOfferIds.includes(offer.id) ? '1' : '',
    offerUrl: providerOfferUrl(offer.providerId, offer.id),
    requestsUrl: providerRequestsUrl(offer.providerId),
    accountUrl: providerAccountUrl(),
  };
}

function requestExpiredCustomerData(request: LoadedRequest): MailData {
  return {
    fullName: request.customerName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    openDays: String(REQUEST_EXPIRY_DAYS),
    expiredAt: request.expiredAt?.toISOString() ?? null,
    // The catalogue, not the closed request: an expired request has nothing
    // left to do on its own page.
    newRequestUrl: customerNewRequestUrl(),
    accountUrl: customerAccountUrl(),
  };
}

/**
 * The provider half, and the field list is the point of it.
 *
 * Everything here is either the provider's own (their contact name, their offer
 * amount, their refund window) or already on the discovery card they bought the
 * request from (its number, its category, its city and district). No customer
 * name, e-mail, phone, neighbourhood or address note; no other provider's
 * existence, count or price; and no operator — an expiry has none.
 */
function requestExpiredProviderData(request: LoadedRequest, offer: LoadedOffer): MailData {
  return {
    fullName: offer.provider.contactName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    city: request.city,
    district: request.district,
    offerAmountMinor: String(offer.priceAmount),
    // Null for an offer the policy does not govern, and the template then
    // prints no refund note at all rather than a promise this offer never
    // carried.
    refundWindowHours: refundWindowHoursFor(offer),
    requestsUrl: providerRequestsUrl(offer.providerId),
    accountUrl: providerAccountUrl(),
  };
}

function requestAvailableData(
  request: LoadedRequest,
  provider: MatchedProvider,
  providerCreditBalance: number,
): MailData {
  return {
    fullName: provider.contactName,
    requestNumber: request.requestNumber,
    categoryName: request.category.name,
    // City and district only. The neighbourhood, the address note and every
    // customer contact field stay out of a message that reaches everybody who
    // matched.
    city: request.city,
    district: request.district,
    // MATCH-001: a remote request reached this provider regardless of where
    // they serve, so the message says so rather than "in your area".
    deliveryMode: request.deliveryMode,
    // B-02: whether the customer named a neighbourhood — never which one. A
    // request that named none reaches every neighbourhood provider in the
    // district, so the message says the job may be anywhere in it.
    neighborhoodUnspecified: request.neighborhood?.trim() ? null : 'true',
    qualityScore: String(request.qualityScore),
    creditCost:
      request.category.offerCreditCost === null
        ? null
        : String(request.category.offerCreditCost),
    creditBalance: String(providerCreditBalance),
    requestUrl: providerRequestUrl(provider.id, request.id),
    accountUrl: providerAccountUrl(),
  };
}

function offerReceivedData(offer: LoadedOffer, openOfferCount: number): MailData {
  return {
    fullName: offer.request.customerName,
    requestNumber: offer.request.requestNumber,
    // The public profile field, and only that. There is no rating system to
    // report and nothing here reveals the provider's contact details.
    providerName: offer.provider.businessName,
    offerAmountMinor: String(offer.priceAmount),
    availability: offer.estimatedStartDate?.toISOString() ?? null,
    offerNote: offer.message,
    openOfferCount: String(openOfferCount),
    offersUrl: customerRequestUrl(offer.requestId),
    accountUrl: customerAccountUrl(),
  };
}

function matchCustomerData(offer: LoadedOffer, disclosed: boolean): MailData {
  return {
    fullName: offer.request.customerName,
    businessName: offer.provider.businessName,
    contactName: disclosed ? offer.provider.contactName : null,
    contactPhone: disclosed ? offer.provider.phone : null,
    acceptedAmountMinor: String(offer.priceAmount),
    requestNumber: offer.request.requestNumber,
    categoryName: offer.request.category.name,
    requestUrl: customerRequestUrl(offer.requestId),
    accountUrl: customerAccountUrl(),
  };
}

function offerAcceptedData(offer: LoadedOffer, disclosed: boolean): MailData {
  return {
    fullName: offer.provider.contactName,
    customerName: disclosed ? offer.request.customerName : null,
    customerPhone: disclosed ? offer.request.customerPhone : null,
    // District and city — what the offer was quoted for. The neighbourhood and
    // the address note are not part of the brief the winning provider
    // receives, on screen or here.
    city: offer.request.city,
    district: offer.request.district,
    acceptedAmountMinor: String(offer.priceAmount),
    preferredDate: offer.request.preferredDate?.toISOString() ?? null,
    preferredDateEnd: offer.request.preferredDateEnd?.toISOString() ?? null,
    urgency: offer.request.urgency,
    requestNumber: offer.request.requestNumber,
    offerUrl: providerOfferUrl(offer.providerId, offer.id),
    accountUrl: providerAccountUrl(),
  };
}

function offerNotSelectedData(offer: LoadedOffer): MailData {
  return {
    fullName: offer.provider.contactName,
    requestNumber: offer.request.requestNumber,
    categoryName: offer.request.category.name,
    offerAmountMinor: String(offer.priceAmount),
    // Null for an offer the policy does not govern, and the template then
    // prints no refund note at all rather than a promise this offer never
    // carried.
    refundWindowHours: refundWindowHoursFor(offer),
    requestsUrl: providerRequestsUrl(offer.providerId),
    accountUrl: providerAccountUrl(),
  };
}

/**
 * The refund window to quote for an offer, or null when there is none to quote.
 *
 * Falls back to the product default only for an in-policy offer whose snapshot
 * predates the column — those were all created under 48 hours, which is what
 * the default says. An out-of-policy offer returns null and is quoted nothing.
 */
function refundWindowHoursFor(offer: {
  unviewedRefundPolicy: boolean;
  unviewedRefundWindowHours: number | null;
}): string | null {
  if (!offer.unviewedRefundPolicy) {
    return null;
  }

  return String(
    offer.unviewedRefundWindowHours ?? DEFAULT_UNVIEWED_OFFER_REFUND_WINDOW_HOURS,
  );
}

/**
 * The refund message's variables (CMP-004 S4: driven by the settlement).
 *
 * Every figure comes from {@link OfferRefundSettlement}, the one summary of
 * the refund row and the promo rows it settled, so the balance the provider
 * reads is the wallet as the refund actually left it — after a forfeited
 * promotion share, not merely after the refund row. Without a promotion the
 * settlement is the refund row itself and every value below is what it has
 * always been; the promotion keys are then null and the template prints no
 * row for them.
 */
function creditRefundedData(
  provider: LoadedProvider,
  offer: LoadedOffer | null,
  transaction: RefundTransaction,
  settlement: OfferRefundSettlement,
): MailData {
  const forfeited = settlement.promoForfeitedCredits;
  const positive = (value: number) => (value > 0 ? String(value) : null);
  return {
    fullName: provider.contactName,
    requestNumber: offer?.request.requestNumber ?? null,
    categoryName: offer?.request.category.name ?? null,
    refundReason: knownRefundReasonLabel(
      transaction.reason,
      offer?.unviewedRefundWindowHours ?? null,
    ),
    refundedCredits: String(settlement.grossCredits),
    promoRestoredCredits: positive(settlement.promoRestoredCredits),
    promoForfeitedCredits: positive(forfeited.total),
    promoForfeitedExpiredCredits: positive(forfeited.expired),
    promoForfeitedRevokedCredits: positive(forfeited.revoked),
    netCredits: forfeited.total > 0 ? String(settlement.netCredits) : null,
    previousBalance: String(settlement.balanceBefore),
    currentBalance: String(settlement.balanceAfter),
    creditsUrl: providerCreditsUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

/**
 * The settlement of one refund row, by exact reference. A refund row always
 * has one — with no promo share it is the row itself — so a missing entry
 * can only mean the id is not a refund, which `loadRefundTransaction` has
 * already excluded; the fallback restates the row rather than inventing.
 */
async function loadRefundSettlement(prisma: PrismaService, refundTransactionId: string): Promise<OfferRefundSettlement> {
  const settlements = await readOfferRefundSettlements(prisma, [refundTransactionId]);
  const settlement = settlements.get(refundTransactionId);
  if (settlement) {
    return settlement;
  }
  const row = await prisma.providerCreditTransaction.findUniqueOrThrow({
    where: { id: refundTransactionId },
    select: { id: true, amount: true, balanceAfter: true },
  });
  return {
    refundTransactionId: row.id,
    grossCredits: row.amount,
    promoRestoredCredits: 0,
    promoForfeitedCredits: { expired: 0, revoked: 0, total: 0 },
    netCredits: row.amount,
    balanceBefore: row.balanceAfter - row.amount,
    balanceAfter: row.balanceAfter,
  };
}

/** The customer's own count of offers they can still act on. */
function countOpenOffers(prisma: PrismaService, requestId: string): Promise<number> {
  return prisma.offer.count({
    where: { requestId, status: { not: OfferStatus.WITHDRAWN } },
  });
}

/**
 * The receipt's variables.
 *
 * Six facts and two links, all of them the buyer's own: what they bought, how
 * many credits it added, what they paid and in what currency, the order number
 * they can quote to support, and when it settled. Nothing about the payment
 * provider, the store, the mode, the webhook or the operator crosses into here.
 */
function packagePurchaseConfirmationData(
  provider: LoadedProvider,
  purchase: LoadedPackagePurchase,
): MailData {
  return {
    fullName: provider.contactName,
    packageName: purchase.packageNameSnapshot,
    creditAmount: String(purchase.creditedAmount),
    priceAmountMinor: String(purchase.priceAmountSnapshot),
    currency: purchase.currencySnapshot,
    purchaseNumber: purchase.purchaseNumber,
    paidAt: purchase.paidAt?.toISOString() ?? null,
    creditsUrl: providerCreditsUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

async function loadRefundTransaction(prisma: PrismaService, transactionId: string) {
  const transaction = await prisma.providerCreditTransaction.findUnique({
    where: { id: transactionId },
    select: {
      id: true,
      type: true,
      amount: true,
      balanceAfter: true,
      reason: true,
      referenceType: true,
      referenceId: true,
      providerId: true,
    },
  });

  return transaction?.type === CreditTransactionType.OFFER_REFUND ? transaction : null;
}

/**
 * A settled credit-package purchase, or null.
 *
 * Null for anything the receipt would misdescribe: a purchase that is not PAID,
 * one that sold a period rather than credits, or one whose ledger row is
 * missing or is not the PACKAGE_PURCHASE movement it claims. The credits the
 * message states come from that row rather than from the purchase snapshot, so
 * there is no version of this message that names an amount the balance did not
 * move by.
 *
 * The payment columns are not selected at all — no correlation token, no
 * provider order or checkout id, no failure code, no admin note. Nothing that
 * is not selected can be interpolated by mistake.
 */
async function loadPackagePurchase(prisma: PrismaService, purchaseId: string) {
  const purchase = await prisma.packagePurchase.findUnique({
    where: { id: purchaseId },
    select: {
      id: true,
      providerId: true,
      status: true,
      purchaseNumber: true,
      packageNameSnapshot: true,
      priceAmountSnapshot: true,
      currencySnapshot: true,
      paidAt: true,
      creditTransactionId: true,
      package: { select: { type: true } },
    },
  });

  // A vitrin purchase has no `package` at all and no credit transaction, so it
  // falls out here — which is correct: it loaded no balance, and this receipt's
  // heading would be a false statement about it. Its own notice is
  // `sendShowcasePlacementActivated`.
  if (
    !purchase ||
    purchase.status !== PackagePurchaseStatus.PAID ||
    purchase.package?.type !== OfferPackageType.ONE_TIME_CREDITS ||
    !purchase.creditTransactionId
  ) {
    return null;
  }

  const ledgerEntry = await prisma.providerCreditTransaction.findUnique({
    where: { id: purchase.creditTransactionId },
    select: { id: true, type: true, amount: true, providerId: true },
  });

  if (
    ledgerEntry?.type !== CreditTransactionType.PACKAGE_PURCHASE ||
    ledgerEntry.providerId !== purchase.providerId
  ) {
    return null;
  }

  return { ...purchase, creditedAmount: ledgerEntry.amount };
}

/**
 * The templates a retry may rebuild, and the dedupe-key prefix each one writes.
 *
 * Membership of this table *is* the reproducibility rule, and both halves
 * matter:
 *
 * - A template is here only if its message can be composed again from
 *   persisted domain data. The password reset, the e-mail verification, the
 *   guest activation and the provider claim are absent and must stay absent:
 *   each carries a single-use token that exists in memory for the length of
 *   the issuing transaction and is stored nowhere, so there is nothing to
 *   rebuild from and a "retry" could only mean minting a new secret — which is
 *   the user's own request to make, not an operator's.
 * - The prefix is what turns the audit row back into a source entity. It is
 *   the key the first attempt wrote, so a row whose key does not match its
 *   template is not rebuilt at all.
 */
const RETRY_DEDUPE_PREFIXES = {
  'provider-application-received': 'application-received',
  'provider-application-approved': 'application-approved',
  'provider-application-rejected': 'application-rejected',
  'provider-account-suspended': 'account-suspended',
  'provider-account-reactivated': 'account-reactivated',
  'request-received': 'request-received',
  'request-published': 'request-published',
  'offer-received': 'offer-received',
  'match-customer': 'match-customer',
  'request-available': 'request-available',
  'offer-accepted': 'offer-accepted',
  'offer-not-selected': 'offer-not-selected',
  'credit-refunded': 'credit-refunded',
  'package-purchase-confirmation': 'package-purchase',
  // The two halves of an expiry. Reproducible in full — both are composed from
  // the request row and, for the provider, their own offer, all of which
  // persist — and reproducible is not optional for these two: the expiry
  // outbox rebuilds them from exactly this table when it delivers an intent
  // some earlier tick enqueued but never sent. The prefixes are the dedupe
  // keys themselves, unchanged, so rows written before the outbox existed
  // rebuild the same way.
  'request-expired-customer': 'request-expired-customer',
  'request-expired-provider': 'request-expired-provider',
  // A cancellation's three notices: one per request for the customer, one per
  // offer for the providers. Rebuilt from the cancellation audit row, which is
  // permanent, so the outbox can always deliver what the cancel enqueued.
  'request-cancelled-customer': 'request-cancelled-customer',
  'request-cancelled-winner': 'request-cancelled-winner',
  'request-cancelled-offer': 'request-cancelled-offer',
  // The support-ticket family is reproducible in full: every one of them is
  // composed from a ticket, a message or a status-change row, all of which are
  // permanent — this product deletes none of the three — and none of them
  // carries a token or anything else that existed only in memory.
  'support-ticket-created': 'support-ticket-created',
  'support-ticket-new-for-support': 'support-ticket-new',
  'support-ticket-customer-reply': 'support-ticket-customer-reply',
  'support-ticket-admin-reply': 'support-ticket-admin-reply',
  'support-ticket-status-changed': 'support-ticket-status',
  // The hizmet veren half of the same family, and prefixes of their own rather
  // than a shared one per event. A dedupe key is what a retry is rebuilt from,
  // so a key that did not say which desk it came from would be a key two
  // templates could both claim — and the retry would then be free to re-render
  // a hizmet veren's ticket with the hizmet alan's words.
  'support-ticket-provider-created': 'support-ticket-provider-created',
  'support-ticket-provider-new-for-support': 'support-ticket-provider-new',
  'support-ticket-provider-reply': 'support-ticket-provider-reply',
  'support-ticket-provider-admin-reply': 'support-ticket-provider-admin-reply',
  'support-ticket-provider-status-changed': 'support-ticket-provider-status',
  // The vitrin run's life. Every one of these is composed from a placement, a
  // purchase or a card version — rows this product never deletes — and the
  // three clock notices are not merely retryable but *delivered* through this
  // table: the lifecycle outbox enqueues them inside the job's transaction and
  // rebuilds them from exactly these prefixes when it sends.
  'showcase-placement-activated': 'showcase-placement-activated',
  'showcase-package-payment-succeeded': 'showcase-package-payment-succeeded',
  'showcase-package-payment-failed': 'showcase-package-payment-failed',
  'showcase-card-approved-live': 'showcase-card-approved-live',
  'showcase-card-approved': 'showcase-card-approved',
  'showcase-card-revision-rejected': 'showcase-card-revision-rejected',
  'showcase-placement-ending-7d': 'showcase-placement-ending-7d',
  'showcase-placement-ending-3d': 'showcase-placement-ending-3d',
  'showcase-placement-expired': 'showcase-placement-expired',
  // SHOWCASE-ALLOWANCE-004. Keyed on the grant, voided at most once; *delivered*
  // through this table by ShowcaseAllowanceVoidOutbox.
  'showcase-allowance-voided': 'showcase-allowance-voided',
  // The two halves of a request report. The customer's notice carries the
  // request id and the decision's timestamp — the reason is *not* in the key,
  // and is read back out of the request's own rejectionReason on a retry. The
  // support notice is keyed on the report row, which is never deleted.
  'request-removed': 'request-removed',
  'request-report-new-for-support': 'request-report',
  // The provider-review family. The invitation is not merely retryable but
  // *delivered* through this table, by the outbox the completing transaction
  // enqueues into. The customer's removal notice carries the review id and the
  // removal instant — the scope and the reason are read back from the row.
  // The provider's notice and the support notice are keyed on rows this
  // product never deletes.
  'review-invitation': 'review-invitation',
  'review-received': 'review-received',
  'review-report-new-for-support': 'review-report-new',
  'review-removed': 'review-removed',
  // CMP-006 PR-B. Keyed on the refund request's audit row for the transition,
  // so one transition is one message and a replayed webhook (no new audit row)
  // is none. *Delivered* through this table by PackageRefundNotificationOutbox.
  'package-refund-status': 'package-refund-status',
  // REL-002 Faz 3. Keyed on the incident (the reopen notice on the new
  // round), rows this product never deletes; *delivered* through this table by
  // ServiceIssueOutbox, which rebuilds each one from these prefixes.
  'service-issue-recorded': 'service-issue-recorded',
  'request-reopened': 'request-reopened',
  'request-match-review': 'request-match-review',
  'provider-incident-opened': 'provider-incident-opened',
  'provider-incident-new': 'provider-incident-new',
  // REL-002 Faz 4. The decision notices are keyed on the adjudication (a
  // correction is a new row, so it owes a new message); the response notice on
  // the incident (one response); the review notice on the review.
  'service-incident-confirmed': 'service-incident-confirmed',
  'service-incident-dismissed': 'service-incident-dismissed',
  'service-incident-provider-responded': 'service-incident-provider-responded',
  'provider-reliability-review-opened': 'provider-reliability-review-opened',
  // REL-002 Faz 5. Keyed on the round staff opened from MATCH_REVIEW.
  'request-manually-reopened': 'request-manually-reopened',
} as const satisfies Partial<Record<TransactionalEmailTemplate, string>>;

export type RetryableTransactionalTemplate = keyof typeof RETRY_DEDUPE_PREFIXES;

export const RETRYABLE_TRANSACTIONAL_TEMPLATES = Object.keys(
  RETRY_DEDUPE_PREFIXES,
) as readonly RetryableTransactionalTemplate[];

export function isRetryableTransactionalTemplate(
  value: string,
): value is RetryableTransactionalTemplate {
  return Object.prototype.hasOwnProperty.call(RETRY_DEDUPE_PREFIXES, value);
}

type RetrySource = {
  template: RetryableTransactionalTemplate;
  /** At least one, and exactly RETRY_SOURCE_ID_COUNT[template] of them. */
  ids: readonly [string, ...string[]];
  /**
   * The match round the key names (REL-002 §18): 1 for a key without a round
   * segment — every key written before rounds existed, and every Round 1 key
   * since — or N from a trailing `:r<N>`. Always 1 for a template that is not
   * round-scoped.
   */
  roundNumber: number;
};

/**
 * Templates whose key names a match round: the same request, provider and
 * template owe a new message in Round N ≥ 2 (`…:r<N>`, see
 * match-rounds/match-round-dedupe.ts), and a retry must rebuild the message
 * of the round the row was written for — never the current one by default.
 */
const ROUND_SCOPED_RETRY_TEMPLATES: ReadonlySet<RetryableTransactionalTemplate> = new Set([
  'request-available',
  'request-expired-customer',
  'request-expired-provider',
]);

/** How many ids each key carries after its prefix. */
const RETRY_SOURCE_ID_COUNT: Record<RetryableTransactionalTemplate, number> = {
  'provider-application-received': 1,
  'provider-application-approved': 1,
  'provider-application-rejected': 1,
  'provider-account-suspended': 1,
  'provider-account-reactivated': 1,
  'request-received': 1,
  'request-published': 1,
  'offer-received': 1,
  'match-customer': 1,
  'request-available': 2,
  'offer-accepted': 1,
  'offer-not-selected': 1,
  'credit-refunded': 1,
  'package-purchase-confirmation': 1,
  'request-expired-customer': 1,
  /** The request and the provider: one notice per bidder, not one per expiry. */
  'request-expired-provider': 2,
  'request-cancelled-customer': 1,
  'request-cancelled-winner': 1,
  'request-cancelled-offer': 1,
  'support-ticket-created': 1,
  'support-ticket-new-for-support': 1,
  'support-ticket-customer-reply': 1,
  'support-ticket-admin-reply': 1,
  'support-ticket-status-changed': 1,
  'support-ticket-provider-created': 1,
  'support-ticket-provider-new-for-support': 1,
  'support-ticket-provider-reply': 1,
  'support-ticket-provider-admin-reply': 1,
  'support-ticket-provider-status-changed': 1,
  'showcase-placement-activated': 1,
  'showcase-package-payment-succeeded': 1,
  'showcase-package-payment-failed': 1,
  'showcase-card-approved-live': 1,
  'showcase-card-approved': 1,
  'showcase-card-revision-rejected': 1,
  'showcase-placement-ending-7d': 1,
  'showcase-placement-ending-3d': 1,
  'showcase-placement-expired': 1,
  /** The grant that was voided. */
  'showcase-allowance-voided': 1,
  /** The request only; the ISO timestamp after it has colons of its own and is not an id. */
  'request-removed': 1,
  'request-report-new-for-support': 1,
  'review-invitation': 1,
  'review-received': 1,
  'review-report-new-for-support': 1,
  /** The review only; the ISO timestamp after it is ignored, as for request-removed. */
  'review-removed': 1,
  /** The audit row of the refund request's transition. */
  'package-refund-status': 1,
  'service-issue-recorded': 1,
  /** The round the reopen opened (its id already names the request). */
  'request-reopened': 1,
  'request-match-review': 1,
  'provider-incident-opened': 1,
  'provider-incident-new': 1,
  /** The adjudication. */
  'service-incident-confirmed': 1,
  'service-incident-dismissed': 1,
  'service-incident-provider-responded': 1,
  /** The review. */
  'provider-reliability-review-opened': 1,
  /** The round staff opened (its id already names the request). */
  'request-manually-reopened': 1,
};

/**
 * Reads the source entity back out of an audit row.
 *
 * Two keys carry a trailing timestamp ("application-approved:<id>:<when>",
 * "request-published:<id>:<when>") because the transition can legitimately
 * recur. Only the ids are taken; the timestamp distinguishes rows and never
 * appears in a message.
 *
 * Every segment is checked against the shape this codebase's ids have. The key
 * comes from the database rather than from a request, but it is the one value
 * on the path that a much older row could have written under different rules,
 * and an id is about to be looked up with it.
 */
function parseRetrySource(template: string, dedupeKey: string | null): RetrySource | null {
  if (!dedupeKey || !isRetryableTransactionalTemplate(template)) {
    return null;
  }

  const prefix = `${RETRY_DEDUPE_PREFIXES[template]}:`;
  if (!dedupeKey.startsWith(prefix)) {
    return null;
  }

  const expected = RETRY_SOURCE_ID_COUNT[template];
  const segments = dedupeKey.slice(prefix.length).split(':');
  const ids = segments.slice(0, expected);

  if (ids.length !== expected || !ids.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    return null;
  }

  let roundNumber = 1;
  if (ROUND_SCOPED_RETRY_TEMPLATES.has(template)) {
    // Nothing after the ids (Round 1), or exactly one `r<N>` segment with
    // N ≥ 2. Anything else is a key this code never wrote.
    const rest = segments.slice(expected);
    const parsed = rest.length <= 1 ? roundNumberFromDedupeSegment(rest[0]) : null;
    if (parsed === null) {
      return null;
    }
    roundNumber = parsed;
  }

  return { template, ids: ids as [string, ...string[]], roundNumber };
}

/**
 * Where a provider's mail goes: the owning account's address, falling back to
 * the application's own contact field only when there is no account.
 *
 * This order is a correction, and the reason is worth stating.
 *
 * It used to be the other way round, on the documented assumption that "the
 * claim flow pins the application address to the owner's address once ownership
 * is granted — so for a claimed profile the two are the same value anyway".
 * That is true only of profiles that arrived through the claim flow. A provider
 * who registers directly owns their profile from the first moment and never
 * passes through it, so the two fields are simply two independent values: the
 * address they sign in with, and whatever they typed into a form field once.
 * Preferring the form field meant the platform mailed an address the provider
 * may never read, had never confirmed, and cannot correct by fixing their
 * account — while NotificationLog recorded the send as successful.
 *
 * The account address is the one the platform actually knows to be theirs: it
 * is unique across accounts, it is what a password reset and an e-mail
 * verification go to, and it is what they use to log in and read the panel the
 * message links to.
 *
 * The application address still leads for a *guest* application, because there
 * is no account behind it yet and it is the only address there is. That is the
 * case the claim invitation is for, and it is unchanged.
 */
/**
 * CMP-006 PR-B. The lasting states a provider is told about. WITHDRAWN is not
 * one of them: the provider did it themselves, and the ticket says so.
 */
export const PACKAGE_REFUND_NOTIFIED_STATUSES: ReadonlySet<string> = new Set([
  'SUBMITTED',
  'UNDER_REVIEW',
  'REJECTED',
  'APPROVED_PENDING_SETTLEMENT',
  'SETTLED',
  'SETTLEMENT_FAILED',
]);

/**
 * One transition of a refund request, read back for its message. An explicit
 * select: the operator's note, the eligibility snapshots, the webhook event's
 * key and every purchase-terms or payment identifier stay out.
 */
async function loadPackageRefundEvent(prisma: PrismaService, eventId: string) {
  return prisma.packageRefundRequestEvent.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      toStatus: true,
      actorKind: true,
      createdAt: true,
      request: {
        select: {
          supportTicketId: true,
          supportTicket: { select: { id: true, subject: true } },
          purchase: {
            select: {
              purchaseNumber: true,
              packageNameSnapshot: true,
              priceAmountSnapshot: true,
              currencySnapshot: true,
            },
          },
          provider: { select: { email: true, contactName: true, user: { select: { email: true, name: true } } } },
        },
      },
    },
  });
}

function packageRefundStatusData(
  event: NonNullable<Awaited<ReturnType<typeof loadPackageRefundEvent>>>,
): MailData {
  const { request } = event;
  return {
    fullName: request.provider.user?.name ?? request.provider.contactName,
    status: event.toStatus,
    // Which side recorded a failed settlement decides the sentence, not the
    // wording of any reason: the provider's notice or the operator's.
    failureSource: event.actorKind === 'PAYMENT_WEBHOOK' ? 'WEBHOOK' : 'OPERATOR',
    packageName: request.purchase.packageNameSnapshot,
    purchaseNumber: request.purchase.purchaseNumber,
    priceAmountMinor: String(request.purchase.priceAmountSnapshot),
    currency: request.purchase.currencySnapshot,
    changedAt: event.createdAt.toISOString(),
    ticketSubject: request.supportTicket.subject,
    ticketUrl: customerSupportTicketUrl(request.supportTicket.id),
    accountUrl: providerAccountUrl(),
  };
}

export { recipientFor } from './request-audience';

/**
 * The stored refund reason is the policy code — today always
 * `UNVIEWED_OFFER_48H`, since the automatic worker is the only writer of refund
 * rows. Historical rows from the removed manual path carry `"<CODE>: <free
 * text>"`, where the free text can be an admin's internal note, so only the
 * code is ever read and only when it is one this build knows. Anything else
 * yields null and the row disappears, rather than putting an internal note in a
 * provider's inbox.
 */
function knownRefundReasonLabel(
  stored: string | null,
  windowHours: number | null,
): string | null {
  const code = stored?.split(':', 1)[0]?.trim();
  if (!code) {
    return null;
  }

  // The offer's own window, so the reason a provider reads names the term they
  // were actually sold. Only the automatic code consults it; the manual prefix
  // renders as "Yönetici kredi iadesi" and never as an operations reason code
  // or an admin's note.
  const label = refundReasonLabel(code, windowHours);
  // refundReasonLabel echoes an unrecognised code back unchanged, which is
  // exactly the case that must not be shown.
  return label === code ? null : label;
}

function joinDistinct(values: readonly string[]): string | null {
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  return unique.length > 0 ? unique.join(', ') : null;
}

const REQUEST_STATUS_LABELS: Partial<Record<ServiceRequestStatus, string>> = {
  [ServiceRequestStatus.SUBMITTED]: 'İnceleniyor',
  [ServiceRequestStatus.IN_REVIEW]: 'İnceleniyor',
  [ServiceRequestStatus.APPROVED]: 'Yayında',
  [ServiceRequestStatus.MATCHED]: 'Eşleşti',
  [ServiceRequestStatus.COMPLETED]: 'Tamamlandı',
};

function requestStatusLabel(status: ServiceRequestStatus): string | null {
  return REQUEST_STATUS_LABELS[status] ?? null;
}

const PROVIDER_STATUS_LABELS: Partial<Record<ProviderStatus, string>> = {
  [ProviderStatus.PENDING_REVIEW]: 'İnceleniyor',
  [ProviderStatus.APPROVED]: 'Onaylandı',
};

function providerStatusLabel(status: ProviderStatus): string | null {
  return PROVIDER_STATUS_LABELS[status] ?? null;
}

/**
 * How an urgency bucket reads to a person.
 *
 * One function, so the provider's inbox, the customer's message and the
 * screens all print the same two words. The hours are never baked in here —
 * they come from the card's own version and travel beside this label.
 */
function showcaseUrgencyLabel(bucket: ShowcaseLeadUrgency): string {
  return bucket === ShowcaseLeadUrgency.URGENT ? 'Acil' : 'Normal';
}

function loadShowcasePlacement(prisma: PrismaService, placementId: string) {
  return prisma.showcasePlacement.findUnique({
    where: { id: placementId },
    select: {
      id: true,
      status: true,
      providerId: true,
      packageNameSnapshot: true,
      startAt: true,
      endAt: true,
      pinnedVersion: { select: { title: true } },
      shelves: {
        orderBy: [{ city: 'asc' }, { district: 'asc' }, { neighborhood: 'asc' }],
        select: { city: true, district: true, neighborhood: true },
      },
    },
  });
}

type ShowcasePlacementSource = NonNullable<Awaited<ReturnType<typeof loadShowcasePlacement>>>;
type ShowcaseProviderSource = NonNullable<Awaited<ReturnType<typeof loadProvider>>>;

/** The run's areas as one sentence, in the words the screens use. */
function showcaseAreaSummary(placement: ShowcasePlacementSource): string {
  return placement.shelves
    .map((shelf) =>
      describeArea({
        city: shelf.city,
        district: shelf.district,
        neighborhood: shelf.neighborhood,
      }),
    )
    .join(' · ');
}

function showcasePlacementActivatedData(
  provider: ShowcaseProviderSource,
  placement: ShowcasePlacementSource,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    cardTitle: placement.pinnedVersion.title,
    packageName: placement.packageNameSnapshot,
    areaSummary: showcaseAreaSummary(placement),
    startAt: placement.startAt.toISOString(),
    endAt: placement.endAt.toISOString(),
    placementUrl: providerShowcaseUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

/** Whether a run ends inside the next `days` — the window a reminder names. */
export function endsWithin(endAt: Date, days: number, now: Date): boolean {
  const remaining = endAt.getTime() - now.getTime();
  return remaining > 0 && remaining <= days * 24 * 60 * 60 * 1000;
}

function showcasePlacementEndingData(
  provider: ShowcaseProviderSource,
  placement: ShowcasePlacementSource,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    cardTitle: placement.pinnedVersion.title,
    endAt: placement.endAt.toISOString(),
    packagesUrl: providerShowcasePackagesUrl(provider.id),
    showcaseUrl: providerShowcaseUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

function showcasePlacementExpiredData(
  provider: ShowcaseProviderSource,
  placement: ShowcasePlacementSource,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    cardTitle: placement.pinnedVersion.title,
    endAt: placement.endAt.toISOString(),
    packagesUrl: providerShowcasePackagesUrl(provider.id),
    showcaseUrl: providerShowcaseUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

/**
 * SHOWCASE-ALLOWANCE-004 — a VOID grant and its run, for the provider's notice.
 *
 * `voidReason`, `voidNote` and `voidedById` are deliberately not selected: the
 * notice says that the free offers were cancelled, never why or by whom.
 */
async function loadVoidedShowcaseAllowance(prisma: PrismaService, grantId: string) {
  const grant = await prisma.offerAllowanceGrant.findUnique({
    where: { id: grantId },
    select: {
      id: true,
      status: true,
      providerId: true,
      quotaTotal: true,
      quotaUsed: true,
      voidedAt: true,
      placement: {
        select: { packageNameSnapshot: true, pinnedVersion: { select: { title: true } } },
      },
    },
  });

  return grant && grant.status === OfferAllowanceStatus.VOID && grant.voidedAt && grant.placement
    ? { ...grant, voidedAt: grant.voidedAt, placement: grant.placement }
    : null;
}

function showcaseAllowanceVoidedData(
  provider: ShowcaseProviderSource,
  grant: NonNullable<Awaited<ReturnType<typeof loadVoidedShowcaseAllowance>>>,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    cardTitle: grant.placement.pinnedVersion.title,
    packageName: grant.placement.packageNameSnapshot,
    voidedCount: String(grant.quotaTotal - grant.quotaUsed),
    voidedAt: grant.voidedAt.toISOString(),
    showcaseUrl: providerShowcaseUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

/**
 * A PAID package-first vitrin purchase and the right it granted.
 *
 * The payment columns are not selected — no order id, no checkout id, no
 * correlation token, no failure code, no admin note — so nothing on the
 * payment side can reach a template by accident. A legacy card-bound purchase
 * has no right and falls out; its notice is the placement's.
 */
async function loadSettledShowcasePurchase(prisma: PrismaService, purchaseId: string) {
  const purchase = await prisma.packagePurchase.findUnique({
    where: { id: purchaseId },
    select: {
      id: true,
      kind: true,
      providerId: true,
      status: true,
      packageNameSnapshot: true,
      priceAmountSnapshot: true,
      currencySnapshot: true,
      durationDaysSnapshot: true,
      paidAt: true,
      showcaseEntitlement: { select: { expiresAt: true } },
    },
  });

  if (
    !purchase ||
    purchase.kind !== PackagePurchaseKind.SHOWCASE_PACKAGE ||
    purchase.status !== PackagePurchaseStatus.PAID ||
    !purchase.showcaseEntitlement
  ) {
    return null;
  }

  return { ...purchase, entitlement: purchase.showcaseEntitlement };
}

type SettledShowcasePurchaseSource = NonNullable<
  Awaited<ReturnType<typeof loadSettledShowcasePurchase>>
>;

function showcasePaymentSucceededData(
  provider: ShowcaseProviderSource,
  purchase: SettledShowcasePurchaseSource,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    packageName: purchase.packageNameSnapshot,
    durationDays:
      purchase.durationDaysSnapshot === null ? null : String(purchase.durationDaysSnapshot),
    priceAmountMinor: String(purchase.priceAmountSnapshot),
    currency: purchase.currencySnapshot,
    entitlementExpiresAt: purchase.entitlement.expiresAt.toISOString(),
    paidAt: purchase.paidAt?.toISOString() ?? null,
    createCardUrl: providerShowcaseNewCardUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

/**
 * A vitrin purchase whose *payment* failed or was cancelled.
 *
 * `paymentFailureCode` is selected for one comparison and never returned: it is
 * set only by the checkout-opening path, when no payment page ever opened, and
 * a purchase carrying one is refused here. The mock decline and an operator's
 * cancellation leave it null, and those are the two real failures.
 */
async function loadFailedShowcasePurchase(prisma: PrismaService, purchaseId: string) {
  const purchase = await prisma.packagePurchase.findUnique({
    where: { id: purchaseId },
    select: {
      id: true,
      kind: true,
      providerId: true,
      status: true,
      packageNameSnapshot: true,
      priceAmountSnapshot: true,
      currencySnapshot: true,
      failedAt: true,
      cancelledAt: true,
      paymentFailureCode: true,
    },
  });

  if (!purchase || purchase.kind !== PackagePurchaseKind.SHOWCASE_PACKAGE) {
    return null;
  }

  const failed =
    purchase.status === PackagePurchaseStatus.FAILED && purchase.paymentFailureCode === null;
  const cancelled = purchase.status === PackagePurchaseStatus.CANCELLED;

  if (!failed && !cancelled) {
    return null;
  }

  const { paymentFailureCode: _code, ...rest } = purchase;
  return { ...rest, attemptedAt: purchase.failedAt ?? purchase.cancelledAt ?? null };
}

type FailedShowcasePurchaseSource = NonNullable<
  Awaited<ReturnType<typeof loadFailedShowcasePurchase>>
>;

function showcasePaymentFailedData(
  provider: ShowcaseProviderSource,
  purchase: FailedShowcasePurchaseSource,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    packageName: purchase.packageNameSnapshot,
    priceAmountMinor: String(purchase.priceAmountSnapshot),
    currency: purchase.currencySnapshot,
    attemptedAt: purchase.attemptedAt?.toISOString() ?? null,
    packagesUrl: providerShowcasePackagesUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

/** An APPROVED version and the card it belongs to. Nothing else qualifies. */
async function loadApprovedShowcaseVersion(prisma: PrismaService, versionId: string) {
  const version = await prisma.showcaseCardVersion.findUnique({
    where: { id: versionId },
    select: {
      id: true,
      title: true,
      reviewStatus: true,
      publishedAt: true,
      card: { select: { id: true, providerId: true } },
    },
  });

  return version && version.reviewStatus === ShowcaseVersionReview.APPROVED ? version : null;
}

type ApprovedShowcaseVersionSource = NonNullable<
  Awaited<ReturnType<typeof loadApprovedShowcaseVersion>>
>;

/** The run publishing this exact version right now, if there is one. */
async function loadActivePlacementForVersion(prisma: PrismaService, versionId: string) {
  const placement = await prisma.showcasePlacement.findFirst({
    where: { pinnedVersionId: versionId, status: ShowcasePlacementStatus.ACTIVE },
    orderBy: { startAt: 'desc' },
    select: { id: true },
  });

  return placement ? loadShowcasePlacement(prisma, placement.id) : null;
}

function showcaseCardApprovedLiveData(
  provider: ShowcaseProviderSource,
  version: ApprovedShowcaseVersionSource,
  placement: ShowcasePlacementSource,
) {
  // A run that started before this version was approved is one the approval
  // re-pinned: the provider is reading about an edit, not a launch.
  const revision =
    version.publishedAt !== null && placement.startAt.getTime() < version.publishedAt.getTime();

  return {
    fullName: provider.contactName ?? provider.businessName,
    cardTitle: version.title,
    packageName: placement.packageNameSnapshot,
    areaSummary: showcaseAreaSummary(placement),
    startAt: placement.startAt.toISOString(),
    endAt: placement.endAt.toISOString(),
    revision: revision ? 'true' : 'false',
    cardUrl: providerShowcaseCardUrl(provider.id, version.card.id),
    accountUrl: providerAccountUrl(),
  };
}

function showcaseCardApprovedData(
  provider: ShowcaseProviderSource,
  version: ApprovedShowcaseVersionSource,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    cardTitle: version.title,
    approvedAt: version.publishedAt?.toISOString() ?? null,
    showcaseUrl: providerShowcaseUrl(provider.id),
    accountUrl: providerAccountUrl(),
  };
}

/**
 * A REJECTED version that was a revision of approved text — the card has a
 * live version older than it. Nothing else qualifies: a refused first version
 * is not this message's business. The review's note is not selected.
 */
async function loadRejectedShowcaseRevision(prisma: PrismaService, versionId: string) {
  const version = await prisma.showcaseCardVersion.findUnique({
    where: { id: versionId },
    select: {
      id: true,
      versionNumber: true,
      reviewStatus: true,
      review: { select: { decision: true, createdAt: true } },
      card: {
        select: {
          id: true,
          providerId: true,
          liveVersion: { select: { versionNumber: true, title: true } },
        },
      },
    },
  });

  if (
    !version ||
    version.reviewStatus !== ShowcaseVersionReview.REJECTED ||
    version.review?.decision !== ShowcaseVersionReview.REJECTED ||
    !version.card.liveVersion ||
    version.card.liveVersion.versionNumber >= version.versionNumber
  ) {
    return null;
  }

  return { ...version, card: { ...version.card, liveVersion: version.card.liveVersion } };
}

function showcaseRevisionRejectedData(
  provider: ShowcaseProviderSource,
  version: NonNullable<Awaited<ReturnType<typeof loadRejectedShowcaseRevision>>>,
) {
  return {
    fullName: provider.contactName ?? provider.businessName,
    // The card as the provider knows it — the approved text still in force.
    cardTitle: version.card.liveVersion.title,
    rejectedAt: version.review?.createdAt.toISOString() ?? null,
    cardUrl: providerShowcaseCardUrl(provider.id, version.card.id),
    accountUrl: providerAccountUrl(),
  };
}

/**
 * Everything a vitrin notification needs, and nothing it does not.
 *
 * `customerPhone` is deliberately absent even though both messages are about a
 * customer's request: the provider's copy renders no contact detail, and a
 * projection that carried one would be one template edit away from putting it
 * in an inbox before the reveal.
 */
function loadShowcaseLead(prisma: PrismaService, leadId: string) {
  return prisma.showcaseLead.findUnique({
    where: { id: leadId },
    select: {
      id: true,
      status: true,
      providerId: true,
      requestId: true,
      urgencyBucket: true,
      slaHoursSnapshot: true,
      slaDueAt: true,
      request: {
        select: {
          requestNumber: true,
          customerId: true,
          customerName: true,
          customerEmail: true,
          city: true,
          district: true,
          neighborhood: true,
          category: { select: { name: true } },
        },
      },
    },
  });
}
