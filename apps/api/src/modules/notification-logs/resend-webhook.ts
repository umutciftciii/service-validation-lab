import { createHmac, timingSafeEqual } from 'node:crypto';
import { NotificationDeliveryStatus } from '@prisma/client';

/**
 * F4 — Resend's signed delivery reports (Svix scheme).
 *
 * The signature covers `<svix-id>.<svix-timestamp>.<exact body>`, keyed with
 * the base64 half of the `whsec_…` secret. The header may carry several
 * space-separated `v1,<base64>` values while a secret is being rotated; any one
 * matching is enough. The timestamp is signed too, and one far from now is a
 * replay.
 */
const TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
const SECRET_PATTERN = /^whsec_([A-Za-z0-9+/]{16,}={0,2})$/;

/** The webhook secret, or null where this deployment receives no reports. A malformed one stops the boot. */
export function readResendWebhookSecret(): Buffer | null {
  const raw = process.env.RESEND_WEBHOOK_SECRET?.trim();
  if (!raw) return null;
  const match = SECRET_PATTERN.exec(raw);
  if (!match) {
    throw new Error(
      'RESEND_WEBHOOK_SECRET does not have the shape of a signing secret (expected the "whsec_…" form). ' +
        'The value itself is deliberately not shown.',
    );
  }
  return Buffer.from(match[1]!, 'base64');
}

export type SvixHeaders = { id?: unknown; timestamp?: unknown; signature?: unknown };

/** The event id when the delivery is genuine, otherwise null. Nothing is parsed before this passes. */
export function verifyResendSignature(
  rawBody: Buffer | undefined,
  headers: SvixHeaders,
  secret: Buffer,
  now: Date = new Date(),
): string | null {
  const { id, timestamp, signature } = headers;
  if (
    !rawBody?.length ||
    typeof id !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
    typeof timestamp !== 'string' ||
    !/^\d{1,12}$/.test(timestamp) ||
    typeof signature !== 'string'
  ) {
    return null;
  }
  if (Math.abs(now.getTime() - Number(timestamp) * 1000) > TIMESTAMP_TOLERANCE_MS) return null;

  const expected = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(rawBody).digest();
  const genuine = signature.split(' ').some((candidate) => {
    const [version, value] = candidate.split(',');
    if (version !== 'v1' || !value) return false;
    const received = Buffer.from(value, 'base64');
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
  return genuine ? id : null;
}

const STATUS_BY_EVENT: Record<string, NotificationDeliveryStatus> = {
  'email.delivery_delayed': NotificationDeliveryStatus.DELAYED,
  'email.delivered': NotificationDeliveryStatus.DELIVERED,
  'email.failed': NotificationDeliveryStatus.FAILED,
  'email.suppressed': NotificationDeliveryStatus.SUPPRESSED,
  'email.bounced': NotificationDeliveryStatus.BOUNCED,
  'email.complained': NotificationDeliveryStatus.COMPLAINED,
};

const BOUNCE_TYPES = new Set(['Permanent', 'Transient', 'Undetermined']);

export type DeliveryReport = {
  status: NotificationDeliveryStatus;
  providerMessageId: string;
  bounceType: string | null;
  occurredAt: Date;
};

/**
 * What a genuine delivery says, or null when there is nothing to record: an
 * event this application does not follow ("sent", opens, clicks), or bytes
 * that are not an event. The address, the subject and the provider's own
 * explanation are in the payload and are never read.
 */
export function readDeliveryReport(rawBody: Buffer): DeliveryReport | null {
  let payload: { type?: unknown; created_at?: unknown; data?: { email_id?: unknown; bounce?: { type?: unknown } } } | null;
  try {
    payload = JSON.parse(rawBody.toString('utf8')) as typeof payload;
  } catch {
    return null;
  }
  const type = typeof payload?.type === 'string' ? payload.type : '';
  const status = Object.hasOwn(STATUS_BY_EVENT, type) ? STATUS_BY_EVENT[type] : undefined;
  const providerMessageId = payload?.data?.email_id;
  const occurredAt = new Date(typeof payload?.created_at === 'string' ? payload.created_at : Number.NaN);
  if (
    !status ||
    typeof providerMessageId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(providerMessageId) ||
    Number.isNaN(occurredAt.getTime())
  ) {
    return null;
  }
  const bounceType = payload?.data?.bounce?.type;
  return {
    status,
    providerMessageId,
    bounceType:
      status === NotificationDeliveryStatus.BOUNCED && typeof bounceType === 'string' && BOUNCE_TYPES.has(bounceType)
        ? bounceType
        : null,
    occurredAt,
  };
}
