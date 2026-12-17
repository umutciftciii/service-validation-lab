import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { normalizeAccountEmail } from '../../common/account-email';
import {
  canonicalAccountPhone,
  findAccountByPhone,
  uniqueViolationField,
} from '../../common/account-identity';
import { AuditPageQueryDto } from '../../common/admin-audit';
import { parseAdminDateRange } from '../../common/admin-date-range';
import { parseAdminTextSearch, phoneColumnMatchers } from '../../common/admin-search';
import { readAccountStatusHistory } from '../../common/account-status-history';
import { PrismaService } from '../../prisma/prisma.service';
import { isSuperAdmin, STAFF_ROLES } from '../auth/admin-permissions';
import { AuthUser } from '../auth/auth.types';
import { revokeUserSessions } from '../auth/revoke-user-sessions';
import { staffAuthenticatorSummary } from '../auth/staff-authenticator.service';
import { AdminInviteService } from './admin-invite.service';
import { CreateUserDto } from './dto/create-user.dto';
import {
  ListUsersDto,
  UserSortDirection,
  UserSortField,
} from './dto/list-users.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';

/**
 * The refusal for an ADMIN who holds ADMIN_USERS_STATUS and points it at a
 * SUPER_ADMIN (ADMIN-DESTRUCTIVE-CONFIRMATION-001). Its own code rather than
 * INSUFFICIENT_PERMISSION: the caller holds the permission the route asks for;
 * what it lacks is the account kind the target demands.
 */
export const SUPER_ADMIN_TARGET_REQUIRES_SUPER_ADMIN = 'SUPER_ADMIN_TARGET_REQUIRES_SUPER_ADMIN';

/**
 * The refusals for a staff account whose address or number another account
 * already holds (AUTH-REG-002). Machine-readable so the admin screen can say
 * which field to change without parsing a sentence; the sentences are the ones
 * this route has always given. Unlike the marketplace's identity refusal these
 * may name the field — the caller is an operator with ADMIN_USERS_CREATE, who
 * can read every account anyway.
 *
 * The same answer comes from the pre-read and from the unique index, so the
 * loser of two simultaneous creates is told exactly what it would have been
 * told had the winner been there first.
 */
export const ADMIN_USER_EMAIL_CONFLICT = 'ADMIN_USER_EMAIL_CONFLICT';
export const ADMIN_USER_PHONE_CONFLICT = 'ADMIN_USER_PHONE_CONFLICT';

function adminUserConflictException(field: 'email' | 'phone'): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: 'Conflict',
    code: field === 'phone' ? ADMIN_USER_PHONE_CONFLICT : ADMIN_USER_EMAIL_CONFLICT,
    message:
      field === 'phone'
        ? 'Bu telefon başka bir kullanıcıya ait.'
        : 'Bu e-posta başka bir kullanıcıya ait.',
  });
}

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

type UserListItem = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  role: UserRole;
  isActive: boolean;
  hasPassword: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  activeSessionCount: number;
};

@Injectable()
export class UsersService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AdminInviteService) private readonly adminInviteService: AdminInviteService,
  ) {}

  async create(dto: CreateUserDto, actor: AuthUser) {
    const name = dto.name.trim();
    // The one normalisation an address goes through anywhere — the form
    // `User_email_normalized_check` admits.
    const email = normalizeAccountEmail(dto.email) ?? '';
    // E.164 like every other path that writes User.phone, so the unique index
    // is a rule about numbers rather than about spellings.
    const phone = dto.phone && dto.phone.trim() ? canonicalAccountPhone(dto.phone) : null;

    if (name.length < 2) {
      throw new BadRequestException('Name must be at least 2 characters');
    }

    const existingEmail = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (existingEmail) {
      throw adminUserConflictException('email');
    }

    if (phone) {
      const existingPhone = await findAccountByPhone(this.prisma, phone);
      if (existingPhone) {
        throw adminUserConflictException('phone');
      }
    }

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            name,
            email,
            phone,
            /*
             * A staff account, never a super admin (PR-0, RG-7 §12.1).
             *
             * This route used to mint SUPER_ADMIN directly, which meant the
             * authority to add a colleague was the authority to add somebody
             * with every capability there is — including the authority to add
             * more of them. It now creates an ADMIN: an account that can do
             * nothing at all until a role is assigned to it, and that cannot
             * reach the panel before then.
             *
             * There is no route that promotes an account to SUPER_ADMIN.
             * The bootstrap (prisma/seed.ts) is the only thing that makes one.
             */
            role: UserRole.ADMIN,
            isActive: true,
            passwordHash: null,
            customerOrigin: null,
          },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            isActive: true,
            passwordHash: true,
            createdAt: true,
          },
        });

        const invite = await this.adminInviteService.createForUser(tx, user.id, actor.id);

        return { user, invite };
      });

      return {
        user: {
          id: result.user.id,
          name: result.user.name,
          email: result.user.email,
          phone: result.user.phone,
          role: result.user.role,
          isActive: result.user.isActive,
          hasPassword: result.user.passwordHash !== null,
          createdAt: result.user.createdAt,
        },
        inviteUrl: result.invite.inviteUrl,
        expiresAt: result.invite.expiresAt,
      };
    } catch (error) {
      // A lost race lands here: the unique index on User.email or User.phone is
      // what decided it. Anything else — a CHECK violation included, which
      // would mean a value reached the insert without being canonicalised — is
      // a programming error and is left to surface as one.
      const field = uniqueViolationField(error);
      if (field !== null) {
        throw adminUserConflictException(field);
      }
      throw error;
    }
  }

  createInviteLink(userId: string, actor: AuthUser) {
    return this.adminInviteService.regenerateForUser(userId, actor.id);
  }

  async list(filters: ListUsersDto) {
    const page = filters.page ?? 1;
    const pageSize = clampPageSize(filters.pageSize);
    const sortBy: UserSortField = filters.sortBy ?? 'createdAt';
    const sortDir: UserSortDirection = filters.sortDir ?? 'desc';

    const createdRange = parseAdminDateRange(
      filters.createdFrom,
      filters.createdTo,
      'createdFrom',
      'createdTo',
    );
    const lastLoginRange = parseAdminDateRange(
      filters.lastLoginFrom,
      filters.lastLoginTo,
      'lastLoginFrom',
      'lastLoginTo',
    );

    const where: Prisma.UserWhereInput = {
      role: { in: [...STAFF_ROLES] },
    };

    const search = await parseAdminTextSearch(this.prisma, filters.q);
    if (search) {
      where.OR = [
        { name: { contains: search.text, mode: 'insensitive' } },
        { nameSearch: { contains: search.folded } },
        { email: { contains: search.text, mode: 'insensitive' } },
        ...phoneColumnMatchers(search).map((phone) => ({ phone })),
      ];
    }

    if (filters.isActive !== undefined) {
      where.isActive = filters.isActive === 'true';
    }

    if (filters.hasPassword !== undefined) {
      where.passwordHash = filters.hasPassword === 'true' ? { not: null } : null;
    }

    if (createdRange) {
      where.createdAt = createdRange;
    }
    if (lastLoginRange) {
      where.lastLoginAt = lastLoginRange;
    }

    const orderBy = buildUserOrderBy(sortBy, sortDir);

    const [total, rows] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
          passwordHash: true,
        },
      }),
    ]);

    const userIds = rows.map((row) => row.id);

    const sessionCounts =
      userIds.length === 0
        ? ([] as Array<{ userId: string; _count: { _all: number } }>)
        : await this.prisma.session.groupBy({
            by: ['userId'],
            where: {
              userId: { in: userIds },
              revokedAt: null,
              expiresAt: { gt: new Date() },
              mfaVerifiedAt: { not: null },
            },
            _count: { _all: true },
          });

    const sessionCountByUser = new Map<string, number>();
    for (const row of sessionCounts) {
      sessionCountByUser.set(row.userId, row._count._all);
    }

    const items: UserListItem[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      role: row.role,
      isActive: row.isActive,
      hasPassword: row.passwordHash !== null,
      lastLoginAt: row.lastLoginAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      activeSessionCount: sessionCountByUser.get(row.id) ?? 0,
    }));

    const hasNextPage = page * pageSize < total;

    return {
      items,
      total,
      page,
      pageSize,
      hasNextPage,
    };
  }

  async detail(id: string) {
    const user = await this.prisma.user.findFirst({
      // Both staff kinds: the SUPER_ADMIN accounts that existed before PR-0
      // must not vanish from the screen that lists them.
      where: { id, role: { in: [...STAFF_ROLES] } },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
        passwordHash: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const hasPassword = user.passwordHash !== null;
    const now = new Date();

    const activeSessionCount = await this.prisma.session.count({
      where: {
        userId: id,
        revokedAt: null,
        expiresAt: { gt: now },
        // A password without its second factor is not signed in (ADMIN-MFA-001).
        mfaVerifiedAt: { not: null },
      },
    });

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        isActive: user.isActive,
        hasPassword,
        lastLoginAt: user.lastLoginAt,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
      metrics: {
        activeSessionCount,
      },
      authenticator: await staffAuthenticatorSummary(this.prisma, id),
    };
  }

  async updateStatus(id: string, dto: UpdateUserStatusDto, actor: AuthUser) {
    const target = await this.prisma.user.findFirst({
      where: { id, role: { in: [...STAFF_ROLES] } },
      select: { id: true, role: true, isActive: true },
    });

    if (!target) {
      throw new NotFoundException('User not found');
    }

    /*
     * A super admin's account is a super admin's to switch, in both directions.
     *
     * ADMIN_USERS_STATUS is delegable, and before this an ADMIN holding it could
     * switch off any super admin but the last one — and, worse, switch a
     * deactivated one back on: an escalation from "may pause staff accounts"
     * to every permission and the three root capabilities. Asked before the
     * no-op answer below, so the refusal does not depend on (or reveal) the
     * target's current state. The two guards after this one — not oneself,
     * not the last active super admin — still apply to a super admin caller.
     */
    if (target.role === UserRole.SUPER_ADMIN && !isSuperAdmin(actor)) {
      throw new ForbiddenException({
        code: SUPER_ADMIN_TARGET_REQUIRES_SUPER_ADMIN,
        message: 'Süper yönetici hesabının durumunu yalnız bir süper yönetici değiştirebilir.',
      });
    }

    if (target.isActive === dto.isActive) {
      return { id: target.id, isActive: target.isActive };
    }

    if (dto.isActive === false) {
      if (actor.id === target.id) {
        throw new ConflictException('Kendi hesabınızı pasifleştiremezsiniz.');
      }

      /*
       * The last super admin stays. Deliberately counts SUPER_ADMIN alone and
       * not staff in general: an ADMIN cannot define roles, create staff or
       * mint invite links, so a platform whose only remaining staff were
       * ADMINs would have nobody able to give anyone else access — including
       * the access needed to fix it.
       *
       * Deactivating an ADMIN is therefore unrestricted, and deactivating the
       * last active SUPER_ADMIN is refused however many ADMINs exist.
       */
      if (target.role === UserRole.SUPER_ADMIN) {
        const activeSuperAdminCount = await this.prisma.user.count({
          where: { role: UserRole.SUPER_ADMIN, isActive: true },
        });
        if (activeSuperAdminCount <= 1) {
          throw new ConflictException('Son aktif süper admin pasifleştirilemez.');
        }
      }
    }

    // ADMIN-ACTION-AUDIT-001: the change and its audit row commit together.
    // Conditional on the value this request read, so two concurrent saves of
    // the same switch produce one change and one row rather than two rows that
    // both claim to have flipped it.
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.user.updateMany({
        where: { id: target.id, isActive: target.isActive },
        data: { isActive: dto.isActive },
      });
      if (changed.count === 1) {
        // A-01: in both directions; see revokeUserSessions.
        await revokeUserSessions(tx, target.id);
        await tx.accountStatusChange.create({
          data: {
            userId: target.id,
            userRole: target.role,
            fromActive: target.isActive,
            toActive: dto.isActive,
            reason: null,
            actorId: actor.id,
          },
          select: { id: true },
        });
      }
      return tx.user.findUniqueOrThrow({ where: { id: target.id }, select: { id: true, isActive: true } });
    });
  }

  /**
   * A staff account's status history, newest first (ADMIN-ACTION-AUDIT-001):
   * every admin activate/deactivate recorded since the audit existed. The
   * actor's e-mail follows `staffActorSelect` — this route's own permission
   * is ADMIN_USERS_READ, so it is present.
   */
  async statusHistory(id: string, query: AuditPageQueryDto | undefined, viewer: AuthUser) {
    const user = await this.prisma.user.findFirst({
      where: { id, role: { in: [...STAFF_ROLES] } },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return readAccountStatusHistory(this.prisma, id, 'STAFF_ACCOUNT', query, viewer);
  }
}

function clampPageSize(value: number | undefined): number {
  if (!value || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(Math.floor(value), MAX_PAGE_SIZE);
}

function buildUserOrderBy(
  sortBy: UserSortField,
  sortDir: UserSortDirection,
): Prisma.UserOrderByWithRelationInput[] {
  const direction = sortDir === 'asc' ? Prisma.SortOrder.asc : Prisma.SortOrder.desc;
  const tiebreaker: Prisma.UserOrderByWithRelationInput = { id: Prisma.SortOrder.asc };
  switch (sortBy) {
    case 'name':
      return [{ name: { sort: direction, nulls: 'last' } }, tiebreaker];
    case 'email':
      return [{ email: { sort: direction, nulls: 'last' } }, tiebreaker];
    case 'role':
      return [{ role: direction }, tiebreaker];
    case 'isActive':
      return [{ isActive: direction }, tiebreaker];
    case 'lastLoginAt':
      return [{ lastLoginAt: { sort: direction, nulls: 'last' } }, tiebreaker];
    case 'createdAt':
    default:
      return [{ createdAt: direction }, tiebreaker];
  }
}
