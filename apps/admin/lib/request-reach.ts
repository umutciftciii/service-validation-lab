/**
 * G-10 PR-B — the admin's reading of a live request's reach: the
 * "Teklifsiz talepler" queue (`GET /admin/service-requests/unanswered`) and
 * the request detail's "Ulaşım durumu" panel (`GET /admin/service-requests/:id/reach`).
 *
 * Everything here is pure: labels, the priority's words, and the links the
 * screens draw. A key the API leaves out (no NOTIFICATION_LOGS_READ, no
 * PROVIDERS_READ) is optional in the types and simply not rendered — never
 * shown as zero.
 *
 * SENT is the mail transport's acceptance, not a delivery or a read: the
 * words below say "gönderildi", never "ulaştı" or "okundu".
 */

export type RequestReachState =
  | 'NOT_LIVE'
  | 'HAS_OFFERS'
  | 'NO_ELIGIBLE_PROVIDER'
  | 'NOTIFIED_NO_OFFER'
  | 'NO_NOTIFICATION_DELIVERED';

export type UnansweredState = 'NO_ELIGIBLE_PROVIDER' | 'NO_NOTIFICATION_DELIVERED' | 'NOTIFIED_NO_OFFER';
export type UnansweredPriority = 'UNDER_24H' | 'OVER_24H' | 'OVER_72H';
export type NotificationOutcome = 'PENDING' | 'SENT' | 'FAILED';

export const UNANSWERED_STATES: readonly UnansweredState[] = [
  'NO_ELIGIBLE_PROVIDER',
  'NO_NOTIFICATION_DELIVERED',
  'NOTIFIED_NO_OFFER',
];
export const UNANSWERED_PRIORITIES: readonly UnansweredPriority[] = ['OVER_72H', 'OVER_24H', 'UNDER_24H'];
/** `?priority=` also takes AT_LEAST_24H: both older buckets, the dashboard's count. */
export type UnansweredPriorityFilter = UnansweredPriority | 'AT_LEAST_24H';

export type RoundNotificationCounts = { pending: number; sent: number; failed: number };

export type UnansweredQueueItem = {
  id: string;
  requestNumber: string | null;
  category: { id: string; name: string; slug: string };
  city: string;
  district: string;
  deliveryMode: 'ON_SITE' | 'REMOTE' | string;
  roundNumber: number;
  publishedAt: string | null;
  expiresAt: string | null;
  ageHours: number;
  priority: UnansweredPriority;
  state: UnansweredState;
  eligibleProviderCount: number;
  /** NOTIFICATION_LOGS_READ only. */
  notifications?: RoundNotificationCounts;
};

export type UnansweredQueue = {
  items: UnansweredQueueItem[];
  total: number;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  summary: {
    byState: Record<UnansweredState, number>;
    byPriority: Record<UnansweredPriority, number>;
  };
  scan: { candidates: number; classified: number; truncated: boolean; cap: number };
  thresholds: { attentionHours: number; urgentHours: number };
};

export type RequestReachPanel = {
  requestId: string;
  state: RequestReachState;
  live: boolean;
  status: string;
  ageHours?: number;
  priority?: UnansweredPriority;
  currentRound: { roundNumber: number; status: string; publishedAt: string | null; expiresAt: string | null };
  visibleOfferCount?: number;
  eligibleProviderCount?: number;
  /** NOTIFICATION_LOGS_READ only. */
  notifications?: RoundNotificationCounts & { sentToEligible: number };
  /** PROVIDERS_READ only; `notificationStatus` needs NOTIFICATION_LOGS_READ too. */
  providers?: {
    items: { id: string; businessName: string; notificationStatus?: NotificationOutcome | null }[];
    total: number;
    truncated: boolean;
  };
  thresholds: { attentionHours: number; urgentHours: number };
};

export const REACH_STATE_LABELS: Record<RequestReachState, string> = {
  NOT_LIVE: 'Yayında değil',
  HAS_OFFERS: 'Teklif var',
  NO_ELIGIBLE_PROVIDER: 'Uygun hizmet veren yok',
  NO_NOTIFICATION_DELIVERED: 'Bildirim gönderilmedi',
  NOTIFIED_NO_OFFER: 'Bildirim gönderildi, teklif yok',
};

/** One sentence per state, in the operator's terms — what is known and what is not. */
export const REACH_STATE_DESCRIPTIONS: Record<RequestReachState, string> = {
  NOT_LIVE: 'Talep şu anda pazarda değil (inceleme, vitrin, eşleşme, kapanış ya da tur açık değil); ulaşım hesaplanmaz.',
  HAS_OFFERS: 'Mevcut turda müşterinin görebildiği en az bir teklif var.',
  NO_ELIGIBLE_PROVIDER:
    'Şu anda bu talebe teklif verebilecek uygun hizmet veren yok: kategori, bölge, onay ve dışlama kuralları sonucu. Bu turda teklif verip geri çeken hizmet veren sayılmaz.',
  NO_NOTIFICATION_DELIVERED:
    'Uygun hizmet veren var ve talebi panelinde görebilir, ancak hiçbirine bu tur için gönderilmiş bir yeni talep e-postası yok (bekliyor, başarısız, adres yok ya da yayından sonra katıldı).',
  NOTIFIED_NO_OFFER:
    'En az bir uygun hizmet verene yeni talep e-postası gönderildi; henüz teklif yok. “Gönderildi” e-posta sağlayıcısının kabulüdür, teslim ya da okunma kanıtı değildir.',
};

export const REACH_STATE_BADGE: Record<RequestReachState, string> = {
  NOT_LIVE: 'badge badge-muted',
  HAS_OFFERS: 'badge badge-success',
  NO_ELIGIBLE_PROVIDER: 'badge badge-error',
  NO_NOTIFICATION_DELIVERED: 'badge badge-warning',
  NOTIFIED_NO_OFFER: 'badge badge-info',
};

export function priorityLabel(priority: UnansweredPriority, thresholds: { attentionHours: number; urgentHours: number }): string {
  if (priority === 'OVER_72H') return `${thresholds.urgentHours} saatten eski`;
  if (priority === 'OVER_24H') return `${thresholds.attentionHours}–${thresholds.urgentHours} saat`;
  return `${thresholds.attentionHours} saatten yeni`;
}

export const PRIORITY_BADGE: Record<UnansweredPriority, string> = {
  OVER_72H: 'badge badge-error',
  OVER_24H: 'badge badge-warning',
  UNDER_24H: 'badge badge-muted',
};

export const NOTIFICATION_OUTCOME_LABELS: Record<NotificationOutcome, string> = {
  PENDING: 'Bekliyor',
  SENT: 'Gönderildi',
  FAILED: 'Başarısız',
};

/** "3 saat", "2 gün 5 saat" — from the API's whole hours. */
export function formatAge(hours: number): string {
  if (hours < 24) return `${hours} saat`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${days} gün` : `${days} gün ${rest} saat`;
}

/**
 * The notification log list, filtered to this request's "new request" mails —
 * and, given one, to one business. Only ids from the API go into it, each
 * URI-encoded; the list page asks for NOTIFICATION_LOGS_READ itself, and the
 * screens draw the link only for a session that holds it.
 */
export function requestAvailableLogsHref(requestId: string, providerId?: string): string {
  const query = new URLSearchParams({ requestId, template: 'request-available' });
  if (providerId) query.set('providerId', providerId);
  return `/notifications?${query.toString()}`;
}

export const UNANSWERED_QUEUE_PATH = '/requests/unanswered';
/** The dashboard's two links into the queue. */
export const NO_ELIGIBLE_PROVIDER_HREF = `${UNANSWERED_QUEUE_PATH}?state=NO_ELIGIBLE_PROVIDER`;
export const UNANSWERED_OVER_24H_HREF = `${UNANSWERED_QUEUE_PATH}?priority=AT_LEAST_24H`;

export function normalizeUnansweredState(value: string | undefined): UnansweredState | '' {
  return (UNANSWERED_STATES as readonly string[]).includes(value ?? '') ? (value as UnansweredState) : '';
}

export function normalizeUnansweredPriority(value: string | undefined): UnansweredPriorityFilter | '' {
  return value === 'AT_LEAST_24H' || (UNANSWERED_PRIORITIES as readonly string[]).includes(value ?? '')
    ? (value as UnansweredPriorityFilter)
    : '';
}

export function priorityFilterLabel(
  filter: UnansweredPriorityFilter,
  thresholds: { attentionHours: number; urgentHours: number },
): string {
  return filter === 'AT_LEAST_24H' ? `${thresholds.attentionHours} saat ve daha eski` : priorityLabel(filter, thresholds);
}
