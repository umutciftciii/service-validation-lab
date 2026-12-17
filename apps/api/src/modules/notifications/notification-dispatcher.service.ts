import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotificationChannel, NotificationStatus, Prisma } from '@prisma/client';
import { isReleasedEmail } from '../../common/released-customer-email';
import { PrismaService } from '../../prisma/prisma.service';
import { maskEmail, maskPhone } from './mask';
import {
  classifyNotificationError,
  codeLeavesDeliveryUncertain,
  NotificationErrorCode,
} from './notification-errors';
import { NotificationMessage, NotificationPort, NotificationSubmitGate } from './notification.port';
import { SmsMessage, SmsPort } from './sms.port';

export type DispatchContext = {
  requestId?: string | null;
  userId?: string | null;
  /**
   * The provider application a message is about. Set on messages that have no
   * account behind them yet — a claim invitation goes out before anybody owns
   * the application, so `userId` cannot carry the link.
   */
  providerId?: string | null;
};

/**
 * The context {@link NotificationDispatcher.sendEmailOnce} takes.
 *
 * `dedupeKey` names the state transition this message belongs to, as a short
 * opaque string built from ids and timestamps — "offer-accepted:<offerId>". The
 * audit row carries it, the database holds a unique index on
 * (template, dedupeKey), and a second attempt for the same transition is
 * refused before anything is sent. That is what stops a retried request, a
 * re-run fan-out or a double-clicked admin action from mailing the same person
 * twice.
 *
 * Messages that are *meant* to repeat — a fresh verification link the recipient
 * asked for again — go through the plain `sendEmail` instead.
 */
export type DedupedDispatchContext = DispatchContext & { dedupeKey: string };

export type DispatchOutcome = {
  logId: string;
  /**
   * PENDING only when this attempt lost the row to another owner (a recovery
   * job that settled it, a sweep that re-claimed it) before anything was sent:
   * the row's outcome is that owner's to record.
   */
  status: NotificationStatus;
  errorCode: string | null;
};

/**
 * G11-A. How long after a row's first submission a repeat may still lean on the
 * provider's idempotency key. Resend keeps a key for 24 hours; an hour is left
 * for clock skew and for the time a request spends in flight (K2).
 */
export const SAFE_IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;

/**
 * G11-A. What the attempt about to run knows about the row's previous one.
 *
 * - `FIRST`: none has been submitted (or none recorded a submission).
 * - `NOT_SENT`: the previous one was settled as certainly not sent.
 * - `UNCERTAIN`: the previous one may have been accepted — a settled uncertain
 *   failure an operator re-sends, or a PENDING row a sweep re-claims after its
 *   lease ran out.
 */
export type AttemptPrior = 'FIRST' | 'NOT_SENT' | 'UNCERTAIN';

/**
 * MAIL-RELIABILITY-001. The pauses before a message that cannot be rebuilt is
 * offered again. Short, because somebody is waiting on a screen for the link.
 */
export const QUICK_RETRY_DELAYS_MS = [500, 1_500];

/** No quick repeat once the first try took this long: the caller has waited enough. */
const QUICK_RETRY_BUDGET_MS = 5_000;

/** Classes another try a moment later can cure. */
const QUICK_RETRY_CODES: ReadonlySet<NotificationErrorCode> = new Set<NotificationErrorCode>([
  'RATE_LIMITED',
  'PROVIDER_ERROR',
  'IDEMPOTENCY_IN_PROGRESS',
]);

/** One attempt's ownership of a row: the claim it holds and what came before. */
export type AttemptClaim = { claimedAt: Date; prior: AttemptPrior };

/** The codes the pre-send gate may close an attempt with. */
type GateCloseCode = Extract<
  NotificationErrorCode,
  'PAYLOAD_CHANGED' | 'IDEMPOTENCY_WINDOW_EXPIRED' | 'ATTEMPT_ABANDONED'
>;

/**
 * Raised by the dispatcher's pre-send gate to stop an attempt before anything
 * leaves. `errorCode` null means the attempt no longer owns the row, and
 * nothing is written for it at all.
 */
export class NotificationGateClosedError extends Error {
  constructor(readonly gateCode: GateCloseCode | null) {
    super(gateCode ? `Send refused at the pre-send gate (${gateCode})` : 'Send refused: the row is no longer owned');
    this.name = 'NotificationGateClosedError';
  }
}

/**
 * What a de-duplicated send reports.
 *
 * `DUPLICATE` is not a failure: it means this exact state transition had
 * already produced a message, so nothing was sent and nothing needed to be. A
 * caller counting deliveries must distinguish it from SENT; a caller deciding
 * whether to warn an operator must not. No row is written for it, so there is
 * no log id to hand back.
 */
export type DedupedDispatchOutcome =
  | DispatchOutcome
  | { logId: null; status: 'DUPLICATE'; errorCode: null };

/**
 * Writes the audit row and performs the send.
 *
 * Two rules shape this service:
 *
 * 1. It never throws. A transport failure must not roll back the business
 *    transaction that asked for the message — an issued verification code is
 *    still valid even if the SMS never left the building. The caller reads the
 *    returned status instead.
 * 2. The audit row is written *before* the send, so a crash mid-send still
 *    leaves a PENDING trace rather than no trace at all.
 *
 * Nothing that could be replayed is stored: no code, token, action URL or
 * message body, and the recipient only ever appears masked.
 *
 * A failure is repeated in one of two places. A message nothing can rebuild
 * later — it carries a single-use link or a code that is stored nowhere, or its
 * template has no composer — is repeated on the spot, a bounded number of times ({@link QUICK_RETRY_DELAYS_MS}). Every other message is settled
 * FAILED and repeated later, by the `notification-delivery` job on a bounded
 * schedule or by an operator, through {@link
 * NotificationDispatcher.resendExistingEmail}: one existing row, re-sent under
 * that row's own idempotency key. It creates no notification identity of its own — no new
 * log row, no new dedupeKey — so "one message per real transition" survives it,
 * and a timeout that actually delivered is de-duplicated by the provider rather
 * than delivered twice.
 */
@Injectable()
export class NotificationDispatcher {
  private readonly logger = new Logger('NotificationDispatcher');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotificationPort) private readonly email: NotificationPort,
    @Inject(SmsPort) private readonly sms: SmsPort,
  ) {}

  async sendEmail(
    message: NotificationMessage,
    context: DispatchContext = {},
  ): Promise<DispatchOutcome> {
    const outcome = await this.dispatch(
      NotificationChannel.EMAIL,
      message.template,
      maskEmail(message.to),
      context,
      null,
      this.repeatingSender(this.emailSender(message), message.template),
      message.to,
    );

    // Unreachable without a dedupe key, and narrowed rather than cast so it
    // stays unreachable if the branch above ever changes.
    if (outcome.status === 'DUPLICATE') {
      throw new Error('A send without a dedupe key cannot be a duplicate.');
    }

    return outcome;
  }

  /**
   * Sends at most one message per state transition. See
   * {@link DedupedDispatchContext}. `repeatNow` is for a message nothing can
   * rebuild later: a passing failure is repeated on the spot instead.
   */
  sendEmailOnce(
    message: NotificationMessage,
    context: DedupedDispatchContext,
    options: { repeatNow?: boolean } = {},
  ): Promise<DedupedDispatchOutcome> {
    const sender = this.emailSender(message);
    return this.dispatch(
      NotificationChannel.EMAIL,
      message.template,
      maskEmail(message.to),
      context,
      context.dedupeKey,
      options.repeatNow ? this.repeatingSender(sender, message.template) : sender,
      message.to,
    );
  }

  async sendSms(message: SmsMessage, context: DispatchContext = {}): Promise<DispatchOutcome> {
    const outcome = await this.dispatch(
      NotificationChannel.SMS,
      message.template,
      maskPhone(message.to),
      context,
      null,
      // No SMS provider is wired yet, and none of the stand-ins de-duplicate,
      // so nothing is derived here rather than passing a key nobody reads.
      // The SMS port has no gate of its own: the dispatcher records the
      // submission itself, digest-less, right before handing the code over.
      { usesGate: false, send: () => this.sms.send(message) },
    );

    if (outcome.status === 'DUPLICATE') {
      throw new Error('A send without a dedupe key cannot be a duplicate.');
    }

    return outcome;
  }

  private emailSender(message: NotificationMessage): Sender {
    return {
      usesGate: this.email.usesSubmitGate,
      send: (logId, gate) =>
        this.email.send({ ...message, idempotencyKey: notificationIdempotencyKey(logId) }, gate),
    };
  }

  /**
   * The same message under the same idempotency key, offered again after a
   * passing failure. The pre-send gate is asked every time, so a repeat is
   * byte-identical and the row still this attempt's.
   */
  private repeatingSender(sender: Sender, template: string): Sender {
    if (!sender.usesGate) return sender;
    return {
      usesGate: true,
      send: async (logId, gate) => {
        const startedAt = Date.now();
        for (let repeats = 0; ; repeats += 1) {
          try {
            return await sender.send(logId, gate);
          } catch (error) {
            const delay = QUICK_RETRY_DELAYS_MS[repeats];
            const errorCode = classifyNotificationError(error);
            if (
              error instanceof NotificationGateClosedError ||
              delay === undefined ||
              !QUICK_RETRY_CODES.has(errorCode) ||
              Date.now() - startedAt > QUICK_RETRY_BUDGET_MS
            ) {
              throw error;
            }
            this.logger.warn(`${template} will be offered again: ${errorCode}`);
            await this.prisma.notificationLog.updateMany({
              where: { id: logId, status: NotificationStatus.PENDING },
              data: {
                attemptCount: { increment: 1 },
                ...(codeLeavesDeliveryUncertain(errorCode) ? { deliveryUncertainSince: new Date() } : {}),
              },
            });
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
      },
    };
  }

  private async dispatch(
    channel: NotificationChannel,
    template: string,
    maskedRecipient: string,
    context: DispatchContext,
    dedupeKey: string | null,
    sender: Sender,
    emailTo: string | null = null,
  ): Promise<DedupedDispatchOutcome> {
    let log: { id: string };
    // The claim this first attempt holds. Written on the row it creates, so the
    // gate and the outcome write can tell this attempt from any later owner.
    const claimedAt = new Date();

    try {
      log = await this.prisma.notificationLog.create({
        data: {
          channel,
          template,
          maskedRecipient,
          status: NotificationStatus.PENDING,
          requestId: context.requestId ?? null,
          userId: context.userId ?? null,
          providerId: context.providerId ?? null,
          dedupeKey,
          lastAttemptAt: claimedAt,
        },
        select: { id: true },
      });
    } catch (error) {
      // The unique index on (template, dedupeKey) rejected the row, so this
      // transition has already produced a message. Nothing is sent: the whole
      // point of the key is that the database, not the caller's bookkeeping,
      // decides whether a second attempt is a duplicate.
      if (dedupeKey && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { logId: null, status: 'DUPLICATE', errorCode: null };
      }

      throw error;
    }

    return this.attempt(log.id, { claimedAt, prior: 'FIRST' }, channel, template, maskedRecipient, sender, emailTo);
  }

  /**
   * Re-sends an existing audit row, without creating a second one.
   *
   * The caller owns the transition into this method: it has already moved the
   * row into PENDING in a single conditional update that stamped
   * `lastAttemptAt = claim.claimedAt`, so exactly one caller holds the row and
   * no new notification identity — no new id, no new dedupeKey — comes into
   * existence. This method performs the send, through the pre-send gate, and
   * records its outcome on the row it was given.
   *
   * The idempotency key is derived from that row's id, so the retry is offered
   * to the provider under the same name the first attempt used.
   */
  resendExistingEmail(
    logId: string,
    message: NotificationMessage,
    maskedRecipient: string,
    claim: AttemptClaim,
  ): Promise<DispatchOutcome> {
    return this.attempt(
      logId,
      claim,
      NotificationChannel.EMAIL,
      message.template,
      maskedRecipient,
      this.emailSender(message),
      message.to,
    );
  }

  /**
   * Runs one attempt against a row that already exists and that this attempt
   * claimed.
   *
   * G11-A's three rules for what gets written:
   *
   * - **SENT is written unconditionally.** The provider accepted the message;
   *   that is true whoever owns the row now. If the write itself fails, the row
   *   stays PENDING with its submission recorded, and the recovery job settles
   *   it as uncertain — a repeat inside the window is answered from the
   *   provider's idempotency cache. It used to be marked FAILED/UNKNOWN, which
   *   read as "not sent".
   * - **FAILED is written only while this attempt still owns the row**
   *   (`status = PENDING AND lastAttemptAt = claim`), so a late failure can
   *   never overwrite another owner's outcome.
   * - **A closed gate writes its own code**, under the same ownership rule, and
   *   nothing at all when ownership was what it lost.
   *
   * `lastAttemptAt` is never moved here: it is the claim.
   */
  private async attempt(
    logId: string,
    claim: AttemptClaim,
    channel: NotificationChannel,
    template: string,
    maskedRecipient: string,
    sender: Sender,
    emailTo: string | null = null,
  ): Promise<DispatchOutcome> {
    if (emailTo !== null && (await this.recipientReleased(logId, emailTo))) {
      this.logger.warn(`${template} via ${channel} not sent for ${maskedRecipient}: RECIPIENT_RELEASED`);
      await this.settleFailed(logId, claim, 'RECIPIENT_RELEASED');
      return { logId, status: NotificationStatus.FAILED, errorCode: 'RECIPIENT_RELEASED' };
    }

    // Whether this attempt got past the gate — i.e. whether anything can have
    // been handed to a provider. A failure before it left nothing behind.
    let gatePassed = false;
    const gate: NotificationSubmitGate = async (digest) => {
      await this.passGate(logId, claim, digest);
      gatePassed = true;
    };

    let result: { providerMessageId: string | null };
    try {
      if (!sender.usesGate) {
        // A transport with no gate of its own: record the submission here,
        // digest-less, immediately before handing the message over.
        await this.passGate(logId, claim, null);
        gatePassed = true;
      }
      result = await sender.send(logId, gate);
    } catch (error) {
      if (error instanceof NotificationGateClosedError) {
        if (!error.gateCode) {
          this.logger.warn(`${template} via ${channel} not sent: the row is owned elsewhere`);
          return { logId, status: NotificationStatus.PENDING, errorCode: null };
        }
        this.logger.warn(`${template} via ${channel} not sent for ${maskedRecipient}: ${error.gateCode}`);
        await this.settleFailed(logId, claim, error.gateCode);
        return { logId, status: NotificationStatus.FAILED, errorCode: error.gateCode };
      }

      let errorCode = classifyNotificationError(error);
      // G11-A: a failure this build cannot place, raised before the gate, left
      // nothing with a provider (a missing key, a rendering bug). It is
      // recorded as certainly not sent, not as an unverifiable uncertainty.
      if (!gatePassed && codeLeavesDeliveryUncertain(errorCode)) {
        errorCode = 'ATTEMPT_NOT_SUBMITTED';
      }
      // Only the class is recorded and logged. A provider error string can
      // contain the destination address or the message body.
      this.logger.warn(`${template} via ${channel} failed for ${maskedRecipient}: ${errorCode}`);
      await this.settleFailed(logId, claim, errorCode);
      return { logId, status: NotificationStatus.FAILED, errorCode };
    }

    try {
      await this.prisma.notificationLog.update({
        where: { id: logId },
        data: {
          status: NotificationStatus.SENT,
          sentAt: new Date(),
          providerMessageId: result.providerMessageId,
          // Cleared on success so a row that failed and was later re-sent does
          // not keep advertising a defect that is no longer true.
          errorCode: null,
          failedAt: null,
        },
      });
    } catch (error) {
      // Accepted by the provider, not recorded here. Left PENDING with its
      // submission on the row: the recovery job settles it as uncertain.
      this.logger.error(
        `${template} via ${channel} accepted for ${maskedRecipient} but its outcome was not recorded ` +
          `(${error instanceof Error ? error.name : 'UnknownError'})`,
      );
    }

    return { logId, status: NotificationStatus.SENT, errorCode: null };
  }

  /**
   * The pre-send gate (G11-A). Decides, against the audit row, whether this
   * attempt may reach the provider at all — and records that it did.
   *
   * 1. The attempt must still own the row: PENDING, claimed at `claimedAt`.
   * 2. The first submission stamps `firstSubmittedAt` and the digest, in one
   *    conditional update that also requires `firstSubmittedAt IS NULL` — two
   *    owners cannot both be first.
   * 3. A repeat of an uncertain attempt is only let through with the same
   *    digest, inside the safe window. A row with no digest to compare
   *    against cannot prove it, and is settled as abandoned.
   * 4. A repeat after a certain refusal records its new digest; its window
   *    still runs from the first submission (it is never moved).
   */
  private async passGate(logId: string, claim: AttemptClaim, digest: string | null): Promise<void> {
    const owned = { id: logId, status: NotificationStatus.PENDING, lastAttemptAt: claim.claimedAt };
    const row = await this.prisma.notificationLog.findFirst({
      where: owned,
      select: { firstSubmittedAt: true, payloadDigest: true, deliveryUncertainSince: true },
    });
    if (!row) {
      throw new NotificationGateClosedError(null);
    }

    const now = new Date();

    if (!row.firstSubmittedAt) {
      const stamped = await this.prisma.notificationLog.updateMany({
        where: { ...owned, firstSubmittedAt: null },
        data: { firstSubmittedAt: now, payloadDigest: digest },
      });
      if (stamped.count !== 1) throw new NotificationGateClosedError(null);
      return;
    }

    // A row that was ever uncertain is judged as uncertain, whatever the
    // caller's view of its last outcome (G11-A: uncertainty is sticky).
    if (claim.prior === 'NOT_SENT' && !row.deliveryUncertainSince) {
      const stamped = await this.prisma.notificationLog.updateMany({
        where: { ...owned, firstSubmittedAt: row.firstSubmittedAt },
        data: { payloadDigest: digest },
      });
      if (stamped.count !== 1) throw new NotificationGateClosedError(null);
      return;
    }

    // FIRST with a submission already on the row is a re-claim whose previous
    // owner got as far as the gate: as uncertain as any other repeat.
    if (!row.payloadDigest || !digest) {
      throw new NotificationGateClosedError('ATTEMPT_ABANDONED');
    }
    if (digest !== row.payloadDigest) {
      throw new NotificationGateClosedError('PAYLOAD_CHANGED');
    }
    if (now.getTime() - row.firstSubmittedAt.getTime() >= SAFE_IDEMPOTENCY_WINDOW_MS) {
      throw new NotificationGateClosedError('IDEMPOTENCY_WINDOW_EXPIRED');
    }

    // Ownership, re-asserted after the checks: the row must still be this
    // attempt's, with the same submission and digest it was judged on.
    const held = await this.prisma.notificationLog.updateMany({
      where: { ...owned, firstSubmittedAt: row.firstSubmittedAt, payloadDigest: row.payloadDigest },
      data: { lastAttemptAt: claim.claimedAt },
    });
    if (held.count !== 1) throw new NotificationGateClosedError(null);
  }

  /**
   * FAILED, but only while this attempt still owns the row. A class that says
   * the provider may have accepted the attempt also marks the row uncertain
   * for good (`deliveryUncertainSince`); a certain refusal leaves the mark as
   * it was, so it can never clear one.
   */
  private async settleFailed(logId: string, claim: AttemptClaim, errorCode: NotificationErrorCode): Promise<void> {
    const now = new Date();
    const settled = await this.prisma.notificationLog.updateMany({
      where: { id: logId, status: NotificationStatus.PENDING, lastAttemptAt: claim.claimedAt },
      data: {
        status: NotificationStatus.FAILED,
        failedAt: now,
        errorCode,
        // Uncertain when this outcome says so, or when the attempt it ends was
        // the repeat of one that may have been accepted.
        ...(codeLeavesDeliveryUncertain(errorCode) || claim.prior === 'UNCERTAIN'
          ? { deliveryUncertainSince: now }
          : {}),
      },
    });
    if (settled.count !== 1) {
      this.logger.warn(`Outcome ${errorCode} not recorded: the row is owned elsewhere`);
    }
  }

  /**
   * Whether this e-mail is for an account that has given its address up
   * (STG-003B). Read from the audit row's own `userId` at the moment of the
   * attempt, so the first send, an outbox delivery and an admin retry all ask
   * the same question of the same live row.
   *
   * Customer mail about a request is addressed to the request's
   * `customerEmail` snapshot, which is deliberately left as it was; the
   * account's current address is what says whether that snapshot may still be
   * written to. Any message whose own recipient is a released placeholder is
   * refused too — it could never be delivered.
   */
  private async recipientReleased(logId: string, emailTo: string): Promise<boolean> {
    if (isReleasedEmail(emailTo)) {
      return true;
    }
    const log = await this.prisma.notificationLog.findUnique({ where: { id: logId }, select: { userId: true } });
    if (!log?.userId) {
      return false;
    }
    const account = await this.prisma.user.findUnique({ where: { id: log.userId }, select: { email: true } });
    return isReleasedEmail(account?.email);
  }
}

/** How one attempt hands its message to a transport. */
type Sender = {
  /** Whether the transport calls the pre-send gate itself. */
  usesGate: boolean;
  send: (logId: string, gate: NotificationSubmitGate) => Promise<{ providerMessageId: string | null }>;
};

/**
 * The transport-facing name of one audit row.
 *
 * Derived from the row id alone, so it is stable across the first dispatch and
 * every later retry of the same row — see NotificationMessage.idempotencyKey.
 * The prefix keeps it recognisable in a provider's dashboard without saying
 * anything about the message.
 */
export function notificationIdempotencyKey(logId: string): string {
  return `taktic-notification-${logId}`;
}
