import { MatchRoundStatus, NotificationStatus, OfferStatus, ServiceRequestStatus, type Prisma } from '@prisma/client';
import { isOfferHiddenFromCustomer } from '../offers/provider-availability';
import { isRequestVisibleToProviders } from '../../common/provider-request-matching';
import { roundDedupeSuffix } from '../match-rounds/match-round-dedupe';
import { findMatchingProvidersForRequests, type AudienceProvider } from '../notifications/request-audience';

/**
 * G-10 / PR-A — where a live request stands with the businesses that could
 * answer it, derived on read from facts the platform already keeps. Nothing
 * here is stored, and the request's status machine is untouched: this is a
 * reading of it, not a new state of it.
 *
 * - `NOT_LIVE`: not on the market right now — in moderation, waiting for the
 *   customer's proof, reserved for one vitrin business (that flow has its own
 *   SLA and its own words), matched, closed, or its round is not open.
 * - `HAS_OFFERS`: the current round holds an offer the customer can see and
 *   act on (not WITHDRAWN, and not hidden because its business is no longer
 *   approved) — the same rule as the customer's own offer list.
 * - `NO_ELIGIBLE_PROVIDER`: no business can answer it right now. Same matcher
 *   as the fan-out and the discovery list (minus a business that already
 *   offered in this round, which discovery hides from), so this is who could
 *   act on it at this moment — not the audience at publication.
 * - `NOTIFIED_NO_OFFER`: at least one business that can still answer was
 *   handed a "new request" e-mail for this round, and nobody answered yet.
 *   SENT means the mail transport accepted it — never that it arrived or was
 *   read — so the customer is told a notification was *sent*, nothing more.
 * - `NO_NOTIFICATION_DELIVERED`: businesses can answer (and see it in their
 *   panel), but no notification to any of them has been sent yet: the
 *   delivery is still PENDING right after publication, it FAILED, the business
 *   has no address, or it joined after the request went live.
 */
export const REQUEST_REACH_STATES = [
  'NOT_LIVE',
  'HAS_OFFERS',
  'NO_ELIGIBLE_PROVIDER',
  'NOTIFIED_NO_OFFER',
  'NO_NOTIFICATION_DELIVERED',
] as const;

export type RequestReachState = (typeof REQUEST_REACH_STATES)[number];

export type RequestReachFacts = {
  live: boolean;
  currentRoundOfferCount: number;
  eligibleProviderCount: number;
  /** Sent "new request" mails of the current round, to businesses still eligible. */
  sentNotificationCount: number;
};

/**
 * The classification itself, kept pure so every branch is testable without
 * a database. Order matters: an offer outranks everything (somebody did
 * answer), and "nobody can answer" outranks "a mail went out" — a mail sent to
 * a business that has since become ineligible cannot produce an offer.
 */
export function classifyRequestReach(facts: RequestReachFacts): RequestReachState {
  if (!facts.live) return 'NOT_LIVE';
  if (facts.currentRoundOfferCount > 0) return 'HAS_OFFERS';
  if (facts.eligibleProviderCount === 0) return 'NO_ELIGIBLE_PROVIDER';
  if (facts.sentNotificationCount > 0) return 'NOTIFIED_NO_OFFER';
  return 'NO_NOTIFICATION_DELIVERED';
}

/** The "new request" e-mail's dedupe key, exactly as the publish outbox writes it. */
export function requestAvailableDedupeKey(requestId: string, providerId: string, roundNumber: number): string {
  return `request-available:${requestId}:${providerId}${roundDedupeSuffix(roundNumber)}`;
}

type ReachPrisma = Pick<
  Prisma.TransactionClient,
  'serviceRequest' | 'providerProfile' | 'serviceRequestProviderExclusion' | 'offer' | 'notificationLog'
>;

export type ReachRequest = {
  id: string;
  status: ServiceRequestStatus;
  categoryId: string;
  city: string;
  district: string;
  neighborhood: string | null;
  deliveryMode: Prisma.ServiceRequestGetPayload<{ select: { deliveryMode: true } }>['deliveryMode'];
  directShowcaseProviderId: string | null;
  phoneVerifiedAt: Date | null;
  currentRound: { id: string; roundNumber: number; status: MatchRoundStatus };
};

/** How the current round's "new request" mails stand, whoever they went to. */
export type RoundNotificationCounts = { pending: number; sent: number; failed: number };

/** A business that can still answer, with its current-round mail (null: none written). */
export type ReachEligibleProvider = AudienceProvider & { notificationStatus: NotificationStatus | null };

/**
 * Everything the reach is decided from, for one request. Only the customer
 * endpoint's `state` ever leaves the API on the customer side; the admin
 * surfaces (G-10 PR-B) embed the rest behind their own permissions.
 */
export type RequestReachDetail = {
  state: RequestReachState;
  live: boolean;
  visibleOfferCount: number;
  /** Who can answer now: the audience minus businesses that already offered this round. */
  eligibleProviders: ReachEligibleProvider[];
  /** Every current-round `request-available` row, by status (eligible or not). */
  notifications: RoundNotificationCounts;
  /** SENT rows of the current round to businesses that can still answer. */
  sentToEligible: number;
};

const EMPTY_COUNTS: RoundNotificationCounts = { pending: 0, sent: 0, failed: 0 };

function isLive(request: ReachRequest): boolean {
  return (
    request.status === ServiceRequestStatus.APPROVED &&
    request.directShowcaseProviderId === null &&
    // The discovery list's own gates: APPROVED, its current round OPEN, the
    // phone gate. A legacy approval with no publication time (publishedAt
    // NULL) is still on that list, so it is live here too.
    request.currentRound.status === MatchRoundStatus.OPEN &&
    isRequestVisibleToProviders(request)
  );
}

/**
 * The reach of many requests in a fixed number of queries — five, whatever
 * the batch size (G-10 PR-B): the current rounds' offers, the audience (three,
 * see request-audience.ts) and the current rounds' "new request" mails.
 * Nothing is read per request, so a page of the admin queue costs what a
 * single customer read costs.
 *
 * Callers must already have established that the reader may see these
 * requests. The detail carries provider ids and contact names; what leaves
 * the API is the caller's projection (the customer gets `state` alone).
 */
export async function loadRequestReachBatch(
  prisma: ReachPrisma,
  requests: readonly ReachRequest[],
): Promise<Map<string, RequestReachDetail>> {
  const result = new Map<string, RequestReachDetail>();
  const live = requests.filter(isLive);
  const liveIds = new Set(live.map((request) => request.id));
  for (const request of requests) {
    if (!liveIds.has(request.id)) {
      result.set(request.id, {
        state: classifyRequestReach({ live: false, currentRoundOfferCount: 0, eligibleProviderCount: 0, sentNotificationCount: 0 }),
        live: false,
        visibleOfferCount: 0,
        eligibleProviders: [],
        notifications: { ...EMPTY_COUNTS },
        sentToEligible: 0,
      });
    }
  }
  if (live.length === 0) {
    return result;
  }

  const ids = live.map((request) => request.id);
  const [offers, audiences, logs] = await Promise.all([
    // Every offer of the current rounds, with what decides whether it counts.
    // `HAS_OFFERS` counts only an offer the customer can see and still act on:
    // a WITHDRAWN one is not on their list, and neither is a live offer whose
    // business is no longer approved (PROVIDER-STATUS-001) — the same rule
    // as `customerVisibleOfferWhere`, read on the rows.
    prisma.offer.findMany({
      where: { requestId: { in: ids }, matchRoundId: { in: live.map((request) => request.currentRound.id) } },
      select: { requestId: true, matchRoundId: true, providerId: true, status: true, provider: { select: { status: true } } },
    }),
    findMatchingProvidersForRequests(prisma, live),
    prisma.notificationLog.findMany({
      where: { requestId: { in: ids }, template: 'request-available' },
      select: { requestId: true, providerId: true, status: true, dedupeKey: true },
    }),
  ]);

  // Grouped once, so the per-request work below is proportional to that
  // request's own rows, never to the whole batch (G-10 PR-B review).
  const offersByRequest = groupBy(offers, (offer) => offer.requestId);
  const logsByRequest = groupBy(logs, (log) => log.requestId ?? '');

  for (const request of live) {
    const roundOffers = (offersByRequest.get(request.id) ?? []).filter(
      (offer) => offer.matchRoundId === request.currentRound.id,
    );
    const visibleOfferCount = roundOffers.filter(
      (offer) => offer.status !== OfferStatus.WITHDRAWN && !isOfferHiddenFromCustomer(offer.status, offer.provider.status),
    ).length;

    // Only this round's rows: the outbox keys a round's invitation by its
    // number, so an earlier round's mail never counts for this one.
    const roundLogs = (logsByRequest.get(request.id) ?? []).filter(
      (log) =>
        log.providerId !== null &&
        log.dedupeKey === requestAvailableDedupeKey(request.id, log.providerId, request.currentRound.roundNumber),
    );
    const notifications = { ...EMPTY_COUNTS };
    const statusByProvider = new Map<string, NotificationStatus>();
    for (const log of roundLogs) {
      if (log.status === NotificationStatus.SENT) notifications.sent += 1;
      else if (log.status === NotificationStatus.FAILED) notifications.failed += 1;
      else notifications.pending += 1;
      statusByProvider.set(log.providerId!, log.status);
    }

    // The discovery list hides a request from a business that has already
    // offered in this round (withdrawn included: it cannot offer again), so
    // such a business cannot answer and is not counted as eligible.
    const alreadyOffered = new Set(roundOffers.map((offer) => offer.providerId));
    const eligibleProviders = (audiences.get(request.id) ?? [])
      .filter((provider) => !alreadyOffered.has(provider.id))
      .map((provider) => ({ ...provider, notificationStatus: statusByProvider.get(provider.id) ?? null }));
    const sentToEligible = eligibleProviders.filter(
      (provider) => provider.notificationStatus === NotificationStatus.SENT,
    ).length;

    result.set(request.id, {
      state: classifyRequestReach({
        live: true,
        currentRoundOfferCount: visibleOfferCount,
        eligibleProviderCount: eligibleProviders.length,
        sentNotificationCount: sentToEligible,
      }),
      live: true,
      visibleOfferCount,
      eligibleProviders,
      notifications,
      sentToEligible,
    });
  }

  return result;
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const group = groups.get(k);
    if (group) group.push(row);
    else groups.set(k, [row]);
  }
  return groups;
}

/**
 * One request's reach state — the batch of one, so the customer's word and
 * the admin queue's can never disagree.
 *
 * Callers must already have established that the reader may see this request
 * (the customer endpoint does, by `where: { id, customerId }`). The result
 * carries no provider id, name or count — only the state.
 */
export async function loadRequestReach(prisma: ReachPrisma, request: ReachRequest): Promise<RequestReachState> {
  return (await loadRequestReachBatch(prisma, [request])).get(request.id)!.state;
}
