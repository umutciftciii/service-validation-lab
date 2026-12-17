import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CreditTransactionType,
  MatchRoundStatus,
  OfferPackageType,
  OfferStatus,
  PackagePurchaseKind,
  PackagePurchaseStatus,
  Prisma,
  ServiceRequestStatus,
  ShowcasePlacementStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationDispatcher } from './notification-dispatcher.service';
import { deliverPendingIntents, intentRow } from './notification-intents';
import { recipientFor } from './request-audience';
import { TransactionalMailService } from './transactional-mail.service';

/**
 * MAIL-RELIABILITY-001 — the messages that tell somebody about a decision, a
 * credit or a payment, as durable intents.
 *
 * They used to be composed and sent after the business transaction had
 * committed, and the audit row was written by that send. A process that stopped
 * in between left an accepted offer or a settled payment that nobody was told
 * about, and no trace that a message had been owed. The intent is now written
 * inside the transaction that makes the message true, so one commits exactly
 * when the other does.
 *
 * After the commit the caller delivers its own intents with {@link
 * CriticalMailOutbox.deliverNow}; whatever did not go out is taken by the
 * `notification-delivery` job, which also repeats the failures that pass on
 * their own.
 *
 * The dedupe keys are the ones these messages have always had, so a transition
 * mailed by an earlier build is not mailed again.
 */
export const CRITICAL_MAIL_TEMPLATES = [
  'offer-received',
  'match-customer',
  'offer-accepted',
  'offer-not-selected',
  'job-completed-provider',
  'request-rejected',
  'credit-refunded',
  'package-purchase-confirmation',
  'showcase-placement-activated',
  'showcase-package-payment-succeeded',
  'showcase-package-payment-failed',
] as const;

type CriticalMailTemplate = (typeof CRITICAL_MAIL_TEMPLATES)[number];
type Tx = Pick<
  Prisma.TransactionClient,
  'notificationLog' | 'offer' | 'packagePurchase' | 'providerCreditTransaction' | 'providerProfile' | 'showcasePlacement'
>;

const providerRecipientSelect = {
  id: true,
  userId: true,
  email: true,
  user: { select: { email: true } },
} as const;

/** Writes the rows and hands back their keys, for `deliverNow` after the commit. */
async function writeIntents(tx: Tx, rows: Prisma.NotificationLogCreateManyInput[]): Promise<string[]> {
  if (rows.length === 0) return [];
  await tx.notificationLog.createMany({ data: rows, skipDuplicates: true });
  return rows.map((row) => row.dedupeKey as string);
}

function providerIntent(
  template: CriticalMailTemplate,
  dedupeKey: string,
  provider: Prisma.ProviderProfileGetPayload<{ select: typeof providerRecipientSelect }>,
  requestId: string | null,
): Prisma.NotificationLogCreateManyInput[] {
  const to = recipientFor(provider);
  return to
    ? [intentRow({ template, to, dedupeKey, requestId, userId: provider.userId, providerId: provider.id })]
    : [];
}

/** offer.created → the customer. */
export async function enqueueOfferReceived(tx: Tx, offerId: string): Promise<string[]> {
  const offer = await tx.offer.findUnique({
    where: { id: offerId },
    select: { id: true, requestId: true, request: { select: { customerId: true, customerEmail: true } } },
  });
  if (!offer?.request.customerEmail) return [];

  return writeIntents(tx, [
    intentRow({
      template: 'offer-received',
      to: offer.request.customerEmail,
      dedupeKey: `offer-received:${offer.id}`,
      requestId: offer.requestId,
      userId: offer.request.customerId,
      providerId: null,
    }),
  ]);
}

/** offer.accepted → both sides of the match. */
export async function enqueueMatchNotices(tx: Tx, offerId: string): Promise<string[]> {
  const offer = await tx.offer.findUnique({
    where: { id: offerId },
    select: {
      id: true,
      status: true,
      requestId: true,
      providerId: true,
      provider: { select: providerRecipientSelect },
      request: { select: { customerId: true, customerEmail: true } },
    },
  });
  if (!offer || offer.status !== OfferStatus.ACCEPTED) return [];

  return writeIntents(tx, [
    ...(offer.request.customerEmail
      ? [
          intentRow({
            template: 'match-customer',
            to: offer.request.customerEmail,
            dedupeKey: `match-customer:${offer.id}`,
            requestId: offer.requestId,
            userId: offer.request.customerId,
            providerId: offer.providerId,
          }),
        ]
      : []),
    ...providerIntent('offer-accepted', `offer-accepted:${offer.id}`, offer.provider, offer.requestId),
  ]);
}

/**
 * offer.rejected → the providers not chosen.
 *
 * The status is read here rather than trusted from the caller: telling a
 * provider who withdrew their own offer that they "were not selected" is the
 * one mistake this message must not make.
 */
export async function enqueueOfferNotSelected(tx: Tx, offerIds: readonly string[]): Promise<string[]> {
  if (offerIds.length === 0) return [];
  const offers = await tx.offer.findMany({
    where: { id: { in: [...offerIds] }, status: OfferStatus.REJECTED },
    orderBy: { id: 'asc' },
    select: { id: true, requestId: true, provider: { select: providerRecipientSelect } },
  });
  return writeIntents(
    tx,
    offers.flatMap((offer) =>
      providerIntent('offer-not-selected', `offer-not-selected:${offer.id}`, offer.provider, offer.requestId),
    ),
  );
}

/**
 * request.completed → the provider whose offer won the round that completed
 * (H-05). Read after the round has moved, inside the same transaction; one
 * offer wins one round, so the key needs nothing else.
 */
export async function enqueueJobCompleted(
  tx: Tx & Pick<Prisma.TransactionClient, 'serviceRequestMatchRound'>,
  roundId: string,
): Promise<string[]> {
  const round = await tx.serviceRequestMatchRound.findUnique({
    where: { id: roundId },
    select: {
      status: true,
      requestId: true,
      matchedOffer: { select: { id: true, provider: { select: providerRecipientSelect } } },
    },
  });
  if (round?.status !== MatchRoundStatus.COMPLETED || !round.matchedOffer) return [];

  return writeIntents(
    tx,
    providerIntent(
      'job-completed-provider',
      `job-completed-provider:${round.matchedOffer.id}`,
      round.matchedOffer.provider,
      round.requestId,
    ),
  );
}

/**
 * request.rejected → the customer (M-02), for a refusal made on the moderation
 * screen. A report's removal has its own message, `request-removed`.
 * `moderatedAt` is in the key, so a request refused again later is told again.
 */
export async function enqueueRequestRejected(
  tx: Tx & Pick<Prisma.TransactionClient, 'serviceRequest'>,
  requestId: string,
  rejectedAt: Date,
): Promise<string[]> {
  const request = await tx.serviceRequest.findUnique({
    where: { id: requestId },
    select: { status: true, customerId: true, customerEmail: true },
  });
  const to = request?.customerEmail?.trim();
  if (request?.status !== ServiceRequestStatus.REJECTED || !to) return [];

  return writeIntents(tx, [
    intentRow({
      template: 'request-rejected',
      to,
      dedupeKey: `request-rejected:${requestId}:${rejectedAt.toISOString()}`,
      requestId,
      userId: request.customerId,
      providerId: null,
    }),
  ]);
}

/** credit.refunded → the provider. `offerId` is the offer the credit was spent on. */
export async function enqueueCreditRefunded(
  tx: Tx,
  refundTransactionId: string,
  requestId: string | null,
): Promise<string[]> {
  const transaction = await tx.providerCreditTransaction.findUnique({
    where: { id: refundTransactionId },
    select: { id: true, type: true, providerId: true },
  });
  if (transaction?.type !== CreditTransactionType.OFFER_REFUND) return [];

  const provider = await tx.providerProfile.findUnique({
    where: { id: transaction.providerId },
    select: providerRecipientSelect,
  });
  return provider
    ? writeIntents(tx, providerIntent('credit-refunded', `credit-refunded:${transaction.id}`, provider, requestId))
    : [];
}

/**
 * What a purchase that has just changed state owes its provider: exactly one of
 * the credit receipt, the vitrin right, the placement on the air, or the
 * payment that did not complete — or nothing.
 *
 * - A period package moves no balance and has no receipt here.
 * - A purchase that failed before a payment page opened (`paymentFailureCode`)
 *   is this deployment's problem, not a failed payment.
 * - An expired checkout simply lapsed and gets no message.
 */
export async function enqueuePurchaseNotice(tx: Tx, purchaseId: string): Promise<string[]> {
  const purchase = await tx.packagePurchase.findUnique({
    where: { id: purchaseId },
    select: {
      id: true,
      kind: true,
      status: true,
      paymentFailureCode: true,
      creditTransactionId: true,
      package: { select: { type: true } },
      showcaseEntitlement: { select: { id: true } },
      provider: { select: providerRecipientSelect },
    },
  });
  if (!purchase) return [];

  const owed = async (): Promise<[CriticalMailTemplate, string] | null> => {
    if (purchase.kind !== PackagePurchaseKind.SHOWCASE_PACKAGE) {
      return purchase.status === PackagePurchaseStatus.PAID &&
        purchase.package?.type === OfferPackageType.ONE_TIME_CREDITS &&
        purchase.creditTransactionId
        ? ['package-purchase-confirmation', `package-purchase:${purchase.id}`]
        : null;
    }

    if (purchase.status === PackagePurchaseStatus.PAID) {
      const placement = await tx.showcasePlacement.findUnique({
        where: { purchaseId: purchase.id },
        select: { id: true, status: true },
      });
      if (placement) {
        return placement.status === ShowcasePlacementStatus.ACTIVE
          ? ['showcase-placement-activated', `showcase-placement-activated:${placement.id}`]
          : null;
      }
      return purchase.showcaseEntitlement
        ? ['showcase-package-payment-succeeded', `showcase-package-payment-succeeded:${purchase.id}`]
        : null;
    }

    const failed = purchase.status === PackagePurchaseStatus.FAILED && purchase.paymentFailureCode === null;
    return failed || purchase.status === PackagePurchaseStatus.CANCELLED
      ? ['showcase-package-payment-failed', `showcase-package-payment-failed:${purchase.id}`]
      : null;
  };

  const notice = await owed();
  return notice ? writeIntents(tx, providerIntent(notice[0], notice[1], purchase.provider, null)) : [];
}

/** The placement is live, when no purchase of this transaction put it there. */
export async function enqueuePlacementActivated(tx: Tx, placementId: string): Promise<string[]> {
  const placement = await tx.showcasePlacement.findUnique({
    where: { id: placementId },
    select: { id: true, status: true, provider: { select: providerRecipientSelect } },
  });
  return placement?.status === ShowcasePlacementStatus.ACTIVE
    ? writeIntents(
        tx,
        providerIntent(
          'showcase-placement-activated',
          `showcase-placement-activated:${placement.id}`,
          placement.provider,
          null,
        ),
      )
    : [];
}

@Injectable()
export class CriticalMailOutbox {
  private readonly logger = new Logger(CriticalMailOutbox.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
    @Inject(TransactionalMailService) private readonly mail: TransactionalMailService,
  ) {}

  /**
   * Sends the intents a transaction has just committed, by key. Never throws:
   * the work they report is done, and an intent this call could not send is
   * still owed and taken by the `notification-delivery` job.
   */
  async deliverNow(dedupeKeys: readonly string[]): Promise<void> {
    if (dedupeKeys.length === 0) return;
    try {
      await deliverPendingIntents({
        prisma: this.prisma,
        dispatcher: this.dispatcher,
        mail: this.mail,
        logger: this.logger,
        templates: CRITICAL_MAIL_TEMPLATES,
        dedupeKeys,
        limit: dedupeKeys.length,
        label: 'Critical mail',
      });
    } catch (error) {
      this.logger.error(
        `Critical mail delivery stopped (${error instanceof Error ? error.name : 'UnknownError'}); the job will continue`,
      );
    }
  }
}
