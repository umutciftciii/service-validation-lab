import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { NotificationDeliveryStatus, NotificationStatus, Prisma } from '@prisma/client';
import {
  ALWAYS_NOT_SENT_CODES,
  type DeliveryCertainty,
  NOT_SENT_WITH_EVIDENCE_CODES,
} from '../notifications/notification-errors';
import { PrismaService } from '../../prisma/prisma.service';
import { ListNotificationLogsDto } from './dto/list-notification-logs.dto';
import { notificationLogSelect, toSafeNotificationLog } from './notification-log.projection';

/** F4. Reported outcomes in which the person did not get the message, or does not want it. */
const UNDELIVERED_STATUSES = [
  NotificationDeliveryStatus.FAILED,
  NotificationDeliveryStatus.SUPPRESSED,
  NotificationDeliveryStatus.BOUNCED,
  NotificationDeliveryStatus.COMPLAINED,
] as const;

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/**
 * Read-only view over the notification audit trail.
 *
 * Every method here reads and nothing else: this screen exists so an operator
 * can see what the platform tried to send, and it deliberately offers no way to
 * resend, edit, delete or re-classify a row. Running a query must also leave no
 * trace of its own — these endpoints never dispatch, so they never create the
 * kind of log they are displaying.
 */
@Injectable()
export class NotificationLogService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async listNotificationLogs(filters: ListNotificationLogsDto) {
    const page = filters.page ?? 1;
    const pageSize = clampPageSize(filters.pageSize);
    const where = buildNotificationLogWhere(filters);

    const [total, rows] = await Promise.all([
      this.prisma.notificationLog.count({ where }),
      this.prisma.notificationLog.findMany({
        where,
        // Newest first. `id` breaks the tie so a page boundary cannot show the
        // same row twice when several rows share a millisecond.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: notificationLogSelect,
      }),
    ]);

    return {
      items: rows.map(toSafeNotificationLog),
      total,
      page,
      pageSize,
      hasNextPage: page * pageSize < total,
    };
  }

  async getNotificationLog(id: string) {
    const row = await this.prisma.notificationLog.findUnique({
      where: { id },
      select: {
        ...notificationLogSelect,
        deliveryEvents: {
          orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
          take: 50,
          select: { status: true, bounceType: true, occurredAt: true },
        },
      },
    });

    if (!row) {
      throw new NotFoundException('Notification log not found');
    }

    return { ...toSafeNotificationLog(row), deliveryEvents: row.deliveryEvents };
  }
}

function clampPageSize(value: number | undefined): number {
  if (!value || !Number.isFinite(value)) {
    return DEFAULT_PAGE_SIZE;
  }

  return Math.min(Math.max(Math.trunc(value), 1), MAX_PAGE_SIZE);
}

function buildNotificationLogWhere(
  filters: ListNotificationLogsDto,
): Prisma.NotificationLogWhereInput {
  const from = parseBoundary(filters.from, 'from');
  const to = parseBoundary(filters.to, 'to');

  if (from && to && from > to) {
    throw new BadRequestException('from cannot be after to');
  }

  return {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.channel ? { channel: filters.channel } : {}),
    ...(filters.template ? { template: filters.template } : {}),
    ...(filters.requestId ? { requestId: filters.requestId } : {}),
    ...(filters.userId ? { userId: filters.userId } : {}),
    ...(filters.providerId ? { providerId: filters.providerId } : {}),
    ...(filters.errorCode ? { errorCode: filters.errorCode } : {}),
    ...(filters.delivery
      ? { deliveryStatus: filters.delivery === 'UNDELIVERED' ? { in: [...UNDELIVERED_STATUSES] } : filters.delivery }
      : {}),
    ...(filters.certainty ? certaintyWhere(filters.certainty) : {}),
    ...(from || to
      ? {
          createdAt: {
            ...(from ? { gte: from } : {}),
            ...(to ? { lte: to } : {}),
          },
        }
      : {}),
  };
}

function parseBoundary(value: string | undefined, fieldName: string): Date | null {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`${fieldName} must be a valid ISO-8601 date`);
  }

  return parsed;
}

/**
 * G11-A. The FAILED rows of one delivery-certainty class, as a query.
 *
 * Mirrors {@link import('../notifications/notification-errors').deliveryCertainty}
 * exactly — a spec pins the two together. UNCERTAIN is everything that is
 * neither of the other two, so a code this build does not know lands there,
 * on the cautious side.
 */
function certaintyWhere(certainty: DeliveryCertainty): Prisma.NotificationLogWhereInput {
  const notSent: Prisma.NotificationLogWhereInput = {
    deliveryUncertainSince: null,
    OR: [
      { errorCode: { in: [...ALWAYS_NOT_SENT_CODES] } },
      { errorCode: { in: [...NOT_SENT_WITH_EVIDENCE_CODES] }, firstSubmittedAt: { not: null } },
    ],
  };
  const probablyDelivered: Prisma.NotificationLogWhereInput = { errorCode: 'IDEMPOTENCY_CONFLICT' };

  // AND, so a status filter given beside it still applies rather than being
  // replaced (status=SENT&certainty=… is simply empty).
  if (certainty === 'NOT_SENT') {
    return { AND: [{ status: NotificationStatus.FAILED }, notSent] };
  }
  if (certainty === 'PROBABLY_DELIVERED') {
    return { AND: [{ status: NotificationStatus.FAILED }, probablyDelivered] };
  }
  // A FAILED row with no class at all reads as UNKNOWN, which is uncertain. The
  // explicit null branch is needed because SQL's NOT (x IN …) is not true for a
  // NULL x.
  return {
    AND: [{ status: NotificationStatus.FAILED }, { OR: [{ errorCode: null }, { NOT: [notSent, probablyDelivered] }] }],
  };
}
