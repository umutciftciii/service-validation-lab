import { Inject, Injectable, Logger } from '@nestjs/common';
import { MatchRoundStatus, ServiceRequestStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { roundDedupeSuffix } from '../match-rounds/match-round-dedupe';
import { intentRow } from './notification-intents';
import { findMatchingProvidersForRequests } from './request-audience';

/**
 * N-03 — open requests for a business that became eligible after they were
 * published: newly approved, reinstated, or with a service or an area added.
 *
 * The publication wrote one `request-available` intent per business that could
 * answer then. This looks at the same audience now and writes the same intent,
 * under the same key, for the ones that are missing. The unique index is what
 * makes it one message per request and business: a business that was told at
 * publication can never be told again, whichever of the two wrote the row.
 *
 * Limited on purpose. A business gets at most {@link DAILY_REQUEST_NOTICE_LIMIT}
 * of these messages in any 24 hours, counting the ones publication sent, and
 * the newest requests go first; the rest follow on later days while they are
 * still open. A request about to expire, or one the business has already
 * offered on, is left out.
 */
export const DAILY_REQUEST_NOTICE_LIMIT = 3;

/** Intents one run may write, whatever the backlog — the mail provider has a daily quota. */
export const REQUEST_NOTICE_RUN_LIMIT = 40;

/**
 * A request is open for 14 days; with less than a day left nobody is invited to
 * it. Counted from when the current round went live, not from the first
 * approval: a request reopened after a service issue is open for a new period.
 */
const MAX_REQUEST_AGE_MS = 13 * 24 * 60 * 60 * 1000;

const SCAN_LIMIT = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class OpenRequestNotices {
  private readonly logger = new Logger(OpenRequestNotices.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async enqueueMissing(now: Date = new Date()): Promise<{ enqueued: number; deferred: number }> {
    const requests = await this.prisma.serviceRequest.findMany({
      where: {
        status: ServiceRequestStatus.APPROVED,
        directShowcaseProviderId: null,
        currentRound: {
          status: MatchRoundStatus.OPEN,
          publishedAt: { gte: new Date(now.getTime() - MAX_REQUEST_AGE_MS) },
        },
      },
      orderBy: [{ currentRound: { publishedAt: 'desc' } }, { id: 'asc' }],
      take: SCAN_LIMIT,
      select: {
        id: true,
        categoryId: true,
        city: true,
        district: true,
        neighborhood: true,
        deliveryMode: true,
        currentRound: { select: { id: true, roundNumber: true } },
      },
    });
    if (requests.length === 0) return { enqueued: 0, deferred: 0 };

    const ids = requests.map((request) => request.id);
    const [audiences, offers, told] = await Promise.all([
      findMatchingProvidersForRequests(this.prisma, requests),
      this.prisma.offer.findMany({
        where: { requestId: { in: ids }, matchRoundId: { in: requests.map((request) => request.currentRound.id) } },
        select: { requestId: true, providerId: true },
      }),
      this.prisma.notificationLog.findMany({
        where: { template: 'request-available', requestId: { in: ids } },
        select: { dedupeKey: true },
      }),
    ]);
    const offered = new Set(offers.map((offer) => `${offer.requestId}:${offer.providerId}`));
    const toldKeys = new Set(told.map((row) => row.dedupeKey));

    const missing = requests.flatMap((request) =>
      (audiences.get(request.id) ?? []).flatMap((provider) => {
        const dedupeKey = `request-available:${request.id}:${provider.id}${roundDedupeSuffix(request.currentRound.roundNumber)}`;
        return provider.recipient && !toldKeys.has(dedupeKey) && !offered.has(`${request.id}:${provider.id}`)
          ? [{ requestId: request.id, provider, to: provider.recipient, dedupeKey }]
          : [];
      }),
    );
    if (missing.length === 0) return { enqueued: 0, deferred: 0 };

    const recent = await this.prisma.notificationLog.groupBy({
      by: ['providerId'],
      where: {
        template: 'request-available',
        providerId: { in: [...new Set(missing.map((row) => row.provider.id))] },
        createdAt: { gte: new Date(now.getTime() - DAY_MS) },
      },
      _count: { _all: true },
    });
    const sentToday = new Map(recent.map((row) => [row.providerId, row._count._all]));

    const chosen = missing.filter((row) => {
      const count = sentToday.get(row.provider.id) ?? 0;
      if (count >= DAILY_REQUEST_NOTICE_LIMIT) return false;
      sentToday.set(row.provider.id, count + 1);
      return true;
    }).slice(0, REQUEST_NOTICE_RUN_LIMIT);

    const created = await this.prisma.notificationLog.createMany({
      data: chosen.map((row) =>
        intentRow({
          template: 'request-available',
          to: row.to,
          dedupeKey: row.dedupeKey,
          requestId: row.requestId,
          userId: row.provider.userId,
          providerId: row.provider.id,
        }),
      ),
      skipDuplicates: true,
    });

    const result = { enqueued: created.count, deferred: missing.length - chosen.length };
    this.logger.log(`Open request notices enqueued=${result.enqueued} deferred=${result.deferred}`);
    return result;
  }
}
