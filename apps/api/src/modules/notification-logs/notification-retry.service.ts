import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { NotificationRetryAuditPhase, NotificationStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import {
  AUDIT_ORDER,
  type AdminAuditEntry,
  type AdminAuditPage,
  auditPage,
  auditPaging,
  type AuditPageQueryDto,
  toAuditActor,
} from '../../common/admin-audit';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../auth/auth.types';
import { staffActorSelect } from '../auth/embedded-permissions';
import { maskEmail } from '../notifications/mask';
import { NotificationDispatcher } from '../notifications/notification-dispatcher.service';
import { deliveryCertainty, normalizeStoredErrorCode } from '../notifications/notification-errors';
import { TransactionalMailService } from '../notifications/transactional-mail.service';
import {
  notificationLogSelect,
  toSafeNotificationLog,
  type SafeNotificationLog,
} from './notification-log.projection';
import {
  NOTIFICATION_RETRY_BLOCK_LABELS,
  notificationRetryEligibility,
} from './notification-retry.rules';

/**
 * The manual re-send of one failed transactional e-mail.
 *
 * Every property this operation needs is a consequence of one decision: a retry
 * acts on an existing audit row and creates no notification identity of its
 * own. There is no new log row, no new dedupeKey and no second entry in the
 * unique index — so "one message per real state transition" is as true after a
 * retry as before it, and the audit trail still has exactly one line per
 * message with the attempt count on it.
 *
 * What makes it safe, in the order it happens:
 *
 * 1. **Eligibility is decided from the row, not the request.** The endpoint
 *    takes a log id and an operator's reason, nothing else: no recipient, no
 *    template, no body. What may be re-sent is
 *    {@link notificationRetryEligibility}'s answer — including, since G11-A,
 *    what the failure says about delivery.
 * 2. **The attempt is claimed atomically, against the row as judged.** One
 *    conditional update that repeats the status, the error class and the
 *    attempt count that eligibility was decided on, so a double click, two
 *    operators, two API instances — or a row that changed class in between —
 *    produce exactly one send and the losers are told so.
 * 3. **The actor and the reason are recorded with the claim** (K1), in the same
 *    transaction: a claimed retry always has a REQUESTED audit row, and its
 *    outcome a COMPLETED one.
 * 4. **The payload is rebuilt server-side.** From live, authoritative domain
 *    data, through the same builders the first attempt used, with the same
 *    guards re-applied.
 * 5. **The rebuilt recipient must still mask to the recorded one**, and — for
 *    an attempt whose outcome is unknown — the dispatcher's pre-send gate only
 *    lets a byte-identical request through, inside the safe window.
 *
 * There is no queue and no scheduler behind this. It runs once, when an
 * operator asks.
 */
@Injectable()
export class NotificationRetryService {
  private readonly logger = new Logger('NotificationRetry');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
    @Inject(TransactionalMailService) private readonly mail: TransactionalMailService,
  ) {}

  async retryNotification(
    id: string,
    actor: Pick<AuthUser, 'id'>,
    reason: string,
    options: { acknowledgeUncertain?: boolean } = {},
  ): Promise<SafeNotificationLog> {
    const row = await this.prisma.notificationLog.findUnique({
      where: { id },
      select: notificationLogSelect,
    });

    if (!row) {
      throw new NotFoundException('Notification log not found');
    }

    const eligibility = notificationRetryEligibility(row);
    // The permanent refusals, and only those: this row will never be retryable,
    // whatever happens next. The same sentence the screen shows, so an operator
    // who reached the endpoint another way reads the same rule.
    if (!eligibility.retryable && eligibility.block !== 'STATUS_NOT_FAILED') {
      throw new BadRequestException(NOTIFICATION_RETRY_BLOCK_LABELS[eligibility.block]);
    }

    // A row that is not a settled failure right now is never claimed on a
    // judgement made of another state: refused here, before anything else.
    if (!eligibility.retryable) {
      throw new ConflictException(
        'Bu bildirim için bir yeniden gönderim zaten sürüyor veya kayıt artık başarısız durumda değil.',
      );
    }

    // What the attempt about to run knows about the previous one. Only a
    // settled FAILED row can win the claim below, and its certainty is the one
    // eligibility judged.
    const prior = deliveryCertainty(row) === 'NOT_SENT' ? 'NOT_SENT' : 'UNCERTAIN';

    // An attempt that may already have been delivered is only repeated on an
    // explicit acknowledgement. Decided here, from the row, not by the screen.
    if (eligibility.retryable && prior === 'UNCERTAIN' && !options.acknowledgeUncertain) {
      throw new BadRequestException(
        'Bu e-postanın ilk denemesi teslim edilmiş olabilir. Yeniden göndermek için bunu onaylamanız gerekir.',
      );
    }
    const claimedAt = new Date();
    const retryRunId = randomUUID();

    // The claim and the REQUESTED audit row, together or not at all. The
    // predicate repeats everything eligibility read — the status, the class and
    // the attempt count — so a row that moved in between (another retry that
    // finished, a class that changed) matches nothing, and the caller is told
    // so instead of re-sending on a stale judgement. Whether it is *currently*
    // failed is deliberately not decided by the read above: that would be a
    // race whose losing side is a duplicate e-mail.
    const attemptNumber = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.notificationLog.updateMany({
        where: {
          id,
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

      if (claim.count !== 1) {
        return null;
      }

      await tx.notificationRetryAudit.create({
        data: {
          retryRunId,
          notificationLogId: id,
          actorId: actor.id,
          phase: NotificationRetryAuditPhase.REQUESTED,
          reason,
          priorErrorCode: normalizeStoredErrorCode(row.errorCode),
          attemptNumber: row.attemptCount + 1,
        },
      });

      return row.attemptCount + 1;
    });

    if (attemptNumber === null) {
      throw new ConflictException(
        'Bu bildirim için bir yeniden gönderim zaten sürüyor veya kayıt artık başarısız durumda değil.',
      );
    }

    const message = await this.mail.composeRetryMessage(row.template, row.dedupeKey);

    // The rebuilt address has to be the recorded one. The raw address was never
    // stored, but the mask is a strong enough statement: a message that would
    // now go to a different person is not a retry of this row, and a source
    // whose recipient changed hands is exactly the case this must refuse. (For
    // an uncertain attempt the gate's digest check is the stronger guard: the
    // address is part of what it hashes.)
    if (!message || maskEmail(message.to) !== row.maskedRecipient) {
      this.logger.warn(`[${row.template}] retry refused for ${row.maskedRecipient}: SOURCE_UNAVAILABLE`);
      await this.prisma.notificationLog.updateMany({
        where: { id, status: NotificationStatus.PENDING, lastAttemptAt: claimedAt },
        data: {
          status: NotificationStatus.FAILED,
          failedAt: new Date(),
          errorCode: 'SOURCE_UNAVAILABLE',
          // A source that went away does not make an uncertain attempt unsent.
          ...(prior === 'UNCERTAIN' ? { deliveryUncertainSince: new Date() } : {}),
        },
      });
    } else {
      await this.dispatcher.resendExistingEmail(id, message, row.maskedRecipient, { claimedAt, prior });
    }

    const after = await this.reload(id);
    await this.recordCompleted(retryRunId, id, actor.id, attemptNumber, after);
    return after;
  }

  /**
   * The retry history of one row (K1): who asked, why, and what came of it.
   * Newest first. A REQUESTED entry with no COMPLETED partner is a retry whose
   * process stopped mid-way.
   */
  async retryAudit(
    id: string,
    query: AuditPageQueryDto | undefined,
    viewer: Pick<AuthUser, 'role' | 'permissions'>,
  ): Promise<AdminAuditPage> {
    const exists = await this.prisma.notificationLog.findUnique({ where: { id }, select: { id: true } });
    if (!exists) {
      throw new NotFoundException('Notification log not found');
    }

    const { page, pageSize, skip } = auditPaging(query);
    const where = { notificationLogId: id } satisfies Prisma.NotificationRetryAuditWhereInput;
    const [total, rows] = await Promise.all([
      this.prisma.notificationRetryAudit.count({ where }),
      this.prisma.notificationRetryAudit.findMany({
        where,
        orderBy: [...AUDIT_ORDER],
        skip,
        take: pageSize,
        select: {
          id: true,
          retryRunId: true,
          notificationLogId: true,
          phase: true,
          reason: true,
          priorErrorCode: true,
          attemptNumber: true,
          outcomeStatus: true,
          outcomeErrorCode: true,
          createdAt: true,
          actor: staffActorSelect(viewer),
        },
      }),
    ]);

    const items = rows.map(
      (row): AdminAuditEntry => ({
        id: row.id,
        domain: 'NOTIFICATION',
        action: row.phase === NotificationRetryAuditPhase.REQUESTED ? 'RETRY_REQUESTED' : 'RETRY_COMPLETED',
        actor: toAuditActor(row.actor),
        target: { type: 'NOTIFICATION', id: row.notificationLogId },
        changes: [],
        reason: row.reason,
        createdAt: row.createdAt,
        // Closed values only: a run id, an attempt number, a status and error
        // classes normalised through the closed list.
        payload: {
          retryRunId: row.retryRunId,
          attemptNumber: row.attemptNumber,
          priorErrorCode: normalizeStoredErrorCode(row.priorErrorCode),
          outcomeStatus: row.outcomeStatus,
          outcomeErrorCode: normalizeStoredErrorCode(row.outcomeErrorCode),
        },
      }),
    );

    return auditPage(items, total, page, pageSize);
  }

  /**
   * The COMPLETED half. Never allowed to turn a performed retry into an error
   * response: the message has already been handled, and the REQUESTED row
   * already says who asked. A failure here is logged by class only.
   */
  private async recordCompleted(
    retryRunId: string,
    notificationLogId: string,
    actorId: string,
    attemptNumber: number,
    after: SafeNotificationLog,
  ): Promise<void> {
    try {
      await this.prisma.notificationRetryAudit.create({
        data: {
          retryRunId,
          notificationLogId,
          actorId,
          phase: NotificationRetryAuditPhase.COMPLETED,
          attemptNumber,
          outcomeStatus: after.status,
          outcomeErrorCode: after.errorCode,
        },
      });
    } catch (error) {
      this.logger.error(
        `Retry outcome not audited (${error instanceof Error ? error.name : 'UnknownError'})`,
      );
    }
  }

  private async reload(id: string): Promise<SafeNotificationLog> {
    const row = await this.prisma.notificationLog.findUnique({
      where: { id },
      select: notificationLogSelect,
    });

    if (!row) {
      throw new NotFoundException('Notification log not found');
    }

    return toSafeNotificationLog(row);
  }
}
