import { NotificationStatus, Prisma } from '@prisma/client';
import { readRecordedJobCron } from '../../common/scheduler-cron';
import { INTENT_CLAIM_LEASE_MS } from '../notifications/notification-intents';
import { OUTBOX_FAMILIES, OUTBOX_TEMPLATES, type OutboxFamily } from '../notifications/outbox-families';
import { countMissedTicks, lastDueTick } from '../system-health/system-health.rules';

/**
 * G11-A. How long a PENDING row's attempt may go without an outcome before it
 * counts as stopped. The transport times out after at most 60 seconds, so a
 * live attempt is never this old.
 */
export const STUCK_ATTEMPT_AFTER_MS = 15 * 60 * 1000;

/**
 * Margin after an intent is written before a tick is expected to have taken
 * it: a sweep that was already reading when the intent committed did not see
 * it, and that is not a miss.
 */
const INTENT_SETTLE_MS = 60_000;

type Reader = Pick<Prisma.TransactionClient, 'notificationLog'>;

export type FamilyBacklog = {
  job: OutboxFamily['job'];
  /** Intents (and expired re-claims) a real tick of the job should have taken. */
  overdue: number;
  /** Ticks missed since the oldest of them was due, capped like the scheduler rule. */
  missedTicks: number;
  /** The templates involved — an enum, capped by the alert's own rule. */
  templates: string[];
};

/**
 * The outbox families whose intents are late, judged by each family's real
 * processing period: the sweeping job's own cron (G11-A §7).
 *
 * An intent is late when a tick of its job fell after it was written (plus a
 * settle margin) and past the tick grace, and it is still unclaimed — or when
 * its claim's lease ran out before such a tick and it is still PENDING. A
 * switched-off job still has ticks on paper, so its intents read as late:
 * nothing is going to send them, which is the point of the alert.
 */
export async function readOverdueIntents(prisma: Reader, now: Date): Promise<FamilyBacklog[]> {
  const result: FamilyBacklog[] = [];

  for (const family of OUTBOX_FAMILIES) {
    const cron = readRecordedJobCron(family.job);
    const due = lastDueTick(cron, now);
    if (!due) continue;

    const where: Prisma.NotificationLogWhereInput = {
      status: NotificationStatus.PENDING,
      template: { in: [...family.templates] },
      OR: [
        { attemptCount: 0, createdAt: { lt: new Date(due.getTime() - INTENT_SETTLE_MS) } },
        { attemptCount: { gte: 1 }, lastAttemptAt: { lt: new Date(due.getTime() - INTENT_CLAIM_LEASE_MS) } },
      ],
    };

    const [rows, oldestIntent, oldestClaim] = await Promise.all([
      prisma.notificationLog.groupBy({ by: ['template'], where, _count: { _all: true } }),
      prisma.notificationLog.findFirst({
        where: { ...where, OR: undefined, attemptCount: 0, createdAt: { lt: new Date(due.getTime() - INTENT_SETTLE_MS) } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      prisma.notificationLog.findFirst({
        where: {
          ...where,
          OR: undefined,
          attemptCount: { gte: 1 },
          lastAttemptAt: { lt: new Date(due.getTime() - INTENT_CLAIM_LEASE_MS) },
        },
        orderBy: { lastAttemptAt: 'asc' },
        select: { lastAttemptAt: true },
      }),
    ]);

    const overdue = rows.reduce((sum, row) => sum + row._count._all, 0);
    if (overdue === 0) continue;

    const candidates = [
      oldestIntent ? oldestIntent.createdAt.getTime() + INTENT_SETTLE_MS : null,
      oldestClaim?.lastAttemptAt ? oldestClaim.lastAttemptAt.getTime() + INTENT_CLAIM_LEASE_MS : null,
    ].filter((value): value is number => value !== null);
    // The three reads are separate statements: a sweep that claimed the rows
    // in between leaves nothing to date. Nothing is late any more, then.
    if (candidates.length === 0) continue;
    const oldestDue = new Date(Math.min(...candidates));

    result.push({
      job: family.job,
      overdue,
      missedTicks: Math.max(1, countMissedTicks(cron, oldestDue, now)),
      templates: rows.map((row) => row.template).sort(),
    });
  }

  return result;
}

/**
 * PENDING rows outside every outbox whose attempt stopped and that the
 * recovery job has not settled yet.
 */
export function stuckAttemptWhere(now: Date): Prisma.NotificationLogWhereInput {
  const before = new Date(now.getTime() - STUCK_ATTEMPT_AFTER_MS);
  return {
    status: NotificationStatus.PENDING,
    attemptCount: { gte: 1 },
    template: { notIn: [...OUTBOX_TEMPLATES] },
    // A row written before `lastAttemptAt` existed carries none: its age is
    // its creation.
    OR: [{ lastAttemptAt: { lt: before } }, { lastAttemptAt: null, createdAt: { lt: before } }],
  };
}
