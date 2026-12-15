import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  NotificationChannel,
  NotificationStatus,
  OpsAlertChannel,
  OpsAlertDeliveryStatus,
  OpsAlertEmailRouting,
  OpsAlertNoticeKind,
  OpsAlertRecipientStatus,
  OpsAlertSeverity,
  OpsAlertSource,
  OpsAlertState,
  Prisma,
} from '@prisma/client';
import { readOpsAlertCron } from '../../common/scheduler-cron';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationErrorCode, normalizeStoredErrorCode } from '../notifications/notification-errors';
import { SystemHealthService } from '../system-health/system-health.service';
import { getAdminAppBaseUrl } from '../users/admin-invite.constants';
import { OpsAlertConfig, readOpsAlertConfigSafely } from './ops-alert.config';
import { OpsAlertDeliveryWorker } from './ops-alert-delivery.worker';
import { readOverdueIntents } from '../notification-logs/notification-backlog';
import {
  EMAIL_CURSOR_SETTLE_MS,
  EMAIL_FAILURE_LOOKBACK_MS,
  EMAIL_INITIAL_LOOKBACK_MS,
  EMAIL_RECOVERY_QUIET_MS,
  OPS_ALERT_ADVISORY_LOCK_KEY,
  OPS_ALERT_ENGINE_STATE_ID,
  OpsAlertCondition,
  OpsAlertResolution,
  alertFingerprint,
  emailRecovered,
  emailSeverity,
  intentsOverdueSeverity,
  isAlertableEmailCode,
  mergeTemplates,
  newAlertRef,
  noticeTargets,
  reminderDue,
  schedulerDecision,
  snapshotNotice,
  systemHealthUrl,
  type NoticeAlert,
  type NoticeRecipient,
  type NoticeTarget,
} from './ops-alert.rules';
import { OPS_ALERT_ROUTING_ID } from './ops-alert-recipient.constants';

type Tx = Prisma.TransactionClient;

type OpenAlert = {
  id: string;
  ref: string;
  firstSeenAt: Date;
  fingerprint: string;
  source: OpsAlertSource;
  subjectKey: string;
  condition: string;
  severity: OpsAlertSeverity;
  lastSeenAt: Date;
  lastNotifiedAt: Date;
  occurrenceCount: number;
  reminderCount: number;
  detail: Prisma.JsonValue;
};

const openAlertSelect = {
  id: true,
  ref: true,
  firstSeenAt: true,
  fingerprint: true,
  source: true,
  subjectKey: true,
  condition: true,
  severity: true,
  lastSeenAt: true,
  lastNotifiedAt: true,
  occurrenceCount: true,
  reminderCount: true,
  detail: true,
} as const;

/** One problem as the evaluator saw it on this tick. */
type Observation = {
  source: OpsAlertSource;
  subjectKey: string;
  condition: OpsAlertCondition;
  severity: (occurrences: number) => OpsAlertSeverity;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /**
   * How this tick changes the count. `key`: one occurrence per distinct key
   * (a failed run); `add`: n new occurrences (failed e-mails since the
   * cursor); `atLeast`: a level (missed ticks).
   */
  occurrence: { key: string } | { add: number } | { atLeast: number };
  detail: Record<string, unknown>;
};

export type EvaluationOutcome = 'EVALUATED' | 'BUSY' | 'FAILED';

/**
 * OBS-ALERT-001 — the operations alert evaluator.
 *
 * Every {@link readOpsAlertCron} tick (five minutes) it reads two things and
 * nothing else:
 *
 * - **Scheduled jobs**, through the system health screen's own reader and
 *   rules (`SystemHealthService.readSchedulerFacts` → evaluateSchedulerJob):
 *   a failed last run, a run that never came (OVERDUE, by the same missed-tick
 *   rule), and recovery. A switched-off job never alerts; a job that has not
 *   yet reached its first tick is not judged. Index probes per job.
 * - **Failed e-mails** since the last tick's cursor, grouped by error class,
 *   over `(status, createdAt)` bounded to a day — never a scan of the log.
 *
 * It then opens, updates, reminds and resolves alerts, and queues one
 * delivery per notice per channel — all in one transaction holding
 * `pg_try_advisory_xact_lock`, so a second evaluator (another instance, a
 * slow previous tick) finds the lock taken and does nothing. The partial
 * unique index on an OPEN fingerprint backs that up in the database itself.
 *
 * **Recipients (OBS-ALERT-002).** Right after the lock it reads the e-mail
 * routing mode, and in MANAGED the ACTIVE recipients with their preferences;
 * the whole evaluation routes by that one picture ({@link noticeTargets}). In
 * ENV_LEGACY nothing else is read and every notice routes exactly as in
 * OBS-ALERT-001. In MANAGED each e-mail notice becomes one row per recipient
 * whose preference takes it, bound to that recipient by `recipientId` from
 * the moment it is queued; a recovery goes only to recipients that have a
 * SENT/SENDING row on the alert and are still ACTIVE with recovery on.
 *
 * Restarts lose nothing: every alert, notice and the cursor are rows, and the
 * next tick continues from them.
 *
 * Its own failure is logged by class and written to the engine state row —
 * which the health screen reads — and never becomes an alert, a SchedulerRun
 * row or a NotificationLog row: there is no path from this engine's trouble
 * back into its inputs. Nothing it does touches the jobs or messages it
 * watches.
 */
@Injectable()
export class OpsAlertEvaluator {
  private readonly logger = new Logger('OpsAlertEvaluator');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SystemHealthService) private readonly health: SystemHealthService,
    @Inject(OpsAlertDeliveryWorker) private readonly delivery: OpsAlertDeliveryWorker,
  ) {}

  @Cron(readOpsAlertCron(), { name: 'ops-alert-evaluation' })
  async tick() {
    await this.evaluate();
  }

  /** One evaluation and one delivery pass. Never throws. */
  async evaluate(now: Date = new Date()): Promise<EvaluationOutcome> {
    const outcome = await this.evaluateOnly(now);
    if (outcome !== 'BUSY') {
      try {
        await this.delivery.deliverDue();
      } catch (error) {
        this.logger.error(`ops alert delivery pass failed (${errorType(error)})`);
      }
    }
    return outcome;
  }

  async evaluateOnly(now: Date = new Date()): Promise<EvaluationOutcome> {
    try {
      // One atomic statement: evaluators starting together on an empty table
      // must not race a read-then-insert into a unique violation.
      await this.prisma.$executeRaw`
        INSERT INTO "OpsAlertEngineState" ("id", "lastStartedAt", "updatedAt")
        VALUES (${OPS_ALERT_ENGINE_STATE_ID}, ${now}, ${now})
        ON CONFLICT ("id") DO UPDATE SET "lastStartedAt" = EXCLUDED."lastStartedAt", "updatedAt" = EXCLUDED."updatedAt"`;
      const { jobs } = await this.health.readSchedulerFacts(now);
      const config = readOpsAlertConfigSafely();

      return await this.prisma.$transaction(
        async (tx) => {
          const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
            SELECT pg_try_advisory_xact_lock(${OPS_ALERT_ADVISORY_LOCK_KEY}::bigint) AS "locked"`;
          if (!lock?.locked) return 'BUSY' as const;

          const routing = await readRouting(tx, config);
          const state = await tx.opsAlertEngineState.findUnique({
            where: { id: OPS_ALERT_ENGINE_STATE_ID },
            select: { emailCursor: true },
          });
          const open = new Map(
            (await tx.opsAlert.findMany({ where: { state: OpsAlertState.OPEN }, select: openAlertSelect })).map(
              (alert) => [alert.fingerprint, alert as OpenAlert],
            ),
          );

          await this.applySchedulers(tx, jobs, open, routing, now);
          const emailCursor = await this.applyEmail(tx, state?.emailCursor ?? null, open, routing, now);
          await this.applyOverdueIntents(tx, open, routing, now);

          await tx.opsAlertEngineState.update({
            where: { id: OPS_ALERT_ENGINE_STATE_ID },
            data: { lastSucceededAt: now, emailCursor },
          });
          return 'EVALUATED' as const;
        },
        { timeout: 20_000, maxWait: 5_000 },
      );
    } catch (error) {
      const type = errorType(error);
      this.logger.error(`ops alert evaluation failed (${type})`);
      try {
        await this.prisma.$executeRaw`
          INSERT INTO "OpsAlertEngineState" ("id", "lastFailedAt", "lastErrorType", "updatedAt")
          VALUES (${OPS_ALERT_ENGINE_STATE_ID}, ${now}, ${type}, ${now})
          ON CONFLICT ("id") DO UPDATE SET "lastFailedAt" = EXCLUDED."lastFailedAt",
            "lastErrorType" = EXCLUDED."lastErrorType", "updatedAt" = EXCLUDED."updatedAt"`;
      } catch {
        // The database is the likely cause; the log line above is the record.
      }
      return 'FAILED';
    }
  }

  // ---------------------------------------------------------------------------
  // Schedulers
  // ---------------------------------------------------------------------------

  private async applySchedulers(
    tx: Tx,
    jobs: Awaited<ReturnType<SystemHealthService['readSchedulerFacts']>>['jobs'],
    open: Map<string, OpenAlert>,
    routing: RoutingContext,
    now: Date,
  ) {
    for (const job of jobs) {
      const decision = schedulerDecision(job, now);
      const jobAlerts = [...open.values()].filter(
        (alert) => alert.source === OpsAlertSource.SCHEDULER && alert.subjectKey === job.key,
      );

      if (decision.kind === 'NEUTRAL') {
        if (decision.resolveOverdue) {
          for (const alert of jobAlerts.filter((candidate) => candidate.condition === 'OVERDUE')) {
            await this.resolve(tx, alert, 'RECOVERED', open, routing, now);
          }
        }
        continue;
      }
      if (decision.kind === 'RESOLVE') {
        for (const alert of jobAlerts) await this.resolve(tx, alert, decision.resolution, open, routing, now);
        continue;
      }

      // A different problem on the same job replaces the old one: the new
      // alert's OPENED says what is wrong now, and the old one closes quietly.
      for (const alert of jobAlerts.filter((candidate) => candidate.condition !== decision.condition)) {
        await this.resolve(tx, alert, 'SUPERSEDED', open, routing, now);
      }
      await this.observe(
        tx,
        {
          source: OpsAlertSource.SCHEDULER,
          subjectKey: job.key,
          condition: decision.condition,
          severity: () => decision.severity,
          firstSeenAt: decision.seenAt,
          lastSeenAt: decision.seenAt,
          occurrence:
            decision.condition === 'OVERDUE'
              ? { atLeast: Math.max(1, decision.detail.missedTicks ?? 1) }
              : { key: decision.occurrenceKey },
          detail: { ...decision.detail, occurrenceKey: decision.occurrenceKey },
        },
        open,
        routing,
        now,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // E-mail
  // ---------------------------------------------------------------------------

  /**
   * Reads e-mails that FAILED after the cursor (and up to a few seconds ago),
   * grouped by error class and template, then judges recovery for every open
   * e-mail alert. Returns the new cursor.
   */
  private async applyEmail(
    tx: Tx,
    cursor: Date | null,
    open: Map<string, OpenAlert>,
    routing: RoutingContext,
    now: Date,
  ): Promise<Date> {
    const since = cursor ?? new Date(now.getTime() - EMAIL_INITIAL_LOOKBACK_MS);
    const until = new Date(now.getTime() - EMAIL_CURSOR_SETTLE_MS);
    let nextCursor = since;

    if (until > since) {
      const rows = await tx.notificationLog.groupBy({
        by: ['errorCode', 'template'],
        where: {
          channel: NotificationChannel.EMAIL,
          status: NotificationStatus.FAILED,
          createdAt: { gte: new Date(now.getTime() - EMAIL_FAILURE_LOOKBACK_MS) },
          failedAt: { gt: since, lte: until },
        },
        _count: { _all: true },
        _min: { failedAt: true },
        _max: { failedAt: true },
      });

      const byCode = new Map<NotificationErrorCode, { count: number; first: Date; last: Date; templates: Set<string> }>();
      for (const row of rows) {
        const code = normalizeStoredErrorCode(row.errorCode) ?? 'UNKNOWN';
        if (!isAlertableEmailCode(code)) continue;
        const first = row._min.failedAt ?? until;
        const last = row._max.failedAt ?? until;
        const entry = byCode.get(code) ?? { count: 0, first, last, templates: new Set<string>() };
        entry.count += row._count._all;
        if (first < entry.first) entry.first = first;
        if (last > entry.last) entry.last = last;
        entry.templates.add(row.template);
        byCode.set(code, entry);
      }

      for (const [code, entry] of byCode) {
        await this.observe(
          tx,
          {
            source: OpsAlertSource.EMAIL,
            subjectKey: code,
            condition: 'SEND_FAILURES',
            severity: (occurrences) => emailSeverity(code, occurrences),
            firstSeenAt: entry.first,
            lastSeenAt: entry.last,
            occurrence: { add: entry.count },
            detail: { templates: [...entry.templates] },
          },
          open,
          routing,
          now,
        );
      }
      nextCursor = until;
    }

    for (const alert of [...open.values()].filter(
      // INTENTS_OVERDUE has its own recovery rule (applyOverdueIntents).
      (candidate) => candidate.source === OpsAlertSource.EMAIL && candidate.condition === 'SEND_FAILURES',
    )) {
      if (now.getTime() - alert.lastSeenAt.getTime() < EMAIL_RECOVERY_QUIET_MS) continue;
      // The evidence: a message that really left after the last failure.
      const sent = await tx.notificationLog.findFirst({
        where: {
          channel: NotificationChannel.EMAIL,
          status: NotificationStatus.SENT,
          createdAt: { gte: new Date(alert.lastSeenAt.getTime() - EMAIL_FAILURE_LOOKBACK_MS) },
          sentAt: { gt: alert.lastSeenAt },
        },
        select: { id: true },
      });
      if (emailRecovered(alert.lastSeenAt, now, sent !== null)) {
        await this.resolve(tx, alert, 'RECOVERED', open, routing, now);
      }
    }
    return nextCursor;
  }

  /**
   * G11-A. Outbox intents their sweeping job's real ticks should have taken
   * and did not — judged by that job's own cron, so a twice-a-day vitrin job
   * is not late after fifteen minutes. One alert per job; it resolves the tick
   * nothing is late any more.
   */
  private async applyOverdueIntents(tx: Tx, open: Map<string, OpenAlert>, routing: RoutingContext, now: Date) {
    const late = await readOverdueIntents(tx, now);
    const lateJobs = new Set<string>();

    for (const family of late) {
      lateJobs.add(family.job);
      await this.observe(
        tx,
        {
          source: OpsAlertSource.EMAIL,
          subjectKey: family.job,
          condition: 'INTENTS_OVERDUE',
          severity: () => intentsOverdueSeverity(family.missedTicks),
          firstSeenAt: now,
          lastSeenAt: now,
          occurrence: { atLeast: family.overdue },
          detail: { missedTicks: family.missedTicks, templates: family.templates },
        },
        open,
        routing,
        now,
      );
    }

    for (const alert of [...open.values()].filter(
      (candidate) => candidate.source === OpsAlertSource.EMAIL && candidate.condition === 'INTENTS_OVERDUE',
    )) {
      if (!lateJobs.has(alert.subjectKey)) {
        await this.resolve(tx, alert, 'RECOVERED', open, routing, now);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Transitions
  // ---------------------------------------------------------------------------

  /** Opens the alert for an observation, or carries it forward. */
  private async observe(tx: Tx, seen: Observation, open: Map<string, OpenAlert>, routing: RoutingContext, now: Date) {
    const fingerprint = alertFingerprint(seen.source, seen.subjectKey, seen.condition);
    const existing = open.get(fingerprint);

    if (!existing) {
      const occurrenceCount =
        'add' in seen.occurrence ? Math.max(1, seen.occurrence.add) : 'atLeast' in seen.occurrence ? seen.occurrence.atLeast : 1;
      const severity = seen.severity(occurrenceCount);
      const firstSeenAt = seen.firstSeenAt;
      const lastSeenAt = seen.lastSeenAt < firstSeenAt ? firstSeenAt : seen.lastSeenAt;
      const created = await tx.opsAlert.create({
        data: {
          ref: newAlertRef(),
          fingerprint,
          source: seen.source,
          subjectKey: seen.subjectKey,
          condition: seen.condition,
          severity,
          firstSeenAt,
          lastSeenAt,
          occurrenceCount,
          lastNotifiedAt: now,
          detail: safeDetail(seen.detail, null) as Prisma.InputJsonValue,
        },
        select: openAlertSelect,
      });
      open.set(fingerprint, created as OpenAlert);
      await this.queue(
        tx,
        toNoticeAlert(created as OpenAlert),
        OpsAlertNoticeKind.OPENED,
        0,
        noticeTargets(OpsAlertNoticeKind.OPENED, severity, { ...routing, told: NOBODY_TOLD }),
        now,
      );
      return;
    }

    const previousDetail = (existing.detail ?? {}) as Record<string, unknown>;
    let occurrenceCount = existing.occurrenceCount;
    let lastSeenAt = existing.lastSeenAt;
    if ('key' in seen.occurrence) {
      if (previousDetail.occurrenceKey !== seen.occurrence.key) {
        occurrenceCount += 1;
        if (seen.lastSeenAt > lastSeenAt) lastSeenAt = seen.lastSeenAt;
      }
    } else if ('add' in seen.occurrence) {
      occurrenceCount += seen.occurrence.add;
      if (seen.lastSeenAt > lastSeenAt) lastSeenAt = seen.lastSeenAt;
    } else {
      occurrenceCount = Math.max(occurrenceCount, seen.occurrence.atLeast);
      if (seen.lastSeenAt > lastSeenAt) lastSeenAt = seen.lastSeenAt;
    }

    // Severity only rises while an alert is open; a rise is news right away.
    const proposed = seen.severity(occurrenceCount);
    const severity =
      existing.severity === OpsAlertSeverity.CRITICAL || proposed === OpsAlertSeverity.CRITICAL
        ? OpsAlertSeverity.CRITICAL
        : OpsAlertSeverity.WARNING;
    const escalated = existing.severity === OpsAlertSeverity.WARNING && severity === OpsAlertSeverity.CRITICAL;
    const remind = escalated || reminderDue({ lastSeenAt, lastNotifiedAt: existing.lastNotifiedAt }, now);
    const reminderCount = remind ? existing.reminderCount + 1 : existing.reminderCount;
    const lastNotifiedAt = remind ? now : existing.lastNotifiedAt;

    const updated = await tx.opsAlert.update({
      where: { id: existing.id },
      data: {
        severity,
        lastSeenAt,
        occurrenceCount,
        reminderCount,
        lastNotifiedAt,
        detail: safeDetail(seen.detail, previousDetail) as Prisma.InputJsonValue,
      },
      select: openAlertSelect,
    });
    open.set(fingerprint, updated as OpenAlert);

    if (remind) {
      await this.queue(
        tx,
        toNoticeAlert(updated as OpenAlert),
        OpsAlertNoticeKind.REMINDER,
        reminderCount,
        noticeTargets(OpsAlertNoticeKind.REMINDER, severity, { ...routing, told: NOBODY_TOLD }),
        now,
      );
    }
  }

  /**
   * Closes an alert once. Notices that never went out are cancelled — a late
   * "new problem" about something already fixed is noise — and the RESOLVED
   * notice goes only to channels that were told (or are being told) about it.
   * A SUPERSEDED alert sends nothing: its successor's OPENED is the news.
   */
  private async resolve(
    tx: Tx,
    alert: OpenAlert,
    resolution: OpsAlertResolution,
    open: Map<string, OpenAlert>,
    routing: RoutingContext,
    now: Date,
  ) {
    const closed = await tx.opsAlert.updateMany({
      where: { id: alert.id, state: OpsAlertState.OPEN },
      data: { state: OpsAlertState.RESOLVED, resolvedAt: now, resolution },
    });
    open.delete(alert.fingerprint);
    if (closed.count === 0) return;

    // Row locks: this update and a recipient delete's (shred, which holds only
    // the recipient lock, not ours) can touch the same delivery rows in
    // different orders. That is a rare 40P01 deadlock, not a hang: PostgreSQL
    // aborts one side. If it is this tick, the whole evaluation rolls back
    // (FAILED) and the next tick re-evaluates from scratch; if it is the
    // delete, the admin gets an error and nothing was changed.
    await tx.opsAlertDelivery.updateMany({
      where: {
        alertId: alert.id,
        status: { in: [OpsAlertDeliveryStatus.PENDING, OpsAlertDeliveryStatus.FAILED] },
      },
      data: { status: OpsAlertDeliveryStatus.CANCELLED, errorCode: 'ALERT_CLOSED' },
    });
    if (resolution === 'SUPERSEDED') return;

    // Who heard about it: Telegram, the legacy address, and managed
    // recipients by id. noticeTargets keeps only the recipients that are
    // still ACTIVE (routing.recipients) and want recovery notices.
    const toldRows = await tx.opsAlertDelivery.findMany({
      where: {
        alertId: alert.id,
        status: { in: [OpsAlertDeliveryStatus.SENT, OpsAlertDeliveryStatus.SENDING] },
      },
      select: { channel: true, recipientId: true },
      distinct: ['channel', 'recipientId'],
    });
    const told = {
      telegram: toldRows.some((row) => row.channel === OpsAlertChannel.TELEGRAM),
      legacyEmail: toldRows.some((row) => row.channel === OpsAlertChannel.EMAIL && row.recipientId === null),
      recipientIds: new Set(toldRows.flatMap((row) => (row.recipientId === null ? [] : [row.recipientId]))),
    };
    const targets = noticeTargets(OpsAlertNoticeKind.RESOLVED, alert.severity, { ...routing, told });
    await this.queue(tx, toNoticeAlert(alert, { resolvedAt: now, resolution }), OpsAlertNoticeKind.RESOLVED, 0, targets, now);
  }

  /**
   * One row per target — per channel, and per recipient for managed e-mail;
   * the two partial unique keys (legacy per channel, managed per recipient)
   * make a repeat a no-op. Each row freezes the notice content as the alert
   * is right now (OBS-ALERT-002), so a retry can never carry different
   * content, and a managed row carries its `recipientId` from birth: the
   * worker sends it to that recipient or to nobody.
   */
  private async queue(
    tx: Tx,
    alert: NoticeAlert & { id: string },
    kind: OpsAlertNoticeKind,
    sequence: number,
    targets: NoticeTarget[],
    now: Date,
  ) {
    if (targets.length === 0) return;
    const noticeSnapshot = snapshotNotice(kind, alert, systemHealthUrl(getAdminAppBaseUrl())) as unknown as Prisma.InputJsonValue;
    await tx.opsAlertDelivery.createMany({
      data: targets.map((target) => ({
        alertId: alert.id,
        kind,
        sequence,
        channel: target.channel === 'TELEGRAM' ? OpsAlertChannel.TELEGRAM : OpsAlertChannel.EMAIL,
        recipientId: target.channel === 'EMAIL' ? target.recipientId : null,
        nextAttemptAt: now,
        noticeSnapshot,
      })),
      skipDuplicates: true,
    });
  }
}

/** What one evaluation routes by, read once under the evaluator's lock. */
type RoutingContext = {
  config: OpsAlertConfig;
  routing: OpsAlertEmailRouting;
  /** ACTIVE managed recipients; not read in ENV_LEGACY, where none is consulted. */
  recipients: NoticeRecipient[];
};

const NOBODY_TOLD = { telegram: false, legacyEmail: false, recipientIds: new Set<string>() } as const;

/**
 * The routing mode and, in MANAGED, the ACTIVE recipients with their
 * preferences. Read inside the advisory-locked transaction, so a whole
 * evaluation routes by one picture — the cutover (A7) takes the same lock. A
 * missing routing row reads as ENV_LEGACY, the migration's own default.
 */
async function readRouting(tx: Tx, config: OpsAlertConfig): Promise<RoutingContext> {
  const settings = await tx.opsAlertRoutingSettings.findUnique({
    where: { id: OPS_ALERT_ROUTING_ID },
    select: { emailRouting: true },
  });
  const routing = settings?.emailRouting ?? OpsAlertEmailRouting.ENV_LEGACY;
  if (routing !== OpsAlertEmailRouting.MANAGED) return { config, routing, recipients: [] };
  const recipients = await tx.opsAlertRecipient.findMany({
    where: { status: OpsAlertRecipientStatus.ACTIVE, channel: OpsAlertChannel.EMAIL },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, notifyWarning: true, notifyCritical: true, notifyRecovery: true },
  });
  return { config, routing, recipients };
}

function toNoticeAlert(
  alert: OpenAlert,
  closed: { resolvedAt: Date; resolution: string } | null = null,
): NoticeAlert & { id: string } {
  return {
    id: alert.id,
    ref: alert.ref,
    source: alert.source,
    subjectKey: alert.subjectKey,
    condition: alert.condition,
    severity: alert.severity,
    firstSeenAt: alert.firstSeenAt,
    lastSeenAt: alert.lastSeenAt,
    occurrenceCount: alert.occurrenceCount,
    resolvedAt: closed?.resolvedAt ?? null,
    resolution: closed?.resolution ?? null,
    detail: alert.detail,
  };
}

/**
 * The allow-listed facts an alert keeps. Anything else an observation carries
 * is dropped here, so a future caller cannot widen what the table holds by
 * accident.
 */
function safeDetail(next: Record<string, unknown>, previous: Record<string, unknown> | null): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  if (typeof next.reason === 'string') detail.reason = next.reason;
  if (typeof next.missedTicks === 'number') detail.missedTicks = next.missedTicks;
  if (typeof next.occurrenceKey === 'string') detail.occurrenceKey = next.occurrenceKey.slice(0, 80);
  if (Array.isArray(next.templates)) {
    detail.templates = mergeTemplates(previous?.templates, next.templates.filter((value): value is string => typeof value === 'string'));
  }
  return detail;
}

function errorType(error: unknown): string {
  const name = error instanceof Error && error.name ? error.name : 'UnknownError';
  return (name.startsWith('PrismaClient') ? 'DATABASE_ERROR' : 'APPLICATION_ERROR');
}
