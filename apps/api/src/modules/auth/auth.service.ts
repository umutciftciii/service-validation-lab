import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AdminPermission, CustomerOrigin, Prisma, UserRole } from '@prisma/client';
import bcrypt from 'bcryptjs';
import {
  conflictsWithAccountKind,
  crossRoleEmailConflictException,
  findAccountByEmail,
  normalizeAccountEmail,
  type MarketplaceAccountKind,
} from '../../common/account-email';
import { PrismaService } from '../../prisma/prisma.service';
import {
  canonicalAccountPhone,
  findAccountByPhone,
  uniqueViolationField,
} from '../../common/account-identity';
import { STAFF_ROLES } from './admin-permissions';
import { AuthUser } from './auth.types';
import { AccountIdentityConflictException } from './auth.errors';
import { sessionTouchIntervalSeconds } from './auth.constants';
import {
  ACCOUNT_INACTIVE_CODE,
  INVALID_CREDENTIALS_CODE,
  LoginAttemptService,
  loginAttemptKeys,
} from './login-attempts.service';
import {
  createSessionForUser,
  effectiveExpiry,
  toSessionStatus,
  type SessionStatus,
} from './session.util';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';

/**
 * What the controller knows about the caller when a session is issued.
 *
 * `currentSessionId` is the session the request arrived with, if any. It exists
 * so the login path can revoke it — see the session-fixation note in `login`.
 */
type SessionMeta = {
  ipAddress?: string | null;
  userAgent?: string | null;
  currentSessionId?: string | null;
};

/** A staff session whose password was accepted and whose second factor was not asked yet. */
export type PendingStaffSession = {
  id: string;
  userId: string;
  email: string | null;
  expiresAt: Date;
  rememberMe: boolean;
  enrolment: string | null;
};

/** How long the second step may take, whatever "Beni hatırla" says. */
export const STAFF_SECOND_FACTOR_WAIT_MS = 30 * 60 * 1000;

function isStaffRole(role: UserRole): boolean {
  return (STAFF_ROLES as readonly UserRole[]).includes(role);
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(LoginAttemptService) private readonly loginAttempts: LoginAttemptService,
  ) {}

  registerCustomer(dto: RegisterDto, meta: SessionMeta) {
    return this.register(dto, UserRole.CUSTOMER, meta);
  }

  registerProvider(dto: RegisterDto, meta: SessionMeta) {
    return this.register(dto, UserRole.PROVIDER, meta);
  }

  async login(dto: LoginDto, meta: SessionMeta) {
    const email = normalizeRequiredEmail(dto.email);
    // SEC-AUTH-ABUSE-001: one attempt is spent in the address, pair and
    // account scopes before anything about the account is read, and a locked
    // scope refuses here — the same refusal for an e-mail nobody holds.
    const attemptKeys = loginAttemptKeys(email, meta.ipAddress ?? null);
    await this.loginAttempts.claim(attemptKeys);

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        phone: true,
        name: true,
        role: true,
        isActive: true,
        passwordHash: true,
      },
    });

    // The password is always checked — against a hash of nothing when there is
    // no account — so an unknown e-mail costs the same bcrypt time as a known
    // one and the answer's timing does not say which it was.
    const passwordMatches = await bcrypt.compare(dto.password, user?.passwordHash ?? (await absentAccountHash()));
    if (!user || !user.passwordHash || !passwordMatches) {
      await this.loginAttempts.failed(attemptKeys);
      throw invalidCredentials();
    }

    await this.loginAttempts.succeeded(attemptKeys);

    // Only somebody who knows the password learns that the account is
    // inactive. Asked before the password, this answer told anybody that the
    // e-mail belonged to a (deactivated) account.
    if (!user.isActive) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: ACCOUNT_INACTIVE_CODE,
        message: 'User is inactive',
      });
    }

    // Session fixation: the caller arrives with a brand-new session id, and any
    // session id they were carrying before they proved who they are is revoked.
    // A cookie planted on the browser beforehand is therefore worthless — it
    // names a session that is dead by the time the password was accepted.
    await this.revokeSession(meta.currentSessionId ?? null);

    const session = await createSessionForUser(this.prisma, user.id, meta, {
      rememberMe: dto.rememberMe === true,
    });

    return {
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
      rememberMe: session.rememberMe,
      // ADMIN-MFA-001: a staff session is not signed in until it proves a code
      // (StaffAuthenticatorService). The key is absent for everybody else.
      user: isStaffRole(user.role) ? { ...toSafeUser(user), mfaRequired: true } : toSafeUser(user),
    };
  }

  async logout(sessionId: string | null) {
    await this.revokeSession(sessionId);
  }

  /** Marks one session revoked. Idempotent, and safe to call with null. */
  async revokeSession(
    sessionId: string | null,
    client: Pick<Prisma.TransactionClient, 'session'> = this.prisma,
  ) {
    if (!sessionId) {
      return;
    }

    await client.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** `touch: false` for a read the page made on its own: it answers, and is not activity. */
  async getUserForSession(sessionId: string | null, options: { touch: boolean } = { touch: true }): Promise<AuthUser | null> {
    const resolved = await this.resolveSession(sessionId, { touch: options.touch });
    return resolved?.user ?? null;
  }

  /**
   * The staff session waiting for its second factor, or null — for a session
   * already verified, a customer's, a dead one, or one older than the step may
   * take. The only read that answers for such a session; every other one
   * treats it as signed out.
   */
  async getPendingStaffSession(sessionId: string | null): Promise<PendingStaffSession | null> {
    const resolved = await this.resolveSession(sessionId, { touch: false, pendingStaff: true });
    return resolved?.pending ?? null;
  }

  /**
   * The session's remaining life, without spending any of it.
   *
   * Deliberately does NOT touch `lastSeenAt`. This is what a client polls to
   * know when to warn somebody, and a read that slid the idle window would make
   * an open tab immortal — the warning would never be reached, and an
   * unattended browser would stay signed in forever.
   */
  async getSessionStatus(sessionId: string | null): Promise<SessionStatus | null> {
    const resolved = await this.resolveSession(sessionId, { touch: false });
    return resolved ? toSessionStatus(resolved.session) : null;
  }

  /**
   * Records activity and returns the extended window.
   *
   * The one place a client may slide the idle clock on purpose — "keep me
   * signed in", and the throttled heartbeat behind real interaction. It can
   * only extend the idle window: `expiresAt` is never rewritten, so a session
   * cannot renew itself past its absolute lifetime however often this is
   * called.
   */
  async touchSession(sessionId: string | null): Promise<SessionStatus | null> {
    const resolved = await this.resolveSession(sessionId, { touch: true, force: true });
    if (!resolved) {
      return null;
    }

    return toSessionStatus({ ...resolved.session, lastSeenAt: resolved.lastSeenAt });
  }

  /**
   * Validates a session against the database and, optionally, records activity.
   *
   * Four independent refusals, checked in order and none of them extending
   * another: unknown, revoked, past its absolute expiry, idle for longer than
   * the inactivity window. Every one of them is a fact in the row — no client
   * timestamp, header or query parameter takes part in the decision, so a
   * browser whose clock has been moved cannot change the answer.
   */
  private async resolveSession(
    sessionId: string | null,
    options: { touch: boolean; force?: boolean; pendingStaff?: boolean },
  ) {
    if (!sessionId) {
      return null;
    }

    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            name: true,
            role: true,
            isActive: true,
            // The account's own proofs of its address and its number, for
            // its own screens only — this read answers to the session and
            // nobody else.
            emailVerifiedAt: true,
            phoneVerifiedAt: true,
            /*
             * The admin capabilities this session carries (PR-0).
             *
             * Read here, with the session, rather than on each guarded request:
             * the session row is fetched on every authenticated call anyway, so
             * this costs one join instead of a second round trip per route, and
             * every guard in the request sees the same answer.
             *
             * Two filters, and both are the point. `revokedAt: null` drops an
             * assignment somebody took away; `role.isActive` drops every
             * assignment of a role that was deactivated — so deactivating a
             * role removes the capability from everyone who held it, without a
             * single assignment row being touched. A revoked assignment and an
             * inactive role are therefore indistinguishable from never having
             * held it, which is what both are meant to mean.
             *
             * Nothing is cached anywhere: the next request re-reads it, so a
             * change takes effect on the operator's next click rather than at
             * their next sign-in.
             */
            adminRoleAssignments: {
              where: { revokedAt: null, role: { isActive: true } },
              select: { role: { select: { permissions: { select: { permission: true } } } } },
            },
          },
        },
      },
    });

    if (!session || session.revokedAt) {
      return null;
    }

    const now = Date.now();

    // Absolute lifetime, fixed at creation and never moved forward here.
    if (session.expiresAt.getTime() <= now) {
      return null;
    }

    // Idle timeout, under this session's own policy. `Session.rememberMe` is
    // what selects it, so a remembered session is never measured against the
    // ordinary window and an ordinary one is never given the remembered one.
    // `lastSeenAt` has a database default, so it is always set; falling back to
    // createdAt costs nothing and cannot read as "never idle".
    const lastSeenAt = session.lastSeenAt ?? session.createdAt;
    if (
      effectiveExpiry({
        expiresAt: session.expiresAt,
        lastSeenAt,
        rememberMe: session.rememberMe,
      }).getTime() <= now
    ) {
      return null;
    }

    if (!session.user.isActive) {
      throw new ForbiddenException('User is inactive');
    }

    // ADMIN-MFA-001. Decided here, where every read of a session passes, so no
    // route of either application can forget to ask.
    const pendingStaff = isStaffRole(session.user.role) && session.mfaVerifiedAt === null;
    if (pendingStaff !== (options.pendingStaff ?? false)) {
      return null;
    }
    if (pendingStaff && session.createdAt.getTime() + STAFF_SECOND_FACTOR_WAIT_MS <= now) {
      return null;
    }

    let effectiveLastSeenAt = lastSeenAt;

    if (options.touch) {
      // Bounded, so an active user does not turn one row into a write hot spot.
      // An explicit "keep me signed in" bypasses the bound: the whole point of
      // that click is to move the mark now.
      const since = now - lastSeenAt.getTime();
      if (options.force || since > sessionTouchIntervalSeconds() * 1000) {
        effectiveLastSeenAt = new Date();
        await this.prisma.session.update({
          where: { id: session.id },
          data: { lastSeenAt: effectiveLastSeenAt },
        });
      }
    }

    const { adminRoleAssignments, ...account } = session.user;

    return {
      // `adminRoleAssignments` is folded into a flat, de-duplicated permission
      // list here and never travels further: nothing downstream needs to know
      // which role granted what, and an AuthUser carrying role rows would
      // invite a caller to reason about them instead of about capabilities.
      user: { ...account, permissions: flattenPermissions(adminRoleAssignments) },
      lastSeenAt: effectiveLastSeenAt,
      pending: pendingStaff
        ? {
            id: session.id,
            userId: session.userId,
            email: session.user.email,
            expiresAt: session.expiresAt,
            rememberMe: session.rememberMe,
            enrolment: session.mfaEnrolment,
          }
        : null,
      session: {
        expiresAt: session.expiresAt,
        lastSeenAt: effectiveLastSeenAt,
        rememberMe: session.rememberMe,
      },
    };
  }

  private async register(dto: RegisterDto, role: MarketplaceAccountKind, meta: SessionMeta) {
    const name = normalizeRequiredString(dto.name, 'Name');
    const email = normalizeRequiredEmail(dto.email);
    const phone = normalizeOptionalPhone(dto.phone);
    const passwordHash = await bcrypt.hash(dto.password, 12);

    // The pre-read is not what enforces anything — two simultaneous
    // registrations can both pass it; the unique indexes do. Every refusal,
    // from here or from the insert below, goes through refuseIdentityConflict
    // so the loser's answer depends only on who holds the address once the
    // race is decided, never on which read ran before the winner committed.
    try {
      await this.assertContactFree(email, phone);
    } catch (error) {
      if (error instanceof AccountIdentityConflictException) {
        return this.refuseIdentityConflict(email, role, error);
      }
      throw error;
    }

    try {
      // The account, the end of the browser's previous session and the new
      // session are one fact. Written apart, a failure in the middle left an
      // account behind while the visitor read an error, and their retry was
      // told the address is taken.
      const { user, session } = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            name,
            email,
            phone,
            role,
            isActive: true,
            passwordHash,
            customerOrigin: role === UserRole.CUSTOMER ? CustomerOrigin.REGISTERED : null,
          },
          select: {
            id: true,
            email: true,
            phone: true,
            name: true,
            role: true,
            isActive: true,
          },
        });

        await this.revokeSession(meta.currentSessionId ?? null, tx);

        // Registration never asks to be remembered: the checkbox lives on the
        // sign-in screens, and somebody creating an account has not been
        // offered the choice. They get an ordinary session.
        const session = await createSessionForUser(tx, user.id, meta);

        return { user, session };
      });

      return {
        sessionId: session.sessionId,
        expiresAt: session.expiresAt,
        rememberMe: session.rememberMe,
        user,
      };
    } catch (error) {
      // The unique indexes on User.phone and User.email are what actually keep
      // one number and one address to one account, so this branch is where a
      // lost race lands. Whoever won it is committed by now. Which index the
      // violation names is a physical detail — a row breaking both reports
      // whichever PostgreSQL checks first — so it only picks the fallback;
      // the cross-role question is asked either way.
      const field = uniqueViolationField(error);
      if (field === null) {
        throw error;
      }

      return this.refuseIdentityConflict(
        email,
        role,
        new AccountIdentityConflictException(field, field === 'phone' ? phone : email),
      );
    }
  }

  /**
   * The one verdict for a registration that collided with an existing account
   * (TEST-FLAKE-001).
   *
   * Asked of the account that holds the address *now*, after the collision:
   * if it is the other kind of account, the answer is the cross-role rule's
   * own sentence; otherwise the identity refusal the caller already built.
   * Cross-role wins over the identity refusal so a visitor who lost a race gets
   * exactly what they would have got had the winner simply been there first,
   * whichever of the pre-read or the unique index noticed the collision and
   * whichever field it noticed it on.
   */
  private async refuseIdentityConflict(
    email: string,
    role: MarketplaceAccountKind,
    fallback: AccountIdentityConflictException,
  ): Promise<never> {
    const holder = await findAccountByEmail(this.prisma, email);
    if (holder && conflictsWithAccountKind(holder, role)) {
      throw crossRoleEmailConflictException();
    }

    throw fallback;
  }

  /**
   * Refuses before the write when the address or the number is already on an
   * account of any kind.
   *
   * Both are read together and judged together: a number on one account and
   * an address on another is refused without naming either, because there is
   * no single account the visitor could be sent to activate. A single match
   * keeps its field on the exception so the controller can offer activation
   * for an auto-created customer — the field never reaches the response.
   */
  private async assertContactFree(email: string, phone: string | null): Promise<void> {
    const [byEmail, byPhone] = await Promise.all([
      findAccountByEmail(this.prisma, email),
      phone ? findAccountByPhone(this.prisma, phone) : Promise.resolve(null),
    ]);

    if (byEmail && byPhone && byEmail.id !== byPhone.id) {
      throw new AccountIdentityConflictException(null, null);
    }

    if (byEmail) {
      throw new AccountIdentityConflictException('email', email);
    }

    if (byPhone) {
      throw new AccountIdentityConflictException('phone', phone);
    }
  }
}

function toSafeUser(user: {
  id: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  role: AuthUser['role'];
  isActive: boolean;
}) {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    name: user.name,
    role: user.role,
    isActive: user.isActive,
  };
}

function normalizeRequiredString(value: unknown, fieldName: string) {
  if (typeof value !== 'string') {
    throw new BadRequestException(`${fieldName} is required`);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new BadRequestException(`${fieldName} cannot be empty`);
  }

  return trimmed;
}

/**
 * The address as it is stored and compared: trimmed and folded, and rejected
 * outright when nothing survives that. Shared with every other flow through
 * `common/account-email.ts`, so a lookup can never miss an account over a
 * capital letter.
 */
function normalizeRequiredEmail(value: unknown) {
  const normalized = normalizeAccountEmail(typeof value === 'string' ? value : null);
  if (!normalized) {
    throw new BadRequestException('Email is required');
  }

  return normalized;
}

function normalizeOptionalPhone(value: string | null | undefined) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== 'string') {
    throw new BadRequestException('Phone must be a string');
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new BadRequestException('Phone cannot be empty when provided');
  }

  // Stored in E.164 and nothing else, so that the unique index on User.phone
  // is a rule about numbers rather than about spellings.
  return canonicalAccountPhone(trimmed);
}

/**
 * The union of the permissions of a set of live assignments, sorted and
 * without duplicates.
 *
 * Two roles may legitimately hold the same permission, and the guard asks
 * "does this set contain X" — so the shape that matters is a set, and sorting
 * it only makes the API response and its tests stable.
 */
function flattenPermissions(
  assignments: readonly { role: { permissions: readonly { permission: AdminPermission }[] } }[],
): AdminPermission[] {
  const held = new Set<AdminPermission>();
  for (const assignment of assignments) {
    for (const { permission } of assignment.role.permissions) {
      held.add(permission);
    }
  }
  return [...held].sort();
}

/**
 * The one answer to a wrong e-mail, a wrong password and a password-less
 * account alike. Neutral by design: it never says which of the two was wrong.
 */
function invalidCredentials() {
  return new UnauthorizedException({
    statusCode: 401,
    error: 'Unauthorized',
    code: INVALID_CREDENTIALS_CODE,
    message: 'E-posta veya şifre hatalı.',
  });
}

let absentHash: Promise<string> | null = null;

/**
 * A bcrypt hash at the cost real passwords are stored at, made once per
 * process, for the comparison an absent account still pays for.
 */
function absentAccountHash(): Promise<string> {
  absentHash ??= bcrypt.hash(`absent-account-${Math.random()}`, 12);
  return absentHash;
}
