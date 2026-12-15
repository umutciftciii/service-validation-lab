import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { isPublicUrlDeliverable, publicUrlIssues } from '../../common/public-urls';
import { EmailBrandingService } from './email-branding.service';
import { renderEmail } from './email-template';
import { RECIPIENT_HIDDEN_LABEL, maskEmail } from './mask';
import { NotificationErrorCode } from './notification-errors';
import {
  NotificationMessage,
  notificationPayloadDigest,
  NotificationPort,
  NotificationSendResult,
  NotificationSubmitGate,
} from './notification.port';
import { RESEND_EMAILS_ENDPOINT, readResendConfig } from './resend.config';

/** The slice of `fetch` this adapter uses. Kept narrow so a test can stand in. */
export type ResendFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<ResendResponse>;

export type ResendResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  /** Read only for a 409, and only to pick the idempotency sub-type (G11-A). */
  text?: () => Promise<string>;
  /** Read only for a 409's declared length, before its body is read. */
  headers?: { get: (name: string) => string | null };
  /** Read only for a 409, through a reader that stops at the size cap. */
  body?: { getReader: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel: () => Promise<void> } } | null;
};

/** Injection token for the fetch implementation; unbound in the real graph. */
export const RESEND_FETCH = Symbol('RESEND_FETCH');

/**
 * The delivering e-mail transport: a typed HTTP client for Resend's
 * `POST /emails`.
 *
 * Written against `fetch` rather than the official SDK on purpose. This
 * repository carries no HTTP client and no provider SDK; one endpoint, one JSON
 * body and one header is not enough surface to justify a dependency that would
 * bring its own retry, logging and error-shape opinions into a path whose whole
 * design is about what must *not* be logged.
 *
 * What this adapter refuses to do is as much of its contract as what it does:
 *
 * - The API key exists in one place, the Authorization header. It is never
 *   logged, never put in an error and never returned.
 * - A failed response's body is never read. Providers echo the destination
 *   address, the subject and sometimes the payload back in validation errors,
 *   and this adapter's errors travel to NotificationLog. Only the HTTP status
 *   is used, and only to pick one of the closed error classes — with one
 *   bounded exception (G11-A): a 409's top-level `name`, compared against an
 *   allow-list to tell the two idempotency sub-types apart, and never kept.
 * - The recipient appears in a log line only masked, and the rendered bodies —
 *   which contain the single-use action URL — are never logged at all.
 *
 * Open and click tracking are off for this domain in Resend, and nothing here
 * asks for them: no tracking fields are sent and the action link is a plain
 * anchor to the application's own URL, so a security link is never rewritten
 * through a redirector.
 */
@Injectable()
export class ResendNotificationAdapter extends NotificationPort {
  override readonly usesSubmitGate = true;
  private readonly logger = new Logger('ResendNotification');
  private readonly fetchImpl: ResendFetch;

  constructor(
    @Inject(EmailBrandingService) private readonly branding: EmailBrandingService,
    @Optional() @Inject(RESEND_FETCH) fetchImpl?: ResendFetch,
  ) {
    super();
    this.fetchImpl =
      fetchImpl ??
      ((input, init) => globalThis.fetch(input, init) as unknown as Promise<ResendResponse>);
  }

  async send(message: NotificationMessage, gate?: NotificationSubmitGate): Promise<NotificationSendResult> {
    // Read per send, like every other configuration switch in this module, so a
    // rotated key takes effect without a redeploy of the process's assumptions.
    const config = readResendConfig();

    // Two refusals, in the order the defects nest: a message whose links cannot
    // be opened is unusable whatever the footer says.
    this.requireUsablePublicUrls(message);
    const rendered = renderEmail(message, await this.resolveBranding(message.template));

    const body: ResendEmailRequest = {
      from: config.from,
      to: [message.to],
      subject: message.subject,
      text: rendered.text,
      html: rendered.html,
      // Omitted rather than sent empty when the message names none: the field
      // is absent from every payload but the support-ticket family, and a
      // present-but-empty header is a header a provider may still act on.
      ...(message.replyTo ? { reply_to: message.replyTo } : {}),
    };
    // Serialized once: the bytes the gate's digest is computed over are the
    // bytes that leave, so "the same request" is a fact rather than a claim.
    const serialized = JSON.stringify(body);

    // G11-A: the last moment a send can still be stopped. Everything local that
    // could refuse the message has run; nothing has left yet. A gate that
    // rejects ends the send here, and its error propagates unchanged.
    await gate?.(notificationPayloadDigest(serialized));

    const response = await this.post(config.apiKey, config.timeoutMs, serialized, message.idempotencyKey);

    if (!response.ok) {
      const errorCode =
        response.status === 409 ? await classifyConflict(response) : classifyStatus(response.status);
      throw new ResendSendError(errorCode, response.status);
    }

    const providerMessageId = await readMessageId(response);

    this.logger.log(`[${message.template}] accepted by resend for ${
        message.recipientLogPolicy === 'hidden' ? RECIPIENT_HIDDEN_LABEL : maskEmail(message.to)
      }`);

    return { providerMessageId };
  }

  /**
   * Refuses a message whose links a recipient could not open.
   *
   * Every template embeds the logo, and most carry a call to action as well, so
   * a deployment whose public address cannot be put in front of a recipient has
   * nothing it can render honestly. The check used to exempt the one link-free
   * legacy message; that message prints the logo now like every other, so the
   * exemption is gone with it.
   *
   * The log line names the variable and the class of defect and stops there —
   * no recipient, no token, no URL. A base URL is not a credential, but this
   * line sits next to a masked recipient in the same stream, and a value that
   * turned out to be a pasted secret must not be the thing that writes it down.
   */
  private requireUsablePublicUrls(message: NotificationMessage): void {
    if (isPublicUrlDeliverable()) {
      return;
    }

    const issues = publicUrlIssues();
    this.logger.error(
      `[${message.template}] not sent: this deployment's public address cannot be used in a ` +
        `message (${issues.map(({ source, issue }) => `${source}=${issue}`).join(', ')}). ` +
        'Set WEB_APP_URL to the https origin the application is served from.',
    );

    throw new EmailPublicUrlInvalidError(issues.map(({ issue }) => issue));
  }

  /**
   * The footer, or a refusal.
   *
   * This is the last point at which a half-filled message can still be stopped.
   * Every template prints the company footer, so an unpublishable settings row
   * ends the send here — before the request body is built, before anything
   * reaches Resend, and therefore before anybody can receive an e-mail telling
   * them to write to a placeholder.
   *
   * The three formerly-plain templates are gated by this too now. They used to
   * be exempt because they printed no company details and gating them would
   * have taken a mailbox-ownership flow offline over a value they never showed;
   * they show it today, so the exemption no longer describes anything true.
   *
   * The thrown error carries only the class and the named issues. Those are a
   * closed vocabulary about this deployment's own configuration — no address,
   * no company value, nothing a recipient supplied — so they are safe to record
   * on the audit row the dispatcher is about to mark FAILED.
   */
  private async resolveBranding(template: NotificationMessage['template']) {
    const resolution = await this.branding.resolve();
    if (!resolution.complete) {
      this.logger.error(
        `[${template}] not sent: company e-mail settings are incomplete (${resolution.issues.join(', ')}). ` +
          'Set them in the admin panel under Şirket ve E-posta Ayarları.',
      );
      throw new EmailBrandingIncompleteError(resolution.issues);
    }

    return resolution.branding;
  }

  /**
   * `idempotencyKey` travels as Resend's `Idempotency-Key` header. Resend
   * answers a repeat of the same key with the original response rather than
   * sending again, which is what makes a retry of a timed-out send safe: the
   * one case where "it failed" and "it was delivered" are indistinguishable
   * locally is resolved by the provider, not guessed at here.
   *
   * The header is a plain opaque id (see NotificationMessage.idempotencyKey).
   * It is omitted rather than invented when the caller has none.
   */
  private async post(
    apiKey: string,
    timeoutMs: number,
    body: string,
    idempotencyKey?: string,
  ): Promise<ResendResponse> {
    try {
      return await this.fetchImpl(RESEND_EMAILS_ENDPOINT, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body,
        // A hung socket must not hold a scheduler run or the HTTP request that
        // triggered the send.
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ResendSendError(classifyTransportFailure(error));
    }
  }
}

type ResendEmailRequest = {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  /** Resend's own spelling. Present only for messages that expect an answer. */
  reply_to?: string;
};

/**
 * Carries a failure class and, when there was one, the HTTP status. Deliberately
 * nothing else: no recipient, no body, no key. {@link classifyNotificationError}
 * reads `errorCode` off it and the dispatcher stores only that.
 */
/**
 * Raised instead of sending, when this deployment's public address cannot be
 * put in front of a recipient.
 *
 * Deliberately a different class and a different code from the branding
 * refusal: one is fixed in the admin panel, the other in the environment, and
 * an operator reading NotificationLog should not have to guess which.
 */
export class EmailPublicUrlInvalidError extends Error {
  readonly errorCode: NotificationErrorCode = 'EMAIL_PUBLIC_URL_INVALID';

  constructor(readonly issues: readonly string[]) {
    super('The public base URL cannot be used in a delivered message; nothing was sent.');
    this.name = 'EmailPublicUrlInvalidError';
  }
}

/**
 * Raised instead of sending, when the company footer cannot be filled in.
 *
 * `errorCode` is what NotificationLog records, so the audit row names the cause
 * an operator can actually fix rather than a generic UNKNOWN. `issues` is the
 * same closed vocabulary the admin screen shows, kept on the error for the log
 * line — it is never returned over HTTP and never reaches a recipient.
 */
export class EmailBrandingIncompleteError extends Error {
  readonly errorCode: NotificationErrorCode = 'EMAIL_BRANDING_INCOMPLETE';

  constructor(readonly issues: readonly string[]) {
    super('Company e-mail settings are incomplete; nothing was sent.');
    this.name = 'EmailBrandingIncompleteError';
  }
}

export class ResendSendError extends Error {
  readonly errorCode: NotificationErrorCode;
  readonly status: number | null;

  constructor(errorCode: NotificationErrorCode, status: number | null = null) {
    super(status === null ? `Resend send failed (${errorCode})` : `Resend send failed (HTTP ${status})`);
    this.errorCode = errorCode;
    this.status = status;
    this.name = 'ResendSendError';
  }
}

/**
 * Maps a response status onto the closed set of failure classes.
 *
 * The mapping is coarse on purpose: it separates "this deployment is
 * misconfigured or the provider is down" from "this particular address will
 * never work", because that is the only distinction an operator reading
 * NotificationLog can act on.
 */
function classifyStatus(status: number): NotificationErrorCode {
  if (status === 408 || status === 504) {
    return 'TIMEOUT';
  }

  // A bad, revoked or suspended key. Refused before anything was accepted.
  if (status === 401 || status === 403) {
    return 'TRANSPORT_UNAVAILABLE';
  }

  // The team's rate limit or its sending quota. G11-A gives it its own class
  // so a later automatic retry can tell "slow down" from "misconfigured".
  // Refused, so certainly not sent.
  if (status === 429) {
    return 'RATE_LIMITED';
  }

  // The provider failed while handling the request. It may have accepted the
  // message first, so this is uncertain and never safe (K3).
  if (status >= 500) {
    return 'PROVIDER_ERROR';
  }

  // Resend answers 422 for a payload it validated and refused, and the only
  // caller-supplied field that can be invalid here is the address.
  if (status === 422) {
    return 'INVALID_RECIPIENT';
  }

  if (status >= 400) {
    return 'REJECTED';
  }

  return 'UNKNOWN';
}

/** The most of a 409 body this adapter will read. */
const CONFLICT_BODY_MAX_CHARS = 4096;

/**
 * Picks the idempotency sub-type of a 409 (G11-A).
 *
 * The one place a failed response's body is read, and it is read for one
 * thing: the top-level `name`, compared against a closed allow-list. No other
 * field is looked at, and neither the body nor the name is logged, stored or
 * put on the error — a provider's error body may echo the address or subject.
 *
 * Anything this build cannot name — an unreadable, oversized or unexpected
 * body — gets the conservative answer, IDEMPOTENCY_CONFLICT, which is never
 * re-sent. Neither sub-type is SENT.
 */
async function classifyConflict(response: ResendResponse): Promise<NotificationErrorCode> {
  // A body that declares itself oversized is not read at all.
  const declared = Number(response.headers?.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > CONFLICT_BODY_MAX_CHARS) {
    return 'IDEMPOTENCY_CONFLICT';
  }

  let payload: unknown;
  try {
    if (response.body) {
      const raw = await readBounded(response.body, CONFLICT_BODY_MAX_CHARS);
      if (raw === null) {
        return 'IDEMPOTENCY_CONFLICT';
      }
      payload = JSON.parse(raw);
    } else if (response.text) {
      const raw = await response.text();
      if (raw.length > CONFLICT_BODY_MAX_CHARS) {
        return 'IDEMPOTENCY_CONFLICT';
      }
      payload = JSON.parse(raw);
    } else {
      payload = await response.json();
    }
  } catch {
    return 'IDEMPOTENCY_CONFLICT';
  }

  const name = (payload as { name?: unknown } | null)?.name;
  if (name === 'concurrent_idempotent_requests') {
    return 'IDEMPOTENCY_IN_PROGRESS';
  }

  return 'IDEMPOTENCY_CONFLICT';
}

/**
 * Reads at most `maxBytes` of a body and stops — cancelling the stream —
 * the moment it would exceed them. Null when it does.
 */
async function readBounded(
  body: NonNullable<ResendResponse['body']>,
  maxBytes: number,
): Promise<string | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/**
 * Socket error codes that mean the request never left this host: no
 * connection was made, so nothing can have been accepted.
 */
const PRE_CONNECT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function classifyTransportFailure(error: unknown): NotificationErrorCode {
  const name = (error as { name?: unknown } | null)?.name;

  // AbortSignal.timeout aborts with a TimeoutError; an explicit abort would be
  // an AbortError. Both mean the send ran out of time — the request may still
  // have been accepted, so this is uncertain (K3).
  if (name === 'TimeoutError' || name === 'AbortError') {
    return 'TIMEOUT';
  }

  // fetch wraps the socket error as `cause`. Only its code is read.
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : null;
  if (code && PRE_CONNECT_ERROR_CODES.has(code)) {
    return 'TRANSPORT_UNAVAILABLE';
  }

  // A connection that broke after it was made, or a failure this build cannot
  // place. The request may have been accepted: uncertain, never safe.
  return 'PROVIDER_ERROR';
}

/**
 * Reads the provider's identifier for the accepted message.
 *
 * A success body that is missing, malformed or shaped unexpectedly is not a
 * failure — the mail was accepted — so the send stays SENT with no id rather
 * than being reported as unsent. Anything that is not a plain opaque identifier
 * is dropped: the id is stored and later shown to an operator, and a provider
 * that echoed the address back must not be able to put it there.
 */
async function readMessageId(response: ResendResponse): Promise<string | null> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }

  const id = (payload as { id?: unknown } | null)?.id;
  if (typeof id !== 'string') {
    return null;
  }

  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) ? id : null;
}
