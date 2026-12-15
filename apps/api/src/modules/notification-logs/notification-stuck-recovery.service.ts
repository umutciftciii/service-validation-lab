import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { NotificationStatus, Prisma } from '@prisma/client';
import { readNotificationStuckRecoveryCron } from '../../common/scheduler-cron';
import { PrismaService } from '../../prisma/prisma.service';
import { SAFE_IDEMPOTENCY_WINDOW_MS } from '../notifications/notification-dispatcher.service';
import { codeLeavesDeliveryUncertain, type NotificationErrorCode } from '../notifications/notification-errors';
import { INTENT_CLAIM_LEASE_MS, MAX_INTENT_ATTEMPTS } from '../notifications/notification-intents';
import { OUTBOX_TEMPLATES } from '../notifications/outbox-families';
import { SchedulerRunRegistry } from '../operations-settings/scheduler-run-registry.service';
import { stuckAttemptWhere } from './notification-backlog';

/** Rows one run settles at most; the next run continues. */
export const STUCK_RECOVERY_BATCH = 500;

export type StuckRecoveryResult = {
  /** Settled as certainly not sent: the attempt never reached the gate. */
  notSubmitted: number;
  /** Settled as uncertain: the attempt passed the gate, no outcome followed. */
  abandoned: number;
  /** Outbox rows past the safe window: settled, never re-claimed. */
  windowExpired: number;
  /** Rows another owner took between the read and the settle. */
  skipped: number;
};

type Candidate = {
  id: string;
  lastAttemptAt: Date | null;
  firstSubmittedAt: Date | null;
  attemptCount: number;
  template: string;
};

/**
 * G11-A — settles notification rows whose attempt stopped mid-way.
 *
 * **It never sends anything.** It holds no transport — not NotificationPort,
 * not the dispatcher, not the mail composer — and only ever moves a PENDING
 * row to FAILED with the class that says what is known:
 *
 * | the row                                                    | becomes                      |
 * |------------------------------------------------------------|------------------------------|
 * | inline template, claim older than 15 min, gate never passed | `ATTEMPT_NOT_SUBMITTED`      |
 * | inline template, claim older than 15 min, gate passed       | `ATTEMPT_ABANDONED`          |
 * | outbox, lease run out, `MAX_INTENT_ATTEMPTS` claims used    | one of the two above         |
 * | outbox, lease run out, first submission past the window     | `IDEMPOTENCY_WINDOW_EXPIRED` |
 *
 * A row a sweep may still legitimately re-claim — an outbox intent never
 * claimed, or one inside its attempt budget and window — is left alone: the
 * sweep is its owner.
 *
 * **Every settle is one conditional update** that repeats what the read saw:
 * still PENDING, the same claim (`lastAttemptAt`), the same submission
 * evidence (`firstSubmittedAt`). A second instance of this job, an operator's
 * retry or a sweep's re-claim (both stamp a new `lastAttemptAt`), or a gate
 * that passed in between (it stamps `firstSubmittedAt`) all make it match
 * nothing, and the row is skipped rather than mis-settled.
 *
 * Always on, recorded in `SchedulerRun` like every other job, so the system
 * health screen and the scheduler alerts cover it.
 */
@Injectable()
export class NotificationStuckRecoveryService {
  private readonly logger = new Logger('NotificationStuckRecovery');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SchedulerRunRegistry) private readonly runs: SchedulerRunRegistry,
  ) {}

  @Cron(readNotificationStuckRecoveryCron(), { name: 'notification-stuck-recovery' })
  async tick() {
    await this.run();
  }

  async run(now: Date = new Date()): Promise<StuckRecoveryResult> {
    const run = await this.runs.start('notification-stuck-recovery');
    try {
      const result = await this.recover(now);
      await run.succeed(
        `notSubmitted=${result.notSubmitted} abandoned=${result.abandoned} ` +
          `windowExpired=${result.windowExpired} skipped=${result.skipped}`,
      );
      return result;
    } catch (error) {
      this.logger.error(
        `Stuck notification recovery failed (${error instanceof Error ? error.name : 'UnknownError'})`,
      );
      await run.fail(error);
      throw error;
    }
  }

  /** The work itself, without the run record. */
  async recover(now: Date = new Date()): Promise<StuckRecoveryResult> {
    const result: StuckRecoveryResult = { notSubmitted: 0, abandoned: 0, windowExpired: 0, skipped: 0 };
    const select = {
      id: true,
      lastAttemptAt: true,
      firstSubmittedAt: true,
      attemptCount: true,
      template: true,
    } satisfies Prisma.NotificationLogSelect;

    const inline = await this.prisma.notificationLog.findMany({
      where: stuckAttemptWhere(now),
      orderBy: [{ lastAttemptAt: 'asc' }, { id: 'asc' }],
      take: STUCK_RECOVERY_BATCH,
      select,
    });

    const leaseExpired = new Date(now.getTime() - INTENT_CLAIM_LEASE_MS);
    const windowClosed = new Date(now.getTime() - SAFE_IDEMPOTENCY_WINDOW_MS);
    const outbox = await this.prisma.notificationLog.findMany({
      where: {
        status: NotificationStatus.PENDING,
        template: { in: [...OUTBOX_TEMPLATES] },
        attemptCount: { gte: 1 },
        lastAttemptAt: { lt: leaseExpired },
        OR: [{ attemptCount: { gte: MAX_INTENT_ATTEMPTS } }, { firstSubmittedAt: { lte: windowClosed } }],
      },
      orderBy: [{ lastAttemptAt: 'asc' }, { id: 'asc' }],
      take: STUCK_RECOVERY_BATCH,
      select,
    });

    for (const row of inline) {
      await this.settle(row, row.firstSubmittedAt ? 'ATTEMPT_ABANDONED' : 'ATTEMPT_NOT_SUBMITTED', result);
    }

    for (const row of outbox) {
      const code: NotificationErrorCode =
        row.firstSubmittedAt && row.firstSubmittedAt <= windowClosed
          ? 'IDEMPOTENCY_WINDOW_EXPIRED'
          : row.firstSubmittedAt
            ? 'ATTEMPT_ABANDONED'
            : 'ATTEMPT_NOT_SUBMITTED';
      await this.settle(row, code, result);
    }

    const settled = result.notSubmitted + result.abandoned + result.windowExpired;
    if (settled > 0 || result.skipped > 0) {
      // Counts only: no row id, no template, no recipient.
      this.logger.warn(
        `Settled stuck notifications notSubmitted=${result.notSubmitted} abandoned=${result.abandoned} ` +
          `windowExpired=${result.windowExpired} skipped=${result.skipped}`,
      );
    }

    return result;
  }

  private async settle(row: Candidate, code: NotificationErrorCode, result: StuckRecoveryResult) {
    const settled = await this.prisma.notificationLog.updateMany({
      where: {
        id: row.id,
        status: NotificationStatus.PENDING,
        lastAttemptAt: row.lastAttemptAt,
        firstSubmittedAt: row.firstSubmittedAt,
        attemptCount: row.attemptCount,
      },
      data: {
        status: NotificationStatus.FAILED,
        failedAt: new Date(),
        errorCode: code,
        // Sticky uncertainty (see NotificationLog.deliveryUncertainSince).
        ...(codeLeavesDeliveryUncertain(code) ? { deliveryUncertainSince: new Date() } : {}),
      },
    });

    if (settled.count !== 1) {
      result.skipped += 1;
      return;
    }

    if (code === 'ATTEMPT_NOT_SUBMITTED') result.notSubmitted += 1;
    else if (code === 'ATTEMPT_ABANDONED') result.abandoned += 1;
    else result.windowExpired += 1;
  }
}
