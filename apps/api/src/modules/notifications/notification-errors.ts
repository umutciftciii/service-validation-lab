/**
 * The complete, closed set of failure classes a notification send may record.
 *
 * Both sides of NotificationLog.errorCode depend on this list. The dispatcher
 * writes nothing outside it — a raw provider error string can carry the
 * destination address or the message body — and the admin read path normalises
 * anything it does not recognise back to UNKNOWN, so a row written by an older
 * build (or by hand) can never turn the API into an echo for arbitrary text.
 */
export const NOTIFICATION_ERROR_CODES = [
  'TRANSPORT_UNAVAILABLE',
  'REJECTED',
  'TIMEOUT',
  'INVALID_RECIPIENT',
  /**
   * The company footer this deployment would have printed is missing or
   * unusable — no settings row, no legal name, or a support address nobody
   * could write to. Raised before anything is handed to a provider, so the row
   * records a message that was composed and deliberately not sent.
   */
  'EMAIL_BRANDING_INCOMPLETE',
  /**
   * This deployment's public base URL cannot appear in a message a stranger
   * opens — it is unset, unparseable, carries a path, is plain http, or points
   * at loopback. Every link and the logo would be built from it, so the message
   * is refused before it reaches the transport.
   *
   * Deliberately distinct from EMAIL_BRANDING_INCOMPLETE: one is a company
   * detail an operator types into the admin panel, the other is deployment
   * configuration they set in the environment, and telling them apart is the
   * difference between fixing it in a minute and hunting for it.
   */
  'EMAIL_PUBLIC_URL_INVALID',
  /**
   * A retry could not rebuild the message. The transition's source row is gone,
   * no longer in the state the message describes, or the platform no longer
   * holds an address for its recipient.
   *
   * Only ever written by the admin retry path, and never by an adapter: it is a
   * statement about this deployment's own data, not about a transport. It names
   * a class and nothing else — which row, and which of those three it was, is
   * not recorded, because that would start describing the message.
   */
  'SOURCE_UNAVAILABLE',
  /**
   * The account the message was for has given its address up
   * (`release-customer-email`, STG-003B). Nothing was handed to a transport:
   * the address the message carries — a request's customer snapshot — now
   * belongs to somebody else, or to nobody.
   *
   * Written by the dispatcher itself, never raised by an adapter, so it is a
   * statement about this deployment's data and not about a provider.
   */
  'RECIPIENT_RELEASED',
  /**
   * G11-A. Resend answered 429: the team's rate limit or its sending quota.
   * Refused before anything was accepted, so the message was certainly not
   * sent. Split out of TRANSPORT_UNAVAILABLE so a later automatic retry can
   * tell "slow down" from "misconfigured".
   */
  'RATE_LIMITED',
  /**
   * G11-A. A 5xx (other than 504), or a connection that broke after it was
   * established. The provider may have accepted the message before failing, so
   * this is an *uncertain* outcome, never a safe one (K3).
   */
  'PROVIDER_ERROR',
  /**
   * G11-A. Resend's 409 `concurrent_idempotent_requests`: a request with this
   * row's idempotency key is still being processed. Uncertain — it is not SENT.
   */
  'IDEMPOTENCY_IN_PROGRESS',
  /**
   * G11-A. Resend's 409 `invalid_idempotent_request` (or a 409 this build cannot
   * name): the key was already used within the provider's window with a
   * different body. Something was accepted under it, so this message is
   * treated as probably delivered and is never re-sent. It is not SENT either.
   */
  'IDEMPOTENCY_CONFLICT',
  /**
   * G11-A. Written by the recovery job: the attempt was claimed but never
   * reached the pre-send gate (`firstSubmittedAt` is empty), so nothing was
   * handed to a provider. Certainly not sent.
   */
  'ATTEMPT_NOT_SUBMITTED',
  /**
   * G11-A. Written by the recovery job or the gate: the attempt passed the
   * pre-send gate and its outcome was never recorded. The provider may have
   * accepted it. Uncertain.
   */
  'ATTEMPT_ABANDONED',
  /**
   * G11-A. The gate refused a repeat of an uncertain attempt because the
   * rebuilt request is not byte-identical to the one first handed to the
   * provider. Nothing was sent. Uncertain, and never retried.
   */
  'PAYLOAD_CHANGED',
  /**
   * G11-A. The gate or the recovery job refused a repeat of an uncertain
   * attempt because the safe idempotency window has passed (K2). Nothing was
   * sent. Uncertain, and never retried.
   */
  'IDEMPOTENCY_WINDOW_EXPIRED',
  'UNKNOWN',
] as const;

export type NotificationErrorCode = (typeof NOTIFICATION_ERROR_CODES)[number];

/**
 * The classes an adapter may raise.
 *
 * UNKNOWN is the dispatcher's own fallback, SOURCE_UNAVAILABLE is written
 * directly by the retry path and RECIPIENT_RELEASED by the dispatcher's own
 * guard — none may be claimed by a thrown error, so an adapter cannot dress a
 * transport failure up as one of them.
 */
const NON_RAISABLE_ERROR_CODES: ReadonlySet<NotificationErrorCode> = new Set<NotificationErrorCode>([
  'UNKNOWN',
  'SOURCE_UNAVAILABLE',
  'RECIPIENT_RELEASED',
  // G11-A: written only by the recovery job and the dispatcher's pre-send
  // gate. An adapter claiming one of these could turn a transport failure into
  // "certainly not sent" or into a refusal to ever retry.
  'ATTEMPT_NOT_SUBMITTED',
  'ATTEMPT_ABANDONED',
  'PAYLOAD_CHANGED',
  'IDEMPOTENCY_WINDOW_EXPIRED',
]);

const RAISABLE_ERROR_CODES: ReadonlySet<string> = new Set(
  NOTIFICATION_ERROR_CODES.filter((code) => !NON_RAISABLE_ERROR_CODES.has(code)),
);

/** Operator-facing wording. Says what class of thing went wrong, nothing more. */
export const NOTIFICATION_ERROR_LABELS: Record<NotificationErrorCode, string> = {
  TRANSPORT_UNAVAILABLE: 'Taşıma servisi kullanılamıyor',
  REJECTED: 'Alıcı reddedildi',
  TIMEOUT: 'Zaman aşımı',
  INVALID_RECIPIENT: 'Geçersiz alıcı',
  EMAIL_BRANDING_INCOMPLETE: 'Şirket ve e-posta ayarları eksik',
  EMAIL_PUBLIC_URL_INVALID: 'Uygulamanın public adresi e-postada kullanılamaz',
  SOURCE_UNAVAILABLE: 'Kaynak kayıt yeniden oluşturulamıyor',
  RECIPIENT_RELEASED: 'Alıcı hesabın e-posta adresi serbest bırakıldı; gönderilmedi',
  RATE_LIMITED: 'Sağlayıcı hız sınırı veya kota aşıldı; gönderilmedi',
  PROVIDER_ERROR: 'Sağlayıcı hatası veya bağlantı koptu; teslim belirsiz',
  IDEMPOTENCY_IN_PROGRESS: 'Aynı gönderim sağlayıcıda hâlâ işleniyor; teslim belirsiz',
  IDEMPOTENCY_CONFLICT: 'Sağlayıcı bu gönderimi daha önce almış; yeniden gönderilmez',
  ATTEMPT_NOT_SUBMITTED: 'Gönderim sağlayıcıya iletilmeden yarıda kaldı; gönderilmedi',
  ATTEMPT_ABANDONED: 'Gönderim yarıda kaldı; teslim edilmiş olabilir',
  PAYLOAD_CHANGED: 'İçerik ilk denemeden farklı; tekrar gönderilmedi',
  IDEMPOTENCY_WINDOW_EXPIRED: 'Güvenli tekrar süresi doldu; tekrar gönderilmedi',
  UNKNOWN: 'Bilinmeyen hata',
};

/**
 * Reads the failure class off a thrown error. Anything unrecognised — including
 * a plain Error whose message is the provider's own text — becomes UNKNOWN.
 */
export function classifyNotificationError(error: unknown): NotificationErrorCode {
  const candidate = (error as { errorCode?: unknown } | null)?.errorCode;
  if (typeof candidate === 'string' && RAISABLE_ERROR_CODES.has(candidate)) {
    return candidate as NotificationErrorCode;
  }

  return 'UNKNOWN';
}

/**
 * Read-side normaliser. A stored value outside the set is reported as UNKNOWN
 * rather than passed through, so the response can only ever carry one of the
 * constants above.
 */
export function normalizeStoredErrorCode(stored: string | null): NotificationErrorCode | null {
  if (!stored) {
    return null;
  }

  return (NOTIFICATION_ERROR_CODES as readonly string[]).includes(stored)
    ? (stored as NotificationErrorCode)
    : 'UNKNOWN';
}

export function notificationErrorLabel(code: NotificationErrorCode): string {
  return NOTIFICATION_ERROR_LABELS[code];
}

// ---------------------------------------------------------------------------
// G11-A — what a FAILED row says about delivery
// ---------------------------------------------------------------------------

/**
 * What a settled failure says about whether the message left the building.
 *
 * - `NOT_SENT`: nothing was handed to a provider, or the provider refused the
 *   request outright. Re-sending cannot produce a second copy.
 * - `UNCERTAIN`: the provider may have accepted it. A repeat is only safe under
 *   the same idempotency key, inside the safe window, with a byte-identical
 *   request — see the dispatcher's pre-send gate.
 * - `PROBABLY_DELIVERED`: the provider reported that this row's key was already
 *   used. Never re-sent.
 *
 * None of these is a delivery proof. SENT itself only means "accepted".
 */
export type DeliveryCertainty = 'NOT_SENT' | 'UNCERTAIN' | 'PROBABLY_DELIVERED';

/** Codes that are refusals before or at the provider, whatever the row's age. */
export const ALWAYS_NOT_SENT_CODES: readonly NotificationErrorCode[] = [
  'EMAIL_BRANDING_INCOMPLETE',
  'EMAIL_PUBLIC_URL_INVALID',
  'SOURCE_UNAVAILABLE',
  'RECIPIENT_RELEASED',
  'ATTEMPT_NOT_SUBMITTED',
  'INVALID_RECIPIENT',
  'RATE_LIMITED',
];
const ALWAYS_NOT_SENT: ReadonlySet<NotificationErrorCode> = new Set(ALWAYS_NOT_SENT_CODES);

/**
 * Codes that are refusals only when written by this build. Before G11-A,
 * TRANSPORT_UNAVAILABLE also covered 5xx and REJECTED also covered 409, so a
 * row carrying one of them without the gate's `firstSubmittedAt` evidence may
 * be either — and is treated as the riskier one.
 */
export const NOT_SENT_WITH_EVIDENCE_CODES: readonly NotificationErrorCode[] = ['TRANSPORT_UNAVAILABLE', 'REJECTED'];
const NOT_SENT_WITH_EVIDENCE: ReadonlySet<NotificationErrorCode> = new Set(NOT_SENT_WITH_EVIDENCE_CODES);

/**
 * The single authority on a failed row's delivery certainty. Every other
 * reader — retry eligibility, the gate, the projection, the screens — asks
 * this function.
 *
 * `firstSubmittedAt` is the gate's own evidence that this build classified
 * the row (it is written immediately before the request leaves).
 */
export function deliveryCertainty(row: {
  errorCode: string | null;
  firstSubmittedAt: Date | null;
  deliveryUncertainSince?: Date | null;
}): DeliveryCertainty {
  const code = normalizeStoredErrorCode(row.errorCode) ?? 'UNKNOWN';
  if (code === 'IDEMPOTENCY_CONFLICT') return 'PROBABLY_DELIVERED';
  // Sticky: once an outcome said the provider may have accepted this row, a
  // later refusal (a 429 on the repeat, a source that went away) does not make
  // the earlier attempt unsent.
  if (row.deliveryUncertainSince) return 'UNCERTAIN';
  if (ALWAYS_NOT_SENT.has(code)) return 'NOT_SENT';
  if (NOT_SENT_WITH_EVIDENCE.has(code)) return row.firstSubmittedAt ? 'NOT_SENT' : 'UNCERTAIN';
  return 'UNCERTAIN';
}

/**
 * Whether recording this class, written by the current build, says the
 * provider may have accepted the attempt — the writers set
 * `deliveryUncertainSince` when it does.
 */
export function codeLeavesDeliveryUncertain(code: NotificationErrorCode): boolean {
  return deliveryCertainty({ errorCode: code, firstSubmittedAt: new Date() }) !== 'NOT_SENT';
}
