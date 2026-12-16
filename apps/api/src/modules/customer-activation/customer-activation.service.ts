import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CustomerActivationDelivery,
  CustomerOrigin,
  NotificationStatus,
  Prisma,
  UserRole,
} from '@prisma/client';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { findAccountByPhone } from '../../common/account-identity';
import { PrismaService } from '../../prisma/prisma.service';
import { createSessionForUser, SessionMeta } from '../auth/session.util';
import {
  NotificationDispatcher,
  type DispatchOutcome,
} from '../notifications/notification-dispatcher.service';
import {
  CUSTOMER_ACTIVATION_MAX_PER_WINDOW,
  CUSTOMER_ACTIVATION_PATH,
  CUSTOMER_ACTIVATION_TEMPLATE,
  CUSTOMER_ACTIVATION_TOKEN_TTL_HOURS,
  customerActivationCooldownStart,
  customerActivationWindowStart,
  getWebAppBaseUrl,
} from './customer-activation.constants';
import { SubmitCustomerActivationDto } from './dto/submit-customer-activation.dto';

/** 409 code: an operator link was asked for over a live one without `replaceExisting`. */
export const ACTIVATION_LINK_ALREADY_ACTIVE_CODE = 'ACTIVATION_LINK_ALREADY_ACTIVE';

/**
 * Why an activation link no longer opens (TT-ACT-001). Read by the web page to
 * say the right thing and offer the right way on. Told only to somebody
 * holding a real token — an unknown one gets INVALID and nothing else — so no
 * code here says anything about an address or a number.
 */
export const ACTIVATION_LINK_REFUSALS = {
  /** Unknown token, or one no longer usable for a reason that is not the holder's business. */
  ACTIVATION_LINK_INVALID: 'Bağlantı geçersiz veya süresi dolmuş.',
  /** This very link set the password. */
  ACTIVATION_LINK_USED: 'Bağlantı zaten kullanılmış.',
  /** Never used: a newer link was issued and took its place. */
  ACTIVATION_LINK_SUPERSEDED: 'Bu bağlantının yerine yeni bir bağlantı oluşturulmuş.',
  ACTIVATION_LINK_EXPIRED: 'Bağlantının süresi dolmuş.',
  /** The account already has a password, set some other way than through this link. */
  ACTIVATION_ACCOUNT_ALREADY_ACTIVE: 'Hesabınız zaten etkinleştirilmiş.',
} as const;

export type ActivationLinkRefusal = keyof typeof ACTIVATION_LINK_REFUSALS;

function activationLinkRefused(code: ActivationLinkRefusal): BadRequestException {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    error: 'Bad Request',
    code,
    message: ACTIVATION_LINK_REFUSALS[code],
  });
}

/** What asked for a mailed activation link; logged, never shown to anybody. */
export type ActivationMailTrigger =
  | 'guest-request'
  | 'register-collision'
  | 'request-identity-activate'
  | 'resend';

/** Which identifier led to the account; for a registration collision, the field that collided. */
export type ActivationMatchField = 'email' | 'phone';

type ActivationMailSkip = 'SKIPPED_COOLDOWN' | 'SKIPPED_DAILY_LIMIT';

/**
 * What became of one trigger. PENDING is a send the transport has not
 * answered for; the dispatcher's own outcomes are SENT and FAILED.
 */
export type ActivationMailOutcome = 'SENT' | 'FAILED' | 'PENDING' | ActivationMailSkip;

type IssueResult =
  | { kind: 'issued'; activationUrl: string; expiresAt: Date }
  | { kind: 'skipped'; reason: ActivationMailSkip };

type CustomerSummary = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  customerOrigin: CustomerOrigin | null;
};

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function generateRawToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Whether a literal string is shaped like an in-application path. */
function isSafeRedirectShape(value: string): boolean {
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false;
  return !/[\x00-\x20]/.test(value);
}

/**
 * Decodes until the value stops changing, capped at three rounds — enough for
 * single and double encoding, with the third round there only to prove a
 * fixed point was reached rather than that the loop ran out of turns.
 * Malformed percent-encoding is a rejection: `decodeURIComponent` throwing
 * means the value cannot be a path this application produced.
 */
function fullyDecode(value: string): string | null {
  let current = value;

  for (let round = 0; round < 3; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }

    if (next === current) return current;
    current = next;
  }

  return current;
}

/**
 * Only a same-origin path may be carried on an activation link. Mirrors the
 * shape-then-decode rule of `safeRedirectPathOrNull` in
 * `packages/shared/src/safe-redirect.ts` — the API cannot import that package
 * at runtime (boot failure), so it is repeated here: a candidate must look
 * like an in-application path both as written and after being fully decoded,
 * which is what catches `/%2f%2fevil.example` — safe-shaped as written, but
 * `//evil.example` once decoded.
 */
function safeRedirectPath(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!isSafeRedirectShape(trimmed)) return null;
  if (trimmed.length > 512) return null;

  const decoded = fullyDecode(trimmed);
  if (decoded === null || !isSafeRedirectShape(decoded)) return null;

  return trimmed;
}

function buildActivationUrl(rawToken: string, redirectTo: string | null = null): string {
  const base = getWebAppBaseUrl();
  const url = new URL(CUSTOMER_ACTIVATION_PATH, `${base}/`);
  url.searchParams.set('token', rawToken);
  if (redirectTo) {
    url.searchParams.set('redirectTo', redirectTo);
  }
  return url.toString();
}

/**
 * A customer account is claimable when the platform created it on the visitor's
 * behalf (guest service request) and it still has no password. Anything else —
 * a self-registered customer, an admin-created one, an account that already set
 * a password — must keep the ordinary duplicate/conflict behaviour so an
 * existing account can never be taken over without proving mailbox ownership.
 */
function isClaimableCustomer(customer: {
  role: UserRole;
  isActive: boolean;
  passwordHash: string | null;
  customerOrigin: CustomerOrigin | null;
}): boolean {
  return (
    customer.role === UserRole.CUSTOMER &&
    customer.isActive &&
    customer.passwordHash === null &&
    customer.customerOrigin === CustomerOrigin.AUTO_CREATED_REQUEST
  );
}

@Injectable()
export class CustomerActivationService {
  private readonly logger = new Logger(CustomerActivationService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotificationDispatcher) private readonly notifications: NotificationDispatcher,
  ) {}

  /**
   * The operator's link. Issuing over a live one (unused, unexpired — mailed
   * or handed out) voids it, so that needs `replaceExisting`; without it the
   * call is refused with 409 ACTIVATION_LINK_ALREADY_ACTIVE and nothing is
   * written. The check runs inside the issue's own transaction, under the
   * per-customer issue lock (`issueToken`), so two concurrent first issues
   * cannot both see "no live link".
   */
  async createForCustomer(
    customerId: string,
    createdById: string | null,
    options: { replaceExisting?: boolean } = {},
  ) {
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        isActive: true,
        customerOrigin: true,
        passwordHash: true,
      },
    });

    if (!customer || customer.role !== UserRole.CUSTOMER) {
      throw new NotFoundException('Customer not found');
    }

    if (customer.customerOrigin !== CustomerOrigin.AUTO_CREATED_REQUEST) {
      throw new ConflictException(
        'Aktivasyon linki yalnızca otomatik oluşturulan müşteriler için üretilebilir.',
      );
    }

    if (customer.passwordHash) {
      throw new ConflictException('Bu müşteri için zaten bir şifre tanımlı.');
    }

    if (!customer.isActive) {
      throw new ConflictException('Pasif müşteri için aktivasyon linki oluşturulamaz.');
    }

    // Handed to the operator on the screen, never mailed: whoever consumes
    // it has the operator's link, which says nothing about the inbox. The
    // token is marked so, and consuming it will not stamp the mailbox proof.
    const issued = await this.issueToken(
      customer.id,
      createdById,
      CustomerActivationDelivery.ADMIN_LINK,
      null,
      { refuseOverLiveToken: options.replaceExisting !== true },
    );

    // Unreachable: the operator's link is not mailed, so no mail limit applies.
    if (issued.kind !== 'issued') {
      throw new Error('An operator link cannot be held back by the mail limit.');
    }

    return {
      activationUrl: issued.activationUrl,
      expiresAt: issued.expiresAt,
      customer: this.toSummary(customer),
    };
  }

  /**
   * Guest service-request path: the platform just auto-created a password-less
   * customer account, so mail them a link to claim it.
   *
   * Best-effort by design — a notification failure must never roll back or fail
   * the service request the visitor just submitted. Returns null when the
   * account is not claimable (already has a password, self-registered, …).
   */
  async issueForAutoCreatedCustomer(
    customerId: string,
    options: { redirectTo?: string | null; trigger?: ActivationMailTrigger } = {},
  ): Promise<ActivationMailOutcome | null> {
    const trigger = options.trigger ?? 'guest-request';
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        isActive: true,
        customerOrigin: true,
        passwordHash: true,
      },
    });

    if (!customer || !customer.email || !isClaimableCustomer(customer)) {
      this.logMailOutcome(trigger, 'NOT_CLAIMABLE');
      return null;
    }

    return this.issueAndNotify(
      customer.id,
      customer.email,
      customer.name,
      trigger,
      null,
      safeRedirectPath(options.redirectTo),
    );
  }

  /**
   * Registration claim path: someone tried to register with an e-mail that
   * already belongs to an auto-created, password-less account. Instead of a
   * dead-end duplicate error we re-send the activation link. The caller never
   * receives the token, so this cannot be used to take over an account.
   *
   * Returns null when the e-mail does not belong to a claimable account — the
   * caller must then keep its ordinary duplicate behaviour.
   *
   * The sign-in screen's "send the link again" (`trigger: 'resend'`) comes
   * through here too: an address, and a link that only ever goes to the
   * account holding it.
   *
   * Inside the cooldown this still answers `activation-sent`: a link mailed
   * minutes ago is live in that inbox, which is what the caller tells the
   * visitor.
   */
  async requestActivationForEmail(
    email: string,
    trigger: Extract<ActivationMailTrigger, 'register-collision' | 'resend'> = 'register-collision',
  ) {
    const normalized = email.trim().toLowerCase();
    if (!normalized) {
      this.logMailOutcome(trigger, 'NOT_CLAIMABLE', 'email');
      return null;
    }

    const customer = await this.prisma.user.findUnique({
      where: { email: normalized },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        customerOrigin: true,
        passwordHash: true,
      },
    });

    if (!customer || !customer.email || !isClaimableCustomer(customer)) {
      this.logMailOutcome(trigger, 'NOT_CLAIMABLE', 'email');
      return null;
    }

    await this.issueAndNotify(customer.id, customer.email, customer.name, trigger, 'email');
    return { status: 'activation-sent' as const };
  }

  /**
   * The phone half of {@link requestActivationForEmail}: someone tried to
   * register with a number that already belongs to an auto-created,
   * password-less account.
   *
   * The link goes to the address that account has on file. The address the
   * visitor typed is not an input here at all — it cannot become the
   * recipient, because a number typed beside a stranger's address must not
   * mail that stranger a way into the account.
   */
  async requestActivationForPhone(phone: string) {
    const customer = await findAccountByPhone(this.prisma, phone);
    if (!customer) {
      this.logMailOutcome('register-collision', 'NOT_CLAIMABLE', 'phone');
      return null;
    }

    const account = await this.prisma.user.findUnique({
      where: { id: customer.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        customerOrigin: true,
        passwordHash: true,
      },
    });

    if (!account || !account.email || !isClaimableCustomer(account)) {
      this.logMailOutcome('register-collision', 'NOT_CLAIMABLE', 'phone');
      return null;
    }

    await this.issueAndNotify(account.id, account.email, account.name, 'register-collision', 'phone');
    return { status: 'activation-sent' as const };
  }

  private async issueAndNotify(
    customerId: string,
    email: string,
    name: string | null,
    trigger: ActivationMailTrigger,
    field: ActivationMatchField | null,
    redirectTo: string | null = null,
  ): Promise<ActivationMailOutcome> {
    // Mailed to the address on file and never returned over HTTP: following
    // it is proof of that mailbox, and the token is marked so at issue time.
    let issued: IssueResult;
    try {
      issued = await this.issueToken(
        customerId,
        null,
        CustomerActivationDelivery.EMAIL_DELIVERY,
        redirectTo,
        { mailLimit: true },
      );
    } catch (error) {
      this.logMailOutcome(trigger, 'ERROR', field);
      throw error;
    }

    if (issued.kind === 'skipped') {
      // Nothing written and nothing mailed: the link already in the inbox is
      // the one that stays live.
      this.logMailOutcome(trigger, issued.reason, field);
      return issued.reason;
    }

    // Goes through the dispatcher so the send is audited, but the payload and
    // the transport are unchanged: the same NotificationPort adapter receives
    // the same message. A transport failure is recorded as FAILED and does not
    // invalidate the token that was just issued — and holds no cooldown, so the
    // person can ask again straight away (see mailLimitReason).
    let dispatched: DispatchOutcome;
    try {
      dispatched = await this.notifications.sendEmail(
        {
          template: CUSTOMER_ACTIVATION_TEMPLATE,
          to: email,
          subject: 'TakTick hesabınızı etkinleştirin',
          actionUrl: issued.activationUrl,
          data: {
            name,
            expiresAt: issued.expiresAt.toISOString(),
          },
        },
        { userId: customerId },
      );
    } catch (error) {
      this.logMailOutcome(trigger, 'ERROR', field);
      throw error;
    }

    const outcome: ActivationMailOutcome =
      dispatched.status === NotificationStatus.SENT
        ? 'SENT'
        : dispatched.status === NotificationStatus.FAILED
          ? 'FAILED'
          : 'PENDING';
    this.logMailOutcome(trigger, outcome, field);
    return outcome;
  }

  /**
   * Why a mailed link must not be produced right now, or null when it may be.
   * Read inside the issue transaction, under the per-customer lock, so two
   * triggers racing each other see one another's token.
   *
   * - **Cooldown:** a live mailed link issued inside the cooldown, unless its
   *   mail is on record as FAILED. The audit row is written after the token
   *   commits, so "no row yet" is a send still in flight and counts as sent.
   *   A link that is used, expired or was replaced by the operator's link is
   *   not live and holds nothing.
   * - **Budget:** mails of this template that did not fail inside the window.
   *   A FAILED row reached nobody's inbox and spends nothing.
   *
   * Both read rows that already exist (CustomerActivationToken and
   * NotificationLog), so no migration is needed.
   */
  private async mailLimitReason(
    tx: Prisma.TransactionClient,
    customerId: string,
    now: Date,
  ): Promise<ActivationMailSkip | null> {
    const latest = await tx.customerActivationToken.findFirst({
      where: {
        customerId,
        delivery: CustomerActivationDelivery.EMAIL_DELIVERY,
        usedAt: null,
        expiresAt: { gt: now },
        createdAt: { gte: customerActivationCooldownStart(now) },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });

    if (latest) {
      const failed = await tx.notificationLog.findFirst({
        where: {
          userId: customerId,
          template: CUSTOMER_ACTIVATION_TEMPLATE,
          status: NotificationStatus.FAILED,
          createdAt: { gte: latest.createdAt },
        },
        select: { id: true },
      });
      if (!failed) {
        return 'SKIPPED_COOLDOWN';
      }
    }

    const delivered = await tx.notificationLog.count({
      where: {
        userId: customerId,
        template: CUSTOMER_ACTIVATION_TEMPLATE,
        status: { not: NotificationStatus.FAILED },
        createdAt: { gte: customerActivationWindowStart(now) },
      },
    });

    return delivered >= CUSTOMER_ACTIVATION_MAX_PER_WINDOW ? 'SKIPPED_DAILY_LIMIT' : null;
  }

  /**
   * One line per activation-mail trigger, for reading what happened to a
   * person's link after the fact (TT-ACT-001). Carries the trigger, the
   * outcome, the kind of account and which identifier matched — never the
   * address, the number, the name, the token or the link. Format follows
   * EmailVerificationService.logOutcome.
   */
  private logMailOutcome(
    trigger: ActivationMailTrigger,
    outcome: ActivationMailOutcome | 'NOT_CLAIMABLE' | 'ERROR',
    field: ActivationMatchField | null = null,
  ) {
    // NOT_CLAIMABLE covers "no account" and "somebody else's kind of account"
    // alike, so it names no kind at all.
    const accountKind = outcome === 'NOT_CLAIMABLE' ? 'unknown' : 'CUSTOMER';
    this.logger.log(
      `customer-activation trigger=${trigger} outcome=${outcome} accountKind=${accountKind} field=${field ?? 'none'}`,
    );
  }

  /**
   * Issues a fresh single-use token and invalidates every other outstanding one
   * for the same customer, so at most one activation link is ever live.
   *
   * `delivery` is how the link will reach the person — mailed, or handed over
   * by an operator — and it is written here, once, because it is the one fact
   * consumption reads to decide whether the mailbox was proven. It is not
   * derived from `createdById`: who issued a link is not how it travelled.
   *
   * `refuseOverLiveToken` (the operator's link without consent) makes a live
   * token a refusal instead of something to void; decided under the lock.
   *
   * `mailLimit` (every mailed link) applies the cooldown and the budget, also
   * under the lock: when either holds, nothing is voided and nothing is
   * created, and the result says which one held.
   */
  private async issueToken(
    customerId: string,
    createdById: string | null,
    delivery: CustomerActivationDelivery,
    redirectTo: string | null = null,
    options: { refuseOverLiveToken?: boolean; mailLimit?: boolean } = {},
  ): Promise<IssueResult> {
    const rawToken = generateRawToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(
      Date.now() + CUSTOMER_ACTIVATION_TOKEN_TTL_HOURS * 60 * 60 * 1000,
    );
    const now = new Date();

    const skipped = await this.prisma.$transaction(async (tx): Promise<ActivationMailSkip | null> => {
      // One issue per customer at a time. Without it two concurrent issues
      // each void the (still uncommitted) other's row they cannot see and
      // both commit a live token; with it the second waits, then voids the
      // first's. An advisory lock rather than `SELECT … FOR UPDATE` on the
      // user row: consuming a token locks the token row and then the user
      // row, and taking them in the other order here could deadlock. Released
      // with the transaction.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`customer-activation-issue:${customerId}`}, 0))`;

      if (options.refuseOverLiveToken) {
        const live = await tx.customerActivationToken.count({
          where: { customerId, usedAt: null, expiresAt: { gt: now } },
        });
        if (live > 0) {
          throw new ConflictException({
            statusCode: HttpStatus.CONFLICT,
            error: 'Conflict',
            code: ACTIVATION_LINK_ALREADY_ACTIVE_CODE,
            message: 'Müşterinin henüz kullanılmamış geçerli bir aktivasyon bağlantısı var; yenisi eskisini geçersiz kılar ve açık onay ister.',
          });
        }
      }

      if (options.mailLimit) {
        const reason = await this.mailLimitReason(tx, customerId, now);
        if (reason) return reason;
      }

      await tx.customerActivationToken.updateMany({
        where: {
          customerId,
          usedAt: null,
        },
        data: {
          usedAt: now,
        },
      });

      await tx.customerActivationToken.create({
        data: {
          customerId,
          tokenHash,
          expiresAt,
          createdById,
          delivery,
        },
      });

      return null;
    });

    if (skipped) {
      return { kind: 'skipped', reason: skipped };
    }

    return { kind: 'issued', activationUrl: buildActivationUrl(rawToken, redirectTo), expiresAt };
  }

  async validateRawToken(rawToken: string) {
    const lookup = await this.lookupActiveToken(rawToken);

    return {
      valid: true as const,
      customer: this.toSummary(lookup.customer),
      expiresAt: lookup.token.expiresAt,
    };
  }

  async submit(dto: SubmitCustomerActivationDto, meta: SessionMeta = {}) {
    const token = dto.token.trim();
    if (!token) {
      throw new BadRequestException('Token is required');
    }

    const lookup = await this.lookupActiveToken(token);

    const passwordHash = await bcrypt.hash(dto.password, 12);
    const now = new Date();

    let session: { sessionId: string; expiresAt: Date };

    try {
      session = await this.prisma.$transaction(async (tx) => {
        // Consuming the token and setting the password happen in one
        // transaction, and the token row is only claimed when it is still
        // unused and unexpired — so two concurrent submits cannot both win.
        const updated = await tx.customerActivationToken.updateMany({
          where: {
            id: lookup.token.id,
            usedAt: null,
            expiresAt: { gt: now },
          },
          data: { usedAt: now },
        });

        if (updated.count === 0) {
          throw activationLinkRefused('ACTIVATION_LINK_INVALID');
        }

        // Consuming a *mailed* link is proof of mailbox control: it was
        // delivered to that address, it is single use, and it was never
        // returned over HTTP. Recording it keeps the separate verification
        // flow from mailing an account that already proved the same thing.
        // An operator's link proves nothing of the kind — it was handed over
        // by hand — and a token from before `delivery` existed is unknown,
        // which is treated as no proof.
        const customerUpdate = await tx.user.updateMany({
          where: {
            id: lookup.customer.id,
            role: UserRole.CUSTOMER,
            passwordHash: null,
            isActive: true,
          },
          data: { passwordHash },
        });

        if (customerUpdate.count === 0) {
          throw new ConflictException('Bu müşteri için aktivasyon yapılamıyor.');
        }

        // A proof already on file is never rewritten — the earlier instant is
        // the true one — and the condition is in the statement itself, so a
        // proof that lands between the lookup and this write survives too.
        if (lookup.token.delivery === CustomerActivationDelivery.EMAIL_DELIVERY) {
          await tx.user.updateMany({
            where: { id: lookup.customer.id, emailVerifiedAt: null },
            data: { emailVerifiedAt: now },
          });
        }

        return createSessionForUser(tx, lookup.customer.id, meta);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        throw activationLinkRefused('ACTIVATION_LINK_INVALID');
      }

      throw error;
    }

    return {
      success: true as const,
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
      user: {
        id: lookup.customer.id,
        email: lookup.customer.email,
        phone: lookup.customer.phone,
        name: lookup.customer.name,
        role: UserRole.CUSTOMER,
        isActive: true,
      },
    };
  }

  private async lookupActiveToken(rawToken: string) {
    const tokenHash = hashToken(rawToken.trim());
    const record = await this.prisma.customerActivationToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        expiresAt: true,
        usedAt: true,
        createdAt: true,
        delivery: true,
        customer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            isActive: true,
            customerOrigin: true,
            passwordHash: true,
          },
        },
      },
    });

    if (!record || record.customer.role !== UserRole.CUSTOMER || !record.customer.isActive) {
      throw activationLinkRefused('ACTIVATION_LINK_INVALID');
    }

    const activated = record.customer.passwordHash !== null;

    if (record.usedAt) {
      // `usedAt` is stamped both when a link sets the password and when a newer
      // one replaces it (issueToken). What tells them apart is whether a later
      // link exists: nothing is issued for an account that has a password, so
      // the link that set it is always the last one.
      const replaced = await this.prisma.customerActivationToken.count({
        where: { customerId: record.customer.id, createdAt: { gt: record.createdAt } },
      });
      if (activated) {
        throw activationLinkRefused(
          replaced > 0 ? 'ACTIVATION_ACCOUNT_ALREADY_ACTIVE' : 'ACTIVATION_LINK_USED',
        );
      }
      // Voided without a successor (release-customer-email.ts): no newer link to point at.
      throw activationLinkRefused(
        replaced > 0 ? 'ACTIVATION_LINK_SUPERSEDED' : 'ACTIVATION_LINK_INVALID',
      );
    }

    // Before the expiry: somebody who already has a password needs the sign-in
    // screen, not another link.
    if (activated) {
      throw activationLinkRefused('ACTIVATION_ACCOUNT_ALREADY_ACTIVE');
    }

    if (record.expiresAt.getTime() <= Date.now()) {
      throw activationLinkRefused('ACTIVATION_LINK_EXPIRED');
    }

    return {
      token: { id: record.id, expiresAt: record.expiresAt, delivery: record.delivery },
      customer: record.customer,
    };
  }

  private toSummary(customer: {
    id: string;
    name: string | null;
    email: string | null;
    phone: string | null;
    customerOrigin: CustomerOrigin | null;
  }): CustomerSummary {
    return {
      id: customer.id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      customerOrigin: customer.customerOrigin,
    };
  }
}
