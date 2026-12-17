import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { NotificationChannel, NotificationStatus, Prisma } from '@prisma/client';
import { readNotificationDeliveryCron } from '../../common/scheduler-cron';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationDispatcher } from '../notifications/notification-dispatcher.service';
import { deliveryCertainty, type NotificationErrorCode } from '../notifications/notification-errors';
import { deliverPendingIntents, refusalCounter } from '../notifications/notification-intents';
import { OUTBOX_TEMPLATES } from '../notifications/outbox-families';
import { UnreadMessageNotices } from '../notifications/unread-message-notice.service';
import { TransactionalMailService } from '../notifications/transactional-mail.service';
import { SchedulerRunRegistry } from '../operations-settings/scheduler-run-registry.service';
import { resendClaimedRow } from './notification-resend';
import { notificationRetryEligibility, RETRYABLE_TRANSACTIONAL_TEMPLATES } from './notification-retry.rules';

/**
 * How long after attempt N fails attempt N + 1 may run. Close together first,
 * for a blip; then far enough apart to outlast an outage or a daily quota. The
 * last one is a little over 22 hours after the first failure, inside the
 * 23-hour window a repeat of an uncertain attempt is safe in.
 */
export const AUTO_RETRY_DELAYS_MS = [5, 15, 60, 3 * 60, 6 * 60, 12 * 60].map((minutes) => minutes * 60_000);

/** A row older than this is an operator's: news a day late is their decision. */
export const AUTO_RETRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The failures worth repeating unasked: the provider was busy, down or out of
 * reach, or our own process stopped. A refused address, missing company
 * settings or a source that went away fail the same way every time.
 */
export const AUTO_RETRY_ERROR_CODES: readonly NotificationErrorCode[] = [
  'RATE_LIMITED',
  'TRANSPORT_UNAVAILABLE',
  'PROVIDER_ERROR',
  'TIMEOUT',
  'IDEMPOTENCY_IN_PROGRESS',
  'ATTEMPT_NOT_SUBMITTED',
  'ATTEMPT_ABANDONED',
];

const SWEEP_LIMIT = 200;
const RETRY_LIMIT = 100;

/** Between two sends, well under the provider's ten requests a second. */
const PACE_MS = 200;

export type NotificationDeliveryResult = {
  /** Owed intents this run sent, and the ones it could not. */
  sent: number;
  failed: number;
  /** Failed rows this run repeated, and how many of those went out. */
  retried: number;
  recovered: number;
  /** The provider was refusing everybody; the rest waits for the next run. */
  halted: boolean;
};

/**
 * MAIL-RELIABILITY-001 — the always-on job that gets a message out when the
 * first try did not.
 *
 * 0. **Unread messages** (N-01). Writes the notices that have come due, so the
 *    sweep below sends them in the same run.
 * 1. **Owed intents.** Every outbox's un-sent rows: what a process that
 *    stopped after a commit, or a provider that refused the sweep, left owed.
 *    The claim is the outboxes' own, so running beside them sends nothing twice.
 * 2. **Failures that pass on their own**, repeated on the schedule above and
 *    under exactly the rules an operator's retry obeys: the row must be
 *    eligible, the claim repeats what eligibility read, the message is rebuilt
 *    from live data for the same recipient, and an attempt that may have been
 *    accepted is only repeated byte-identically under its own idempotency key
 *    (the dispatcher's pre-send gate decides, not this job).
 *
 * A message nothing can rebuild — a single-use link or code, a template without
 * a composer — is not repeated here; the dispatcher does that on the spot.
 *
 * When the provider refuses everybody the run stops: each message keeps its
 * attempts for a time they can succeed.
 */
@Injectable()
export class NotificationDeliveryService {
  private readonly logger = new Logger('NotificationDelivery');
  private running: Promise<NotificationDeliveryResult> | null = null;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
    @Inject(TransactionalMailService) private readonly mail: TransactionalMailService,
    @Inject(SchedulerRunRegistry) private readonly runs: SchedulerRunRegistry,
    @Inject(UnreadMessageNotices) private readonly unreadMessages: UnreadMessageNotices,
  ) {}

  /** A run that outlasts its interval is left to finish; the next tick continues. */
  @Cron(readNotificationDeliveryCron(), { name: 'notification-delivery' })
  async tick() {
    if (this.running) return;
    this.running = this.run({ paceMs: PACE_MS }).finally(() => {
      this.running = null;
    });
    await this.running.catch(() => undefined);
  }

  async run(options: { now?: Date; paceMs?: number } = {}): Promise<NotificationDeliveryResult> {
    const run = await this.runs.start('notification-delivery');
    try {
      const result = await this.deliver(options);
      await run.succeed(
        `sent=${result.sent} failed=${result.failed} retried=${result.retried} ` +
          `recovered=${result.recovered} halted=${result.halted}`,
      );
      return result;
    } catch (error) {
      this.logger.error(`Notification delivery failed (${error instanceof Error ? error.name : 'UnknownError'})`);
      await run.fail(error);
      throw error;
    }
  }

  private async deliver({ now = new Date(), paceMs = 0 }: { now?: Date; paceMs?: number }) {
    const { prisma, dispatcher, mail, logger } = this;
    // A failure to look for unread messages must not hold back the mail that
    // is already owed; the next run looks again.
    await this.unreadMessages.enqueueDue(now).catch((error: unknown) => {
      logger.error(`Unread message scan failed (${error instanceof Error ? error.name : 'UnknownError'})`);
    });
    const sweep = await deliverPendingIntents({
      prisma,
      dispatcher,
      mail,
      logger,
      templates: OUTBOX_TEMPLATES,
      limit: SWEEP_LIMIT,
      paceMs,
      label: 'Delivery job',
    });
    const result: NotificationDeliveryResult = {
      sent: sweep.sent,
      failed: sweep.failed + sweep.unavailable,
      retried: 0,
      recovered: 0,
      halted: sweep.halted ?? false,
    };
    if (result.halted) return result;

    const candidates = await prisma.notificationLog.findMany({
      where: autoRetryWhere(now),
      orderBy: [{ failedAt: 'asc' }, { id: 'asc' }],
      take: RETRY_LIMIT,
      select: {
        id: true,
        channel: true,
        status: true,
        template: true,
        dedupeKey: true,
        maskedRecipient: true,
        errorCode: true,
        attemptCount: true,
        firstSubmittedAt: true,
        payloadDigest: true,
        deliveryUncertainSince: true,
      },
    });

    const providerRefuses = refusalCounter();
    for (const row of candidates) {
      if (!notificationRetryEligibility(row, now).retryable) continue;

      const claimedAt = new Date();
      const claim = await prisma.notificationLog.updateMany({
        where: {
          id: row.id,
          status: NotificationStatus.FAILED,
          errorCode: row.errorCode,
          attemptCount: row.attemptCount,
        },
        data: {
          status: NotificationStatus.PENDING,
          attemptCount: { increment: 1 },
          lastAttemptAt: claimedAt,
          errorCode: null,
          failedAt: null,
        },
      });
      if (claim.count !== 1) continue;

      result.retried += 1;
      const errorCode = await resendClaimedRow({ prisma, dispatcher, mail, logger }, row, {
        claimedAt,
        prior: deliveryCertainty(row) === 'NOT_SENT' ? 'NOT_SENT' : 'UNCERTAIN',
      });
      if (errorCode === null) result.recovered += 1;

      if (providerRefuses(errorCode)) {
        result.halted = true;
        break;
      }
      if (paceMs > 0) await new Promise((resolve) => setTimeout(resolve, paceMs));
    }

    if (result.retried > 0) {
      logger.log(`Repeated failed notifications retried=${result.retried} recovered=${result.recovered}`);
    }
    return result;
  }
}

/** The failed rows whose next attempt is due. Eligibility is judged per row after this. */
function autoRetryWhere(now: Date): Prisma.NotificationLogWhereInput {
  return {
    channel: NotificationChannel.EMAIL,
    status: NotificationStatus.FAILED,
    template: { in: [...RETRYABLE_TRANSACTIONAL_TEMPLATES] },
    dedupeKey: { not: null },
    errorCode: { in: [...AUTO_RETRY_ERROR_CODES] },
    createdAt: { gt: new Date(now.getTime() - AUTO_RETRY_MAX_AGE_MS) },
    OR: AUTO_RETRY_DELAYS_MS.map((delay, index) => ({
      attemptCount: index + 1,
      failedAt: { lte: new Date(now.getTime() - delay) },
    })),
  };
}
