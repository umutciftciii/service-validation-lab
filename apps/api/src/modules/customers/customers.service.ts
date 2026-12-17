import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AdminPermission, CustomerOrigin, OfferStatus, Prisma, UserRole } from '@prisma/client';
import type { AuthUser } from '../auth/auth.types';
import { mayEmbed, staffActorSelect } from '../auth/embedded-permissions';
import { revokeUserSessions } from '../auth/revoke-user-sessions';
import { INSUFFICIENT_PERMISSION } from '../auth/permissions.guard';
import { AuditPageQueryDto } from '../../common/admin-audit';
import { parseAdminDateRange } from '../../common/admin-date-range';
import { parseAdminTextSearch } from '../../common/admin-search';
import { readAccountStatusHistory } from '../../common/account-status-history';
import { PrismaService } from '../../prisma/prisma.service';
import { customerCountSql, customerListWhere, customerPageSql } from './customer-list-query';
import { CreateCustomerNoteDto } from './dto/create-customer-note.dto';
import {
  CustomerSortDirection,
  CustomerSortField,
  ListCustomersDto,
} from './dto/list-customers.dto';
import { UpdateCustomerStatusDto } from './dto/update-customer-status.dto';
import { requestQualityLabel } from '../service-requests/request-quality';

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

const RECENT_REQUESTS_LIMIT = 10;
const RECENT_OFFERS_LIMIT = 10;
const ACCEPTED_OFFERS_LIMIT = 10;

type CustomerListItem = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  isActive: boolean;
  createdAt: Date;
  lastLoginAt: Date | null;
  customerOrigin: CustomerOrigin | null;
  /**
   * The account's own proofs — `User.emailVerifiedAt` / `User.phoneVerifiedAt`
   * and nothing else. A request of theirs verified by one-time code says
   * nothing here: that proof was for the request's number at the time, not
   * for the account's number now. NULL is "never proven", including every
   * account older than the columns.
   */
  emailVerifiedAt: Date | null;
  phoneVerifiedAt: Date | null;
  requestCount: number;
  offerCount: number;
  acceptedOfferCount: number;
  lastRequestAt: Date | null;
  lastRequestCity: string | null;
};

@Injectable()
export class CustomersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /**
   * The operator's customer list (CUSTOMERS_READ).
   *
   * The account columns are this route's. The request figures (count, last
   * request, its city, and the unlinked-request notice) are REQUESTS_READ's
   * and the offer figures OFFERS_READ's: absent from every row for a caller
   * without that permission, and not computed at all. Sorting or filtering by
   * one of them would answer the same question through the order of the rows,
   * so those parameters are refused (403) instead of ignored; the default sort
   * falls back to the account's own creation date.
   */
  async list(filters: ListCustomersDto, viewer: AuthUser | null = null) {
    const scope = customerEmbedScope(viewer);
    const page = filters.page ?? 1;
    const pageSize = clampPageSize(filters.pageSize);
    const sortBy: CustomerSortField =
      filters.sortBy ?? (scope.requests ? 'lastRequestAt' : 'createdAt');
    const sortDir: CustomerSortDirection = filters.sortDir ?? 'desc';

    const needsRequests =
      REQUEST_SORT_FIELDS.has(sortBy) ||
      Boolean(filters.city || filters.lastRequestFrom || filters.lastRequestTo);
    const needsOffers = OFFER_SORT_FIELDS.has(sortBy);
    if ((needsRequests && !scope.requests) || (needsOffers && !scope.offers)) {
      throw new ForbiddenException({
        code: INSUFFICIENT_PERMISSION,
        message: 'Insufficient permission',
      });
    }

    const lastRequestRange = parseAdminDateRange(
      filters.lastRequestFrom,
      filters.lastRequestTo,
      'lastRequestFrom',
      'lastRequestTo',
    );

    const where = customerListWhere({
      search: await parseAdminTextSearch(this.prisma, filters.q),
      customerOrigin: filters.customerOrigin as CustomerOrigin | undefined,
      city: filters.city,
      lastRequestRange,
    });

    // ADMIN-SEARCH-PAGINATION-001: the database counts the match and returns
    // the page's ids in list order; nothing past this page is read. One
    // snapshot, so the total and the page cannot disagree.
    const [[{ total }], pageIds] = await this.prisma.$transaction(
      [
        this.prisma.$queryRaw<[{ total: number }]>(customerCountSql(where)),
        this.prisma.$queryRaw<Array<{ id: string }>>(customerPageSql(where, sortBy, sortDir, page, pageSize)),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const customerIds = pageIds.map((row) => row.id);

    const customerRows = customerIds.length === 0
      ? []
      : await this.prisma.user.findMany({
          where: { id: { in: customerIds } },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            isActive: true,
            createdAt: true,
            lastLoginAt: true,
            customerOrigin: true,
            // Two more columns on the same row — no lookup per customer.
            emailVerifiedAt: true,
            phoneVerifiedAt: true,
          },
        });
    const rowById = new Map(customerRows.map((row) => [row.id, row]));
    // In the page's order. A customer removed between the two reads is left
    // out rather than shown half-read.
    const customers = customerIds.flatMap((id) => {
      const row = rowById.get(id);
      return row ? [row] : [];
    });

    // The page's figures, for the page's customers only.
    const [requestStats, offerStats, lastRequests, anonymousRequestCount] = await Promise.all([
      customerIds.length === 0 || !scope.requests
        ? Promise.resolve(
            [] as Array<{
              customerId: string | null;
              _count: { _all: number };
              _max: { submittedAt: Date | null };
            }>,
          )
        : this.prisma.serviceRequest.groupBy({
            by: ['customerId'],
            where: { customerId: { in: customerIds } },
            _count: { _all: true },
            _max: { submittedAt: true },
          }),
      customerIds.length === 0 || !scope.offers
        ? Promise.resolve([] as Array<{ customerId: string; status: OfferStatus; count: number }>)
        : this.prisma.$queryRaw<
            Array<{ customerId: string; status: OfferStatus; count: bigint }>
          >(Prisma.sql`
            SELECT sr."customerId" AS "customerId", o."status" AS "status", COUNT(*)::bigint AS "count"
            FROM "Offer" o
            JOIN "ServiceRequest" sr ON sr."id" = o."requestId"
            WHERE sr."customerId" IN (${Prisma.join(customerIds)})
            GROUP BY sr."customerId", o."status"
          `).then((rows) =>
            rows.map((row) => ({
              customerId: row.customerId,
              status: row.status,
              count: Number(row.count),
            })),
          ),
      customerIds.length === 0 || !scope.requests
        ? Promise.resolve([] as Array<{ customerId: string; city: string; submittedAt: Date }>)
        : this.prisma.$queryRaw<
            Array<{ customerId: string; city: string; submittedAt: Date }>
          >(Prisma.sql`
            SELECT DISTINCT ON ("customerId") "customerId", "city", "submittedAt"
            FROM "ServiceRequest"
            WHERE "customerId" IN (${Prisma.join(customerIds)})
            ORDER BY "customerId", "submittedAt" DESC, "id" DESC
          `),
      scope.requests
        ? this.prisma.serviceRequest.count({ where: { customerId: null } })
        : Promise.resolve(null),
    ]);

    const requestStatsByCustomer = new Map<
      string,
      { count: number; lastSubmittedAt: Date | null }
    >();
    for (const row of requestStats) {
      if (!row.customerId) continue;
      requestStatsByCustomer.set(row.customerId, {
        count: row._count._all,
        lastSubmittedAt: row._max.submittedAt ?? null,
      });
    }

    const offerStatsByCustomer = new Map<string, { total: number; accepted: number }>();
    for (const row of offerStats) {
      const current = offerStatsByCustomer.get(row.customerId) ?? { total: 0, accepted: 0 };
      current.total += row.count;
      if (row.status === OfferStatus.ACCEPTED) {
        current.accepted += row.count;
      }
      offerStatsByCustomer.set(row.customerId, current);
    }

    const lastRequestByCustomer = new Map<string, { city: string; submittedAt: Date }>();
    for (const row of lastRequests) {
      lastRequestByCustomer.set(row.customerId, {
        city: row.city,
        submittedAt: row.submittedAt,
      });
    }

    const items: CustomerListItem[] = customers.map((customer) => {
      const requestStat = requestStatsByCustomer.get(customer.id);
      const offerStat = offerStatsByCustomer.get(customer.id);
      const lastRequest = lastRequestByCustomer.get(customer.id);
      return {
        id: customer.id,
        name: customer.name,
        email: customer.email,
        phone: customer.phone,
        isActive: customer.isActive,
        createdAt: customer.createdAt,
        lastLoginAt: customer.lastLoginAt,
        customerOrigin: customer.customerOrigin,
        emailVerifiedAt: customer.emailVerifiedAt,
        phoneVerifiedAt: customer.phoneVerifiedAt,
        requestCount: requestStat?.count ?? 0,
        offerCount: offerStat?.total ?? 0,
        acceptedOfferCount: offerStat?.accepted ?? 0,
        lastRequestAt: requestStat?.lastSubmittedAt ?? lastRequest?.submittedAt ?? null,
        lastRequestCity: lastRequest?.city ?? null,
      };
    });

    return {
      items: items.map((item) => toCustomerListRow(item, scope)),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      hasNextPage: page * pageSize < total,
      meta: anonymousRequestCount !== null ? { anonymousRequestCount } : {},
    };
  }

  /**
   * The operator's customer page (CUSTOMERS_READ).
   *
   * The account is this route's. The customer's requests are REQUESTS_READ's
   * and the offers they received OFFERS_READ's; each block — rows and the
   * figures that count them — is read and carried only for a caller holding
   * that permission, and is absent from the body otherwise (see `mayEmbed`).
   */
  async detail(id: string, viewer: AuthUser | null = null) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        role: true,
        name: true,
        email: true,
        phone: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        lastLoginAt: true,
        customerOrigin: true,
        emailVerifiedAt: true,
        phoneVerifiedAt: true,
        passwordHash: true,
      },
    });

    if (!user || user.role !== UserRole.CUSTOMER) {
      throw new NotFoundException('Customer not found');
    }

    const hasPassword = user.passwordHash !== null;
    const scope = customerEmbedScope(viewer);

    const [requests, offers] = await Promise.all([
      scope.requests ? this.detailRequests(id) : Promise.resolve(null),
      scope.offers ? this.detailOffers(id) : Promise.resolve(null),
    ]);

    return {
      customer: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        isActive: user.isActive,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        lastLoginAt: user.lastLoginAt,
        customerOrigin: user.customerOrigin,
        // The same two account columns the list carries; see CustomerListItem.
        emailVerifiedAt: user.emailVerifiedAt,
        phoneVerifiedAt: user.phoneVerifiedAt,
        hasPassword,
      },
      // Each figure travels with the block it summarises: a caller that may
      // not read the requests is not told how many there are either.
      metrics: {
        ...(requests ? requests.metrics : {}),
        ...(offers ? offers.metrics : {}),
      },
      ...(requests ? { recentRequests: requests.recentRequests } : {}),
      ...(offers ? { recentOffers: offers.recentOffers, acceptedOffers: offers.acceptedOffers } : {}),
    };
  }

  /** The customer's requests, for a caller holding REQUESTS_READ. */
  private async detailRequests(id: string) {
    const [requestCount, lastRequest, recentRequestRows] = await Promise.all([
      this.prisma.serviceRequest.count({ where: { customerId: id } }),
      this.prisma.serviceRequest.findFirst({
        where: { customerId: id },
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
        select: { submittedAt: true },
      }),
      this.prisma.serviceRequest.findMany({
        where: { customerId: id },
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
        take: RECENT_REQUESTS_LIMIT,
        select: {
          id: true,
          requestNumber: true,
          city: true,
          district: true,
          status: true,
          qualityScore: true,
          // The label's inputs; neither leaves this method.
          qualityScoreVersion: true,
          qualityScoreBreakdown: true,
          submittedAt: true,
          category: { select: { name: true } },
          _count: { select: { offers: true } },
        },
      }),
    ]);

    return {
      metrics: { requestCount, lastRequestAt: lastRequest?.submittedAt ?? null },
      recentRequests: recentRequestRows.map((row) => ({
        id: row.id,
        requestNumber: row.requestNumber,
        categoryName: row.category.name,
        city: row.city,
        district: row.district,
        status: row.status,
        qualityLabel: requestQualityLabel(row),
        submittedAt: row.submittedAt,
        offerCount: row._count.offers,
      })),
    };
  }

  /** The offers the customer received, for a caller holding OFFERS_READ. */
  private async detailOffers(id: string) {
    const offerSelect = {
      id: true,
      offerNumber: true,
      requestId: true,
      providerId: true,
      priceAmount: true,
      currency: true,
      status: true,
      submittedAt: true,
      request: { select: { requestNumber: true } },
      provider: { select: { businessName: true } },
    } satisfies Prisma.OfferSelect;

    const [offerCount, acceptedOfferCount, recentOfferRows, acceptedOfferRows] = await Promise.all([
      this.prisma.offer.count({ where: { request: { customerId: id } } }),
      this.prisma.offer.count({
        where: { request: { customerId: id }, status: OfferStatus.ACCEPTED },
      }),
      this.prisma.offer.findMany({
        where: { request: { customerId: id } },
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
        take: RECENT_OFFERS_LIMIT,
        select: offerSelect,
      }),
      this.prisma.offer.findMany({
        where: { request: { customerId: id }, status: OfferStatus.ACCEPTED },
        orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
        take: ACCEPTED_OFFERS_LIMIT,
        select: offerSelect,
      }),
    ]);

    const mapOffer = (row: (typeof recentOfferRows)[number]) => ({
      id: row.id,
      offerNumber: row.offerNumber,
      requestId: row.requestId,
      requestNumber: row.request.requestNumber,
      providerId: row.providerId,
      providerName: row.provider.businessName,
      priceAmount: row.priceAmount,
      currency: row.currency,
      status: row.status,
      submittedAt: row.submittedAt,
    });

    return {
      metrics: { offerCount, acceptedOfferCount },
      recentOffers: recentOfferRows.map(mapOffer),
      acceptedOffers: acceptedOfferRows.map(mapOffer),
    };
  }

  /** Notes with their author; the author's e-mail per `mayEmbedStaffEmail` (ADMIN_USERS_READ). */
  async listNotes(customerId: string, viewer: AuthUser | null = null) {
    await this.assertCustomerExists(customerId);

    const notes = await this.prisma.customerNote.findMany({
      where: { customerId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        note: true,
        createdAt: true,
        updatedAt: true,
        createdBy: staffActorSelect(viewer),
      },
    });

    return { items: notes };
  }

  async createNote(customerId: string, dto: CreateCustomerNoteDto, actorId: string, viewer: AuthUser | null = null) {
    await this.assertCustomerExists(customerId);

    const note = await this.prisma.customerNote.create({
      data: {
        customerId,
        note: dto.note,
        createdById: actorId,
      },
      select: {
        id: true,
        note: true,
        createdAt: true,
        updatedAt: true,
        createdBy: staffActorSelect(viewer),
      },
    });

    return note;
  }

  async updateStatus(customerId: string, dto: UpdateCustomerStatusDto, actor: AuthUser) {
    await this.assertCustomerExists(customerId);

    // ADMIN-ACTION-AUDIT-001: the flip and its audit row commit together. The
    // write is conditional on the value being the other one, so its count is
    // the answer to "did this request change anything": a repeated save still
    // answers 200 with the current value, as it always has, and records no row.
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.user.updateMany({
        where: { id: customerId, role: UserRole.CUSTOMER, isActive: !dto.isActive },
        data: { isActive: dto.isActive },
      });
      if (changed.count === 1) {
        // A-01: in both directions; see revokeUserSessions.
        await revokeUserSessions(tx, customerId);
        await tx.accountStatusChange.create({
          data: {
            userId: customerId,
            userRole: UserRole.CUSTOMER,
            fromActive: !dto.isActive,
            toActive: dto.isActive,
            reason: null,
            actorId: actor.id,
          },
          select: { id: true },
        });
      }
      return tx.user.findUniqueOrThrow({ where: { id: customerId }, select: { id: true, isActive: true } });
    });
  }

  /** The customer's status history, newest first (ADMIN-ACTION-AUDIT-001). */
  async statusHistory(customerId: string, query: AuditPageQueryDto | undefined, viewer: AuthUser) {
    await this.assertCustomerExists(customerId);
    return readAccountStatusHistory(this.prisma, customerId, 'CUSTOMER', query, viewer);
  }

  private async assertCustomerExists(customerId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { id: true, role: true },
    });

    if (!user || user.role !== UserRole.CUSTOMER) {
      throw new NotFoundException('Customer not found');
    }

    return user;
  }
}

function clampPageSize(value: number | undefined): number {
  if (!value || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(Math.floor(value), MAX_PAGE_SIZE);
}

/**
 * Which other domains an operator's customer response may carry
 * (API-ADMIN-CROSS-DOMAIN-PROJECTION-RBAC-001).
 */
type CustomerEmbedScope = { requests: boolean; offers: boolean };

function customerEmbedScope(viewer: AuthUser | null): CustomerEmbedScope {
  return {
    requests: mayEmbed(viewer, AdminPermission.REQUESTS_READ),
    offers: mayEmbed(viewer, AdminPermission.OFFERS_READ),
  };
}

const REQUEST_SORT_FIELDS: ReadonlySet<CustomerSortField> = new Set(['lastRequestAt', 'requestCount']);
const OFFER_SORT_FIELDS: ReadonlySet<CustomerSortField> = new Set(['offerCount', 'acceptedOfferCount']);

/**
 * One row on the way out: the account columns always, each domain's figures
 * only for a caller that may read that domain. A sort on a figure the caller
 * may not read is refused before the page is read.
 */
function toCustomerListRow(item: CustomerListItem, scope: CustomerEmbedScope) {
  const {
    requestCount,
    lastRequestAt,
    lastRequestCity,
    offerCount,
    acceptedOfferCount,
    ...account
  } = item;
  return {
    ...account,
    ...(scope.requests ? { requestCount, lastRequestAt, lastRequestCity } : {}),
    ...(scope.offers ? { offerCount, acceptedOfferCount } : {}),
  };
}
