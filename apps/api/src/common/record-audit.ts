import { Prisma, RecordAuditAction, RecordAuditEntity, UserRole } from '@prisma/client';
import { mayEmbedStaffEmail } from '../modules/auth/embedded-permissions';
import type { AuthUser } from '../modules/auth/auth.types';
import {
  AdminAuditEntry,
  AdminAuditPage,
  AUDIT_ORDER,
  AuditChange,
  AuditPageQueryDto,
  auditPage,
  auditPaging,
  readAuditChanges,
  toAuditJson,
} from './admin-audit';

/**
 * A-02 — who moved a request, closed a package purchase, or changed a
 * provider's details and services (RecordAuditLog), in the one shape every
 * "Neler oldu" reads.
 *
 * Written inside the transaction that makes the change, from the values that
 * transaction read and wrote. An empty change list writes nothing: re-saving
 * the same status is not a move. What the system does on its own (an expiry,
 * an automatic publication) has no actor and is not written here.
 */
export async function recordAudit(
  tx: Prisma.TransactionClient,
  input: {
    entityType: RecordAuditEntity;
    entityId: string;
    action: RecordAuditAction;
    changes: AuditChange[];
    actorId: string;
    reason?: string | null;
    note?: string | null;
  },
): Promise<void> {
  if (input.changes.length === 0) return;
  await tx.recordAuditLog.create({
    data: {
      entityType: input.entityType,
      entityId: input.entityId,
      action: input.action,
      changes: toAuditJson(input.changes),
      actorId: input.actorId,
      reason: input.reason ?? null,
      note: input.note ?? null,
    },
    select: { id: true },
  });
}

/** A status move as a change list; empty when nothing moved. */
export function statusChange(from: string, to: string): AuditChange[] {
  return from === to ? [] : [{ field: 'status', from, to }];
}

/** One record's history, newest first. The caller has checked the record and the permission. */
export async function readRecordAudit(
  prisma: { recordAuditLog: Prisma.TransactionClient['recordAuditLog'] },
  entityType: RecordAuditEntity,
  entityId: string,
  query: AuditPageQueryDto | undefined,
  viewer: AuthUser,
): Promise<AdminAuditPage> {
  const { page, pageSize, skip } = auditPaging(query);
  const where = { entityType, entityId } satisfies Prisma.RecordAuditLogWhereInput;
  const [total, rows] = await Promise.all([
    prisma.recordAuditLog.count({ where }),
    prisma.recordAuditLog.findMany({
      where,
      orderBy: [...AUDIT_ORDER],
      skip,
      take: pageSize,
      select: {
        id: true,
        action: true,
        changes: true,
        reason: true,
        note: true,
        createdAt: true,
        actor: { select: { id: true, name: true, email: true, role: true } },
      },
    }),
  ]);
  const staffEmail = mayEmbedStaffEmail(viewer);
  const items = rows.map(({ actor, ...row }): AdminAuditEntry => {
    // A request is also finished or cancelled by the customer who owns it.
    // Their address is the account's, not this history's.
    const isStaffActor = actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN;
    return {
      id: row.id,
      domain: entityType,
      action: row.action,
      actor: {
        id: actor.id,
        name: actor.name,
        ...(isStaffActor && staffEmail ? { email: actor.email } : {}),
      },
      actorKind: isStaffActor ? 'STAFF' : actor.role === UserRole.CUSTOMER ? 'CUSTOMER' : 'PROVIDER',
      target: { type: entityType, id: entityId },
      changes: readAuditChanges(row.changes),
      reason: row.reason,
      note: row.note,
      createdAt: row.createdAt,
    };
  });
  return auditPage(items, total, page, pageSize);
}
