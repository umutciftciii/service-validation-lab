import { NotificationChannel, NotificationStatus } from '@prisma/client';
import { SAFE_IDEMPOTENCY_WINDOW_MS } from '../notifications/notification-dispatcher.service';
import { deliveryCertainty, normalizeStoredErrorCode } from '../notifications/notification-errors';
import {
  isRetryableTransactionalTemplate,
  RETRYABLE_TRANSACTIONAL_TEMPLATES,
} from '../notifications/transactional-mail.service';

export { RETRYABLE_TRANSACTIONAL_TEMPLATES };

/**
 * Why a row may not be re-sent. A closed set: the read endpoint returns it and
 * the admin screen turns it into a sentence, so it must never carry free text.
 */
export const NOTIFICATION_RETRY_BLOCKS = [
  /** Not an e-mail. No SMS provider is wired, and codes are not reproducible. */
  'CHANNEL_NOT_EMAIL',
  /** PENDING or SENT. Only a failure is re-sent, and only once it has settled. */
  'STATUS_NOT_FAILED',
  /**
   * The message cannot be composed again — it carried a single-use token that
   * was never stored (password reset, e-mail verification, guest activation,
   * provider claim) or it predates the templates this build can rebuild.
   */
  'TEMPLATE_NOT_REPRODUCIBLE',
  /**
   * The row names no transition, so there is no source entity to rebuild from.
   * True of every row written before dedupe keys existed.
   */
  'NO_SOURCE_TRANSITION',
  /**
   * G11-A. The provider reported this row's idempotency key as already used:
   * something was accepted under it. Re-sending could only ever produce a
   * second copy.
   */
  'PROBABLY_DELIVERED',
  /**
   * G11-A. The last repeat was refused at the gate because the rebuilt message
   * was not byte-identical to the one first handed to the provider.
   */
  'PAYLOAD_CHANGED',
  /**
   * G11-A (K2). The attempt may have been accepted and the safe idempotency
   * window since its first submission has passed. Never re-sent.
   */
  'RETRY_WINDOW_EXPIRED',
  /**
   * G11-A. The attempt may have been accepted and the row carries nothing to
   * prove a repeat would be identical (no submission time or no digest — every
   * uncertain row written before G11-A).
   */
  'PAYLOAD_UNVERIFIABLE',
] as const;

export type NotificationRetryBlock = (typeof NOTIFICATION_RETRY_BLOCKS)[number];

/** Operator-facing wording, in the terms the screen has to explain. */
export const NOTIFICATION_RETRY_BLOCK_LABELS: Record<NotificationRetryBlock, string> = {
  CHANNEL_NOT_EMAIL: 'Yalnız e-posta bildirimleri yeniden gönderilebilir.',
  STATUS_NOT_FAILED: 'Yalnız başarısız bildirimler yeniden gönderilebilir.',
  TEMPLATE_NOT_REPRODUCIBLE:
    'Bu bildirim tek kullanımlık bir bağlantı taşıyordu ve yeniden oluşturulamaz. Kullanıcının yeni bir istek başlatması gerekir.',
  NO_SOURCE_TRANSITION: 'Bu kayıt hangi işleme ait olduğunu taşımıyor.',
  PROBABLY_DELIVERED:
    'Sağlayıcı bu e-postayı daha önce almış. Yeniden gönderim ikinci bir kopya üretebilir.',
  PAYLOAD_CHANGED:
    'E-posta içeriği ilk denemeden bu yana değişmiş. Belirsiz bir gönderim farklı içerikle tekrarlanmaz.',
  RETRY_WINDOW_EXPIRED:
    'Bu e-posta teslim edilmiş olabilir ve güvenli tekrar süresi (23 saat) doldu. Sağlayıcı panelinde kontrol edin.',
  PAYLOAD_UNVERIFIABLE:
    'Bu e-posta teslim edilmiş olabilir ve kayıt, tekrarın aynı içerikle yapılacağını kanıtlayamıyor.',
};

export type RetryCandidate = {
  channel: NotificationChannel;
  status: NotificationStatus;
  template: string;
  dedupeKey: string | null;
  errorCode: string | null;
  firstSubmittedAt: Date | null;
  payloadDigest: string | null;
  deliveryUncertainSince?: Date | null;
};

export type NotificationRetryEligibility =
  | { retryable: true; block: null }
  | { retryable: false; block: NotificationRetryBlock };

/**
 * Whether one audit row may be re-sent.
 *
 * The single authority on the question. The read projection calls it to decide
 * whether the screen shows a "Yeniden gönder" control, and the retry endpoint
 * calls it again before doing anything — a control that is never rendered is
 * not a check, and the endpoint takes only a log id precisely so that this
 * function, not the caller, decides what happens.
 *
 * The order of the checks is the order an operator would ask the questions, and
 * it puts reproducibility ahead of status on purpose: a failed password reset
 * must be refused because it carries a token, not because of anything about its
 * state, and that is what the message needs to say.
 */
export function notificationRetryEligibility(
  row: RetryCandidate,
  now: Date = new Date(),
): NotificationRetryEligibility {
  if (row.channel !== NotificationChannel.EMAIL) {
    return { retryable: false, block: 'CHANNEL_NOT_EMAIL' };
  }

  if (!isRetryableTransactionalTemplate(row.template)) {
    return { retryable: false, block: 'TEMPLATE_NOT_REPRODUCIBLE' };
  }

  if (!row.dedupeKey) {
    return { retryable: false, block: 'NO_SOURCE_TRANSITION' };
  }

  // Strict. PENDING is either a send in flight or a retry another operator is
  // running right now; SENT is done. Only a settled failure is offered, and
  // the endpoint re-checks it inside a conditional update so two clicks cannot
  // both pass this line.
  if (row.status !== NotificationStatus.FAILED) {
    return { retryable: false, block: 'STATUS_NOT_FAILED' };
  }

  // G11-A: what the failure says about delivery decides the rest.
  const certainty = deliveryCertainty(row);
  if (certainty === 'PROBABLY_DELIVERED') {
    return { retryable: false, block: 'PROBABLY_DELIVERED' };
  }
  if (certainty === 'NOT_SENT') {
    return { retryable: true, block: null };
  }

  const code = normalizeStoredErrorCode(row.errorCode);
  if (code === 'PAYLOAD_CHANGED') {
    return { retryable: false, block: 'PAYLOAD_CHANGED' };
  }
  if (code === 'IDEMPOTENCY_WINDOW_EXPIRED') {
    return { retryable: false, block: 'RETRY_WINDOW_EXPIRED' };
  }
  if (!row.firstSubmittedAt || !row.payloadDigest) {
    return { retryable: false, block: 'PAYLOAD_UNVERIFIABLE' };
  }
  if (now.getTime() - row.firstSubmittedAt.getTime() >= SAFE_IDEMPOTENCY_WINDOW_MS) {
    return { retryable: false, block: 'RETRY_WINDOW_EXPIRED' };
  }

  return { retryable: true, block: null };
}

/** When the safe window of an uncertain row closes; null for every other row. */
export function retryWindowEndsAt(row: RetryCandidate): Date | null {
  if (row.status !== NotificationStatus.FAILED || !row.firstSubmittedAt) return null;
  if (deliveryCertainty(row) !== 'UNCERTAIN') return null;
  return new Date(row.firstSubmittedAt.getTime() + SAFE_IDEMPOTENCY_WINDOW_MS);
}
