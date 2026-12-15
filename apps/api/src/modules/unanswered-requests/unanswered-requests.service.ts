import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  AdminPermission,
  MatchRoundStatus,
  NotificationStatus,
  OfferStatus,
  Prisma,
  ServiceRequestStatus,
} from '@prisma/client';
import { phoneVerifiedRequestFilter } from '../../common/provider-request-matching';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../auth/auth.types';
import { mayEmbed } from '../auth/embedded-permissions';
import { customerVisibleOfferWhere } from '../offers/provider-availability';
import {
  loadRequestReachBatch,
  type RequestReachDetail,
  type RequestReachState,
  type RoundNotificationCounts,
} from '../service-requests/request-reach';

/**
 * G-10 PR-B — the operators' view of live requests nobody has answered.
 *
 * The queue's candidates are the requests the customer's own screen would
 * call "no offer yet": APPROVED, on the open market (no vitrin gate, past the
 * phone gate), current round OPEN, and no offer in that round the customer
 * can see. Each is then classified by the same batch reach as the customer's
 * read (`loadRequestReachBatch`), so the queue and the customer can never
 * disagree: NO_ELIGIBLE_PROVIDER, NO_NOTIFICATION_DELIVERED or
 * NOTIFIED_NO_OFFER. SENT is the mail transport's acceptance, never a
 * delivery or a read.
 *
 * Cost is bounded twice: the classification runs over at most
 * `UNANSWERED_SCAN_CAP` candidates (oldest first; `scan.truncated` says when
 * there were more), and it costs a fixed number of queries whatever the page
 * or the scan size — no per-request matcher.
 *
 * 24/72 hours are operational priority only — never shown to a customer.
 */

/** Most candidates one read classifies. Oldest first, so the cap drops the newest. */
export const UNANSWERED_SCAN_CAP = 1000;
export const UNANSWERED_PAGE_DEFAULT_SIZE = 25;
export const UNANSWERED_PAGE_MAX_SIZE = 100;
/** The operational thresholds, in hours since the round was published. */
export const UNANSWERED_ATTENTION_HOURS = 24;
export const UNANSWERED_URGENT_HOURS = 72;
/** Most eligible businesses the detail panel names (PROVIDERS_READ). */
export const REACH_PANEL_PROVIDER_CAP = 50;

export const UNANSWERED_STATES = ['NO_ELIGIBLE_PROVIDER', 'NO_NOTIFICATION_DELIVERED', 'NOTIFIED_NO_OFFER'] as const;
export type UnansweredState = (typeof UNANSWERED_STATES)[number];

export const UNANSWERED_PRIORITIES = ['UNDER_24H', 'OVER_24H', 'OVER_72H'] as const;
export type UnansweredPriority = (typeof UNANSWERED_PRIORITIES)[number];
/**
 * What `?priority=` accepts: one bucket, or AT_LEAST_24H — both older buckets
 * together, the dashboard's "24 saattir teklifsiz" count and its link.
 */
export const UNANSWERED_PRIORITY_FILTERS = [...UNANSWERED_PRIORITIES, 'AT_LEAST_24H'] as const;
export type UnansweredPriorityFilter = (typeof UNANSWERED_PRIORITY_FILTERS)[number];

function matchesPriority(priority: UnansweredPriority, filter: UnansweredPriorityFilter | undefined): boolean {
  if (filter === undefined) return true;
  if (filter === 'AT_LEAST_24H') return priority !== 'UNDER_24H';
  return priority === filter;
}

const HOUR_MS = 60 * 60 * 1000;

export type UnansweredQuery = {
  state?: UnansweredState;
  priority?: UnansweredPriorityFilter;
  page?: number;
  pageSize?: number;
};

/** The candidates' predicate — the queue's, the dashboard's and the scan count's. */
export function unansweredCandidateWhere(): Prisma.ServiceRequestWhereInput {
  return {
    status: ServiceRequestStatus.APPROVED,
    directShowcaseProviderId: null,
    ...phoneVerifiedRequestFilter(),
    currentRound: {
      status: MatchRoundStatus.OPEN,
      offers: { none: { status: { not: OfferStatus.WITHDRAWN }, AND: [customerVisibleOfferWhere()] } },
    },
  };
}

const CANDIDATE_SELECT = {
  id: true,
  requestNumber: true,
  status: true,
  categoryId: true,
  city: true,
  district: true,
  neighborhood: true,
  deliveryMode: true,
  directShowcaseProviderId: true,
  phoneVerifiedAt: true,
  approvedAt: true,
  submittedAt: true,
  category: { select: { id: true, name: true, slug: true } },
  currentRound: {
    select: { id: true, roundNumber: true, status: true, publishedAt: true, expiresAt: true },
  },
} satisfies Prisma.ServiceRequestSelect;

type CandidateRow = Prisma.ServiceRequestGetPayload<{ select: typeof CANDIDATE_SELECT }>;

/**
 * When the offer period started: the round's publication, or — for a legacy
 * approval with no trustworthy publication time — the approval, then the
 * submission. The clock the priority runs on.
 */
function offerPeriodStart(row: Pick<CandidateRow, 'approvedAt' | 'submittedAt'> & {
  currentRound: { publishedAt: Date | null };
}): Date {
  return row.currentRound.publishedAt ?? row.approvedAt ?? row.submittedAt;
}

export function priorityFor(ageHours: number): UnansweredPriority {
  if (ageHours >= UNANSWERED_URGENT_HOURS) return 'OVER_72H';
  if (ageHours >= UNANSWERED_ATTENTION_HOURS) return 'OVER_24H';
  return 'UNDER_24H';
}

function ageHoursSince(start: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - start.getTime()) / HOUR_MS));
}

function isUnansweredState(state: RequestReachState): state is UnansweredState {
  return (UNANSWERED_STATES as readonly string[]).includes(state);
}

type ScannedRequest = {
  row: CandidateRow;
  reach: RequestReachDetail & { state: UnansweredState };
  ageHours: number;
  priority: UnansweredPriority;
};

export type UnansweredScan = {
  items: ScannedRequest[];
  candidates: number;
  truncated: boolean;
};

function emptyStateCounts(): Record<UnansweredState, number> {
  return { NO_ELIGIBLE_PROVIDER: 0, NO_NOTIFICATION_DELIVERED: 0, NOTIFIED_NO_OFFER: 0 };
}

function emptyPriorityCounts(): Record<UnansweredPriority, number> {
  return { UNDER_24H: 0, OVER_24H: 0, OVER_72H: 0 };
}

@Injectable()
export class UnansweredRequestsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /**
   * The classified candidates, oldest first, at most `UNANSWERED_SCAN_CAP`.
   * Seven queries in all, whatever the size: the count, the page of
   * candidates, and the five of the batch reach.
   */
  async scan(now: Date = new Date()): Promise<UnansweredScan> {
    const where = unansweredCandidateWhere();
    const [candidates, rows] = await Promise.all([
      this.prisma.serviceRequest.count({ where }),
      this.prisma.serviceRequest.findMany({
        where,
        select: CANDIDATE_SELECT,
        // Oldest offer period first: the cap, when it bites, drops the newest.
        orderBy: [{ currentRound: { publishedAt: { sort: 'asc', nulls: 'first' } } }, { submittedAt: 'asc' }, { id: 'asc' }],
        take: UNANSWERED_SCAN_CAP,
      }),
    ]);

    const reach = await loadRequestReachBatch(this.prisma, rows);
    const items: ScannedRequest[] = [];
    for (const row of rows) {
      const detail = reach.get(row.id);
      // A row that changed between the two reads (an offer arrived, the round
      // closed) is simply not unanswered any more.
      if (!detail || !isUnansweredState(detail.state)) continue;
      const ageHours = ageHoursSince(offerPeriodStart(row), now);
      items.push({ row, reach: { ...detail, state: detail.state }, ageHours, priority: priorityFor(ageHours) });
    }

    return { items, candidates, truncated: candidates > rows.length };
  }

  /** The queue (REQUESTS_READ): one page, its filters' total and the whole scan's summary. */
  async queue(query: UnansweredQuery, viewer: AuthUser | null) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? UNANSWERED_PAGE_DEFAULT_SIZE;
    const scan = await this.scan();

    const byState = emptyStateCounts();
    const byPriority = emptyPriorityCounts();
    for (const item of scan.items) {
      byState[item.reach.state] += 1;
      byPriority[item.priority] += 1;
    }

    const filtered = scan.items.filter(
      (item) =>
        (query.state === undefined || item.reach.state === query.state) &&
        matchesPriority(item.priority, query.priority),
    );
    const mayReadNotifications = mayEmbed(viewer, AdminPermission.NOTIFICATION_LOGS_READ);
    const slice = filtered.slice((page - 1) * pageSize, page * pageSize);

    return {
      items: slice.map((item) => ({
        id: item.row.id,
        requestNumber: item.row.requestNumber,
        category: item.row.category,
        city: item.row.city,
        district: item.row.district,
        deliveryMode: item.row.deliveryMode,
        roundNumber: item.row.currentRound.roundNumber,
        publishedAt: item.row.currentRound.publishedAt,
        expiresAt: item.row.currentRound.expiresAt,
        ageHours: item.ageHours,
        priority: item.priority,
        state: item.reach.state,
        // An aggregate, not a business detail: who they are is the detail
        // panel's, behind PROVIDERS_READ.
        eligibleProviderCount: item.reach.eligibleProviders.length,
        // Absent — not zero — without NOTIFICATION_LOGS_READ.
        ...(mayReadNotifications ? { notifications: item.reach.notifications } : {}),
      })),
      total: filtered.length,
      page,
      pageSize,
      hasNextPage: page * pageSize < filtered.length,
      summary: { byState, byPriority },
      scan: { candidates: scan.candidates, classified: scan.items.length, truncated: scan.truncated, cap: UNANSWERED_SCAN_CAP },
      thresholds: { attentionHours: UNANSWERED_ATTENTION_HOURS, urgentHours: UNANSWERED_URGENT_HOURS },
    };
  }

  /**
   * The two dashboard counts, from the queue's own scan so a number and the
   * list it links to cannot disagree. `truncated` says the scan hit its cap
   * (the counts are then lower bounds).
   */
  async dashboardCounts(): Promise<{ noEligibleProvider: number; over24h: number; truncated: boolean }> {
    const scan = await this.scan();
    return {
      noEligibleProvider: scan.items.filter((item) => item.reach.state === 'NO_ELIGIBLE_PROVIDER').length,
      over24h: scan.items.filter((item) => matchesPriority(item.priority, 'AT_LEAST_24H')).length,
      truncated: scan.truncated,
    };
  }

  /**
   * The request detail's "Ulaşım durumu" panel (REQUESTS_READ), for any
   * status. Notification counts need NOTIFICATION_LOGS_READ; the eligible
   * businesses' names need PROVIDERS_READ (and their per-business mail status
   * both). A key the caller may not read is absent, never null or zero.
   */
  async panel(requestId: string, viewer: AuthUser | null, now: Date = new Date()) {
    const row = await this.prisma.serviceRequest.findUnique({ where: { id: requestId }, select: CANDIDATE_SELECT });
    if (!row) {
      throw new NotFoundException('Service request not found');
    }

    const detail = (await loadRequestReachBatch(this.prisma, [row])).get(row.id)!;
    const ageHours = ageHoursSince(offerPeriodStart(row), now);
    const mayReadNotifications = mayEmbed(viewer, AdminPermission.NOTIFICATION_LOGS_READ);
    const mayReadProviders = mayEmbed(viewer, AdminPermission.PROVIDERS_READ);

    // A request off the market has no audience to speak of: nothing about
    // businesses or mails is read for it, and nothing is said.
    if (!detail.live) {
      return {
        requestId: row.id,
        state: detail.state,
        live: false,
        status: row.status,
        currentRound: {
          roundNumber: row.currentRound.roundNumber,
          status: row.currentRound.status,
          publishedAt: row.currentRound.publishedAt,
          expiresAt: row.currentRound.expiresAt,
        },
        thresholds: { attentionHours: UNANSWERED_ATTENTION_HOURS, urgentHours: UNANSWERED_URGENT_HOURS },
      };
    }

    let providers:
      | {
          items: { id: string; businessName: string; notificationStatus?: NotificationStatus | null }[];
          total: number;
          truncated: boolean;
        }
      | undefined;
    if (mayReadProviders) {
      const named = detail.eligibleProviders.slice(0, REACH_PANEL_PROVIDER_CAP);
      const profiles =
        named.length === 0
          ? []
          : await this.prisma.providerProfile.findMany({
              where: { id: { in: named.map((provider) => provider.id) } },
              select: { id: true, businessName: true },
            });
      const nameById = new Map(profiles.map((profile) => [profile.id, profile.businessName]));
      providers = {
        items: named.map((provider) => ({
          id: provider.id,
          businessName: nameById.get(provider.id) ?? '',
          ...(mayReadNotifications ? { notificationStatus: provider.notificationStatus } : {}),
        })),
        total: detail.eligibleProviders.length,
        truncated: detail.eligibleProviders.length > named.length,
      };
    }

    const notifications: (RoundNotificationCounts & { sentToEligible: number }) | undefined = mayReadNotifications
      ? { ...detail.notifications, sentToEligible: detail.sentToEligible }
      : undefined;

    return {
      requestId: row.id,
      state: detail.state,
      live: true,
      status: row.status,
      ...(detail.visibleOfferCount === 0 ? { ageHours, priority: priorityFor(ageHours) } : {}),
      currentRound: {
        roundNumber: row.currentRound.roundNumber,
        status: row.currentRound.status,
        publishedAt: row.currentRound.publishedAt,
        expiresAt: row.currentRound.expiresAt,
      },
      visibleOfferCount: detail.visibleOfferCount,
      eligibleProviderCount: detail.eligibleProviders.length,
      ...(notifications ? { notifications } : {}),
      ...(providers ? { providers } : {}),
      thresholds: { attentionHours: UNANSWERED_ATTENTION_HOURS, urgentHours: UNANSWERED_URGENT_HOURS },
    };
  }
}

/** `?state=` / `?priority=`: absent or blank means "all"; anything else unknown is a 400. */
export function readEnumParam<T extends string>(value: string | undefined, name: string, allowed: readonly T[]): T | undefined {
  if (value === undefined || value === '') return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new BadRequestException(`${name} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}
