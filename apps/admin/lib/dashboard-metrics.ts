import type { AdminSummary } from './api';
import { NO_ELIGIBLE_PROVIDER_HREF, UNANSWERED_OVER_24H_HREF } from './request-reach';
import { OPEN_SUPPORT_TICKETS_HREF } from './support-ticket-filter';

/**
 * The report queue's open tab. Its rows are *requests*, and its `total` is
 * `reportedRequests` — the queue cell's number (API-DASHBOARD-REQUEST-REPORT-COUNT-001).
 * `openRequestReports` counts reports, the sum of the tab's "Bildirim" column.
 */
export const OPEN_REQUEST_REPORTS_HREF = '/requests/reports?state=open';

/** The vitrin review queue: every card version waiting on an operator (API-DASHBOARD-SHOWCASE-QUEUE-001). */
export const SHOWCASE_REVIEWS_HREF = '/showcase/reviews';

/**
 * The status views the action cards open. Each is the list's own `?status=`
 * value, read by that page's `normalizeStatus` and applied to the complete
 * list (neither list is paged by the API), so the view's size is the count the
 * API took with the same equality — `DashboardService.adminSummary`.
 */
export const PENDING_PROVIDERS_HREF = '/providers?status=PENDING_REVIEW';
export const PENDING_REQUESTS_HREF = '/requests?status=SUBMITTED';
export const IN_REVIEW_REQUESTS_HREF = '/requests?status=IN_REVIEW';
/** REL-002 Faz 5: requests whose three automatic rounds failed (the MATCH_REVIEW queue). */
export const MATCH_REVIEW_REQUESTS_HREF = '/requests?status=MATCH_REVIEW';

/** A-06: the remaining decision queues; each opens on exactly the rows its count counts. */
export const SERVICE_INCIDENTS_HREF = '/service-incidents';
export const WAITING_PACKAGE_REFUNDS_HREF = '/package-refunds?status=WAITING';
export const OPEN_CREDIT_HOLDS_HREF = '/package-purchases?creditHold=OPEN';
export const ELIGIBILITY_HOLDS_HREF = '/promotion-eligibility';
export const REVIEW_REPORTS_HREF = '/provider-reviews/reports';
export const NEW_CONTACT_MESSAGES_HREF = '/support/contact';

/**
 * The dashboard's metric cards, decided in one place.
 *
 * Two rules used to live as `tone="warning"` typed onto each card in the page,
 * and neither survived contact with an empty marketplace: a queue with nothing
 * in it still wore a "dikkat" badge, so the dashboard shouted at an operator
 * about zero pending requests, zero tickets in review and zero refund
 * candidates. A badge that is always on says nothing when it matters.
 *
 * So the rules are stated once, here, and the page renders whatever this
 * returns:
 *
 *   1. A badge is an *action* signal. Only a metric that names work an operator
 *      can pick up carries one — `actionTone`. Totals and standing figures
 *      ("toplam talep", "onaylı hizmet verenler") are there to be read, and a
 *      badge on them is decoration that dilutes the ones that mean something.
 *   2. A badge appears only while the count is positive. Zero work is not a
 *      warning, and `resolveMetricTone` is the only place that decides it — a
 *      new card cannot forget the rule, because it never gets to state it.
 */

export type AdminMetricTone = 'neutral' | 'success' | 'warning' | 'error';

/** The tone a card may wear when it has something on it. Never `neutral`. */
export type AdminMetricActionTone = Exclude<AdminMetricTone, 'neutral'>;

export type AdminDashboardMetric = {
  /** Stable identity, used by the page as a React key and by the tests. */
  key: string;
  label: string;
  value: number;
  href: string;
  /** Already resolved: `neutral` means the card renders without a badge. */
  tone: AdminMetricTone;
};

type AdminMetricDefinition = {
  key: string;
  label: string;
  href: string;
  read: (summary: AdminSummary) => number | undefined;
  /**
   * A count the API sends only to a session that may read its list
   * (`mayEmbed`). Absent, the metric is not built at all; a required field
   * that goes missing still reads as zero.
   */
  permissioned?: true;
  /**
   * Set only on a metric that names outstanding work. Left off deliberately for
   * totals and standing counts — see rule 1 above.
   */
  actionTone?: AdminMetricActionTone;
};

const ADMIN_DASHBOARD_METRICS: readonly AdminMetricDefinition[] = [
  { key: 'totalRequests', label: 'Toplam talep', href: '/requests', read: (s) => s.totalRequests },
  {
    key: 'pendingRequests',
    label: 'Bekleyen talepler',
    href: PENDING_REQUESTS_HREF,
    read: (s) => s.pendingRequests,
    actionTone: 'warning',
  },
  {
    key: 'inReviewRequests',
    label: 'İncelemedeki talepler',
    href: IN_REVIEW_REQUESTS_HREF,
    read: (s) => s.inReviewRequests,
    actionTone: 'warning',
  },
  {
    key: 'approvedProviders',
    label: 'Onaylı hizmet verenler',
    href: '/providers',
    read: (s) => s.approvedProviders,
  },
  {
    key: 'pendingProviders',
    label: 'Bekleyen hizmet verenler',
    href: PENDING_PROVIDERS_HREF,
    read: (s) => s.pendingProviders,
    actionTone: 'warning',
  },
  { key: 'totalOffers', label: 'Toplam teklif', href: '/offers', read: (s) => s.totalOffers },
  {
    key: 'refundableOffers',
    label: 'İade adayı',
    href: '/refund-scan',
    read: (s) => s.refundableOffers,
    actionTone: 'warning',
  },
  {
    key: 'packagePurchases',
    label: 'Paket talebi',
    href: '/package-purchases',
    read: (s) => s.packagePurchases,
  },
  {
    key: 'openSupportTickets',
    label: 'Açık destek talepleri',
    href: OPEN_SUPPORT_TICKETS_HREF,
    read: (s) => s.openSupportTickets,
    actionTone: 'warning',
  },
  {
    key: 'openRequestReports',
    label: 'Açık talep bildirimi',
    href: OPEN_REQUEST_REPORTS_HREF,
    read: (s) => s.openRequestReports,
    actionTone: 'warning',
  },
  {
    key: 'reportedRequests',
    label: 'Şikayetli talep',
    href: OPEN_REQUEST_REPORTS_HREF,
    read: (s) => s.reportedRequests,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'pendingShowcaseReviews',
    label: 'Onay bekleyen vitrin kartı',
    href: SHOWCASE_REVIEWS_HREF,
    read: (s) => s.pendingShowcaseReviews,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'matchReviewRequests',
    label: 'İnceleme bekleyen eşleşmeler',
    href: MATCH_REVIEW_REQUESTS_HREF,
    read: (s) => s.matchReviewRequests,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'openServiceIncidents',
    label: 'Karar bekleyen hizmet aksaklığı',
    href: SERVICE_INCIDENTS_HREF,
    read: (s) => s.openServiceIncidents,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'waitingPackageRefunds',
    label: 'Karar bekleyen paket iadesi',
    href: WAITING_PACKAGE_REFUNDS_HREF,
    read: (s) => s.waitingPackageRefunds,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'openCreditHolds',
    label: 'Kredisi bekletilen satın alma',
    href: OPEN_CREDIT_HOLDS_HREF,
    read: (s) => s.openCreditHolds,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'openEligibilityHolds',
    label: 'Bekleyen promosyon incelemesi',
    href: ELIGIBILITY_HOLDS_HREF,
    read: (s) => s.openEligibilityHolds,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'openReviewReports',
    label: 'Şikayet edilen değerlendirme',
    href: REVIEW_REPORTS_HREF,
    read: (s) => s.openReviewReports,
    actionTone: 'warning',
    permissioned: true,
  },
  {
    key: 'newContactMessages',
    label: 'Yeni iletişim mesajı',
    href: NEW_CONTACT_MESSAGES_HREF,
    read: (s) => s.newContactMessages,
    actionTone: 'warning',
    permissioned: true,
  },
  // G-10 PR-B: the unanswered queue's own scan (REQUESTS_READ only). Each
  // number is the `total` of the queue view its link opens.
  {
    key: 'noEligibleProviderRequests',
    label: 'Uygun hizmet vereni olmayan talep',
    href: NO_ELIGIBLE_PROVIDER_HREF,
    read: (s) => s.noEligibleProviderRequests,
    actionTone: 'error',
    permissioned: true,
  },
  {
    key: 'unansweredOver24hRequests',
    label: '24 saattir teklifsiz talep',
    href: UNANSWERED_OVER_24H_HREF,
    read: (s) => s.unansweredOver24hRequests,
    actionTone: 'warning',
    permissioned: true,
  },
];

/**
 * The one place a badge is decided.
 *
 * A count that is missing, negative or not a number is treated as nothing to do
 * rather than as something to warn about: an API that stopped sending a field
 * should leave the dashboard quiet, not permanently alarmed.
 */
export function resolveMetricTone(
  value: number,
  actionTone: AdminMetricActionTone | undefined,
): AdminMetricTone {
  if (!actionTone) return 'neutral';
  if (!Number.isFinite(value) || value <= 0) return 'neutral';
  return actionTone;
}

/**
 * Every dashboard card the summary carries, in display order, with its badge
 * already resolved. A permissioned count the API left out (a queue this
 * session may not read) yields no metric — never a zero standing in for "not
 * yours to see".
 */
export function buildAdminDashboardMetrics(summary: AdminSummary): AdminDashboardMetric[] {
  return ADMIN_DASHBOARD_METRICS.flatMap((definition) => {
    const raw = definition.read(summary);
    if (raw === undefined && definition.permissioned) return [];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;

    return [
      {
        key: definition.key,
        label: definition.label,
        value,
        href: definition.href,
        tone: resolveMetricTone(value, definition.actionTone),
      },
    ];
  });
}
