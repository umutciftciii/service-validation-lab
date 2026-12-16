import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, StaffAuthenticatorAction } from '@prisma/client';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { STAFF_ROLES } from './admin-permissions';
import { maskEmail } from '../notifications/mask';
import { TransactionalMailService } from '../notifications/transactional-mail.service';
import { AuthService, STAFF_SECOND_FACTOR_WAIT_MS, type PendingStaffSession } from './auth.service';
import {
  LoginAttemptService,
  staffAuthenticatorAttemptKeys,
} from './login-attempts.service';
import {
  activeSealKeyId,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  open,
  recoveryCodeHash,
  seal,
  sealKeyIdOf,
} from './staff-authenticator.crypto';
import { generateTotpSecret, matchTotp, otpauthUrl } from './totp';

export const MFA_CODE_INVALID = 'MFA_CODE_INVALID';
export const MFA_SESSION_EXPIRED = 'MFA_SESSION_EXPIRED';
export const MFA_STATE_CHANGED = 'MFA_STATE_CHANGED';
const ISSUER = 'TakTick Yönetim';

/**
 * What a session that is setting an authenticator up holds, sealed: first the
 * code mailed to the account, then — once that was typed back — the secret.
 */
type SetupCode = { setupCode: string };
type Enrolment = { secret: string; recoveryCodes: string[] };

/**
 * ADMIN-MFA-001 — the second step of every staff sign-in.
 *
 * A correct staff password yields a *pending* session: AuthService answers for
 * it as if nobody were signed in, on every route of both applications, and
 * only the methods here accept it. It becomes a real session when it proves a
 * code, and takes a new id at that moment, so an id seen before the proof is
 * worth nothing after it.
 *
 * An account without an authenticator first types a code mailed to its own
 * address. Without that, whoever knew the password of an account that had not
 * set one up yet — or had just been reset — could have set up their own.
 */
@Injectable()
export class StaffAuthenticatorService {

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(LoginAttemptService) private readonly attempts: LoginAttemptService,
    @Inject(TransactionalMailService) private readonly mail: TransactionalMailService,
  ) {}

  /**
   * Mails the set-up code of a session that just gave its password, when the
   * account has no authenticator. Sent by the sign-in, not by a screen: one
   * sign-in, one code, under the sign-in's own limits. A mail that fails is
   * logged by the dispatcher and leaves the way out of signing in again.
   */
  async mailSetupCode(sessionId: string): Promise<void> {
    const session = await this.pending(sessionId);
    if (session.enrolment || (await this.hasAuthenticator(session.userId))) return;
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: session.userId },
      select: { email: true, name: true },
    });
    if (!user.email) return;
    const setupCode = String(randomInt(100_000_000)).padStart(8, '0');
    const { count } = await this.prisma.session.updateMany({
      where: { id: session.id, mfaEnrolment: null, mfaVerifiedAt: null },
      data: { mfaEnrolment: this.sealFor(session.id, { setupCode }) },
    });
    if (count !== 1) return;
    await this.mail.sendStaffAuthenticatorSetup({
      userId: session.userId,
      email: user.email,
      fullName: user.name,
      setupCode,
      requestedAt: new Date(),
      expiryMinutes: STAFF_SECOND_FACTOR_WAIT_MS / 60_000,
    });
  }

  /**
   * What the pending session has to do next. Setting up is offered only while
   * the account has no authenticator and after the mailed code; the same
   * secret and codes come back on every read of the same session, so a reload
   * does not undo a scanned QR.
   */
  async status(sessionId: string | null) {
    const session = await this.pending(sessionId);
    if (await this.hasAuthenticator(session.userId)) return { step: 'VERIFY' as const };
    const held = this.openHeld(session);
    if (!held || !('secret' in held)) {
      return { step: 'MAIL' as const, email: maskEmail(session.email ?? '') };
    }
    const { secret, recoveryCodes } = held;
    return {
      step: 'ENROL' as const,
      secret,
      otpauthUrl: otpauthUrl(secret, session.email ?? 'TakTick', ISSUER),
      recoveryCodes,
    };
  }

  /** Takes the mailed code; from here on the session is shown its authenticator. */
  async confirmSetupCode(sessionId: string | null, typed: string) {
    const session = await this.pending(sessionId);
    if (await this.hasAuthenticator(session.userId)) throw stateChanged();
    const held = this.openHeld(session);
    if (!held || 'secret' in held) throw stateChanged();
    await this.withAttempt(session.userId, new Date(), async () =>
      sameCode(held.setupCode, compact(typed)) ? true : null,
    );
    const enrolment: Enrolment = { secret: generateTotpSecret(), recoveryCodes: generateRecoveryCodes() };
    // Sent twice at once: one write wins, and both windows show its secret.
    await this.prisma.session.updateMany({
      where: { id: session.id, mfaEnrolment: session.enrolment, mfaVerifiedAt: null },
      data: { mfaEnrolment: this.sealFor(session.id, enrolment) },
    });
  }

  /** Confirms the authenticator this session was shown, and signs it in. */
  async confirmEnrolment(sessionId: string | null, code: string) {
    const session = await this.pending(sessionId);
    const held = this.openHeld(session);
    if (!held || !('secret' in held)) throw stateChanged();
    const { secret, recoveryCodes } = held;

    const now = new Date();
    const keys = staffAuthenticatorAttemptKeys(session.userId);
    await this.attempts.claim(keys, now);
    const step = matchTotp(secret, compact(code), now);
    if (step === null) {
      await this.attempts.failed(keys, now);
      throw invalidCode();
    }

    try {
      const next = await this.prisma.$transaction(async (tx) => {
        await tx.staffAuthenticator.create({
          data: {
            userId: session.userId,
            secretSealed: seal(session.userId, secret),
            lastUsedStep: step,
            confirmedAt: now,
            recoveryCodes: {
              create: recoveryCodes.map((item) => ({
                codeHash: recoveryCodeHash(session.userId, normalizeRecoveryCode(item) ?? ''),
              })),
            },
          },
        });
        await record(tx, session.userId, 'ENROLLED', session.userId);
        return this.promote(tx, session, now);
      });
      await this.attempts.succeeded(keys, now);
      return next;
    } catch (error) {
      // The account was set up from another session meanwhile; that one counts.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw stateChanged();
      throw error;
    }
  }

  /** An ordinary sign-in: the app's code, or one of the recovery codes. */
  async verify(sessionId: string | null, typed: string) {
    const session = await this.pending(sessionId);
    const now = new Date();
    return this.withAttempt(session.userId, now, () =>
      this.prisma.$transaction(async (tx) => {
        if (!(await this.spendCode(tx, session.userId, typed, now))) return null;
        return this.promote(tx, session, now);
      }),
    );
  }

  /**
   * The owner starts over — a new phone, or used-up recovery codes. Needs a
   * current code, and ends every session of the account: the next sign-in sets
   * up the new authenticator.
   */
  async resetOwn(userId: string, typed: string) {
    const now = new Date();
    await this.withAttempt(userId, now, () =>
      this.prisma.$transaction(async (tx) => {
        if (!(await this.spendCode(tx, userId, typed, now))) return null;
        await removeStaffAuthenticator(tx, userId, 'RESET_BY_OWNER', userId, now);
        return true;
      }),
    );
  }

  /** A super admin, for a colleague who lost both the phone and the codes. */
  async resetFor(targetId: string, actorId: string) {
    if (targetId === actorId) {
      throw new ConflictException('Kendi doğrulama uygulamanızı "Hesap güvenliği" ekranından, bir kodla sıfırlayın.');
    }
    const target = await this.prisma.user.findFirst({
      where: { id: targetId, role: { in: [...STAFF_ROLES] } },
      select: { id: true },
    });
    if (!target) throw new NotFoundException('User not found');
    const removed = await this.prisma.$transaction((tx) =>
      removeStaffAuthenticator(tx, targetId, 'RESET_BY_SUPER_ADMIN', actorId, new Date()),
    );
    if (!removed) throw new ConflictException('Bu hesapta kurulu bir doğrulama uygulaması yok.');
  }

  async summary(userId: string) {
    return staffAuthenticatorSummary(this.prisma, userId);
  }

  private async pending(sessionId: string | null): Promise<PendingStaffSession> {
    const session = await this.auth.getPendingStaffSession(sessionId);
    if (!session) {
      throw new UnauthorizedException({
        statusCode: 401,
        error: 'Unauthorized',
        code: MFA_SESSION_EXPIRED,
        message: 'Doğrulama süresi doldu. Yeniden giriş yapın.',
      });
    }
    return session;
  }

  private async hasAuthenticator(userId: string): Promise<boolean> {
    return (await this.prisma.staffAuthenticator.count({ where: { userId } })) > 0;
  }

  private openHeld(session: PendingStaffSession): SetupCode | Enrolment | null {
    return session.enrolment
      ? (JSON.parse(open(enrolmentOwner(session.id), session.enrolment)) as SetupCode | Enrolment)
      : null;
  }

  private sealFor(sessionId: string, held: SetupCode | Enrolment): string {
    return seal(enrolmentOwner(sessionId), JSON.stringify(held));
  }

  /** One attempt, counted before the check as the password step counts its own. */
  private async withAttempt<T>(userId: string, now: Date, run: () => Promise<T | null>): Promise<T> {
    const keys = staffAuthenticatorAttemptKeys(userId);
    await this.attempts.claim(keys, now);
    const result = await run();
    if (result === null) {
      await this.attempts.failed(keys, now);
      throw invalidCode();
    }
    await this.attempts.succeeded(keys, now);
    return result;
  }

  /**
   * Accepts a code once. Both kinds are spent by a conditional write, so the
   * same code sent twice at the same moment opens one session, not two.
   */
  private async spendCode(tx: Prisma.TransactionClient, userId: string, typed: string, now: Date): Promise<boolean> {
    const recovery = normalizeRecoveryCode(typed);
    if (recovery) {
      const { count } = await tx.staffRecoveryCode.updateMany({
        where: { userId, codeHash: recoveryCodeHash(userId, recovery), usedAt: null },
        data: { usedAt: now },
      });
      if (count !== 1) return false;
      await record(tx, userId, 'RECOVERY_CODE_USED', userId);
      return true;
    }

    const stored = await tx.staffAuthenticator.findUnique({ where: { userId } });
    if (!stored) return false;
    const secret = open(userId, stored.secretSealed);
    const step = matchTotp(secret, compact(typed), now);
    if (step === null) return false;
    const { count } = await tx.staffAuthenticator.updateMany({
      where: { userId, secretSealed: stored.secretSealed, lastUsedStep: { lt: step } },
      data: {
        lastUsedStep: step,
        // Follows a keyring rotation as its owners sign in.
        ...(sealKeyIdOf(stored.secretSealed) === activeSealKeyId() ? {} : { secretSealed: seal(userId, secret) }),
      },
    });
    return count === 1;
  }

  private async promote(tx: Prisma.TransactionClient, session: PendingStaffSession, now: Date) {
    const id = randomBytes(32).toString('hex');
    const { count } = await tx.session.updateMany({
      where: { id: session.id, revokedAt: null, mfaVerifiedAt: null },
      data: { id, mfaVerifiedAt: now, mfaEnrolment: null, lastSeenAt: now },
    });
    if (count !== 1) throw stateChanged();
    return { sessionId: id, expiresAt: session.expiresAt, rememberMe: session.rememberMe };
  }
}

/**
 * Removes the authenticator with its recovery codes and ends every session of
 * the account. Shared with the host script, the way back in when nobody can
 * sign in. False when there was none.
 */
export async function removeStaffAuthenticator(
  tx: Prisma.TransactionClient,
  userId: string,
  action: StaffAuthenticatorAction,
  actorId: string | null,
  now: Date,
): Promise<boolean> {
  const { count } = await tx.staffAuthenticator.deleteMany({ where: { userId } });
  if (count === 0) return false;
  await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  await record(tx, userId, action, actorId);
  return true;
}

/** The set-up code the account's newest waiting sign-in was mailed, for the host script. */
export async function pendingSetupCode(
  prisma: Pick<PrismaService, 'session'>,
  email: string,
  now: Date,
): Promise<string | null> {
  const session = await prisma.session.findFirst({
    where: {
      user: { email, role: { in: [...STAFF_ROLES] }, staffAuthenticator: null },
      revokedAt: null,
      mfaVerifiedAt: null,
      mfaEnrolment: { not: null },
      createdAt: { gt: new Date(now.getTime() - STAFF_SECOND_FACTOR_WAIT_MS) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, mfaEnrolment: true },
  });
  if (!session?.mfaEnrolment) return null;
  const held = JSON.parse(open(enrolmentOwner(session.id), session.mfaEnrolment)) as SetupCode | Enrolment;
  return 'setupCode' in held ? held.setupCode : null;
}

/** What the screens show: whether, since when, how many codes are left, the last reset. Never a secret. */
export async function staffAuthenticatorSummary(prisma: PrismaService, userId: string) {
  const [authenticator, recoveryCodesLeft, lastReset] = await Promise.all([
    prisma.staffAuthenticator.findUnique({ where: { userId }, select: { confirmedAt: true } }),
    prisma.staffRecoveryCode.count({ where: { userId, usedAt: null } }),
    prisma.staffAuthenticatorEvent.findFirst({
      where: { userId, action: { in: ['RESET_BY_OWNER', 'RESET_BY_SUPER_ADMIN', 'RESET_ON_HOST'] } },
      orderBy: { createdAt: 'desc' },
      select: { action: true, createdAt: true, actor: { select: { name: true } } },
    }),
  ]);
  return {
    enrolledAt: authenticator?.confirmedAt ?? null,
    recoveryCodesLeft,
    lastReset: lastReset
      ? { action: lastReset.action, at: lastReset.createdAt, byName: lastReset.actor?.name ?? null }
      : null,
  };
}

function record(
  tx: Prisma.TransactionClient,
  userId: string,
  action: StaffAuthenticatorAction,
  actorId: string | null,
) {
  return tx.staffAuthenticatorEvent.create({ data: { userId, action, actorId }, select: { id: true } });
}

function enrolmentOwner(sessionId: string) {
  return `enrolment:${sessionId}`;
}

function sameCode(expected: string, typed: string) {
  const [a, b] = [Buffer.from(expected), Buffer.from(typed)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Apps show "123 456"; people type it that way. */
function compact(code: string) {
  return code.replace(/\s/g, '');
}

function invalidCode() {
  return new HttpException(
    {
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      error: 'Unprocessable Entity',
      code: MFA_CODE_INVALID,
      message: 'Kod geçersiz, süresi dolmuş ya da daha önce kullanılmış.',
    },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}

function stateChanged() {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: MFA_STATE_CHANGED,
    message: 'Bu hesabın doğrulama adımı başka bir oturumda değişti. Yeniden deneyin.',
  });
}

