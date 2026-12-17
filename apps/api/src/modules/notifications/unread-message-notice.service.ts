import { Inject, Injectable, Logger } from '@nestjs/common';
import { MatchRoundStatus, MessageSenderRole, Prisma, ServiceRequestStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { intentRow } from './notification-intents';

/**
 * N-01 — the one e-mail somebody gets about messages they have not read.
 *
 * A message is not mailed when it is written: the other side may be looking at
 * the conversation. Once the oldest unread one has waited
 * {@link UNREAD_NOTICE_DELAY_MS}, its recipient is owed a single notice. The
 * key names that message, so however many follow it, and however often this
 * runs, the same unread streak is never mailed twice. Reading the thread ends
 * the streak; the next unread message starts another, which waits for
 * {@link UNREAD_NOTICE_GAP_MS} since this person's last notice on the thread.
 *
 * Only a live conversation counts — the request's current round, still MATCHED
 * to the thread's offer — which is the rule the unread badge follows. The
 * message's text is never in the mail: it says who wrote and where to read it.
 *
 * `enqueueDue` writes intents only. The delivery job sends them, and the
 * composer re-checks at that moment that the message is still unread.
 */
export const UNREAD_MESSAGE_TEMPLATES = ['message-unread'] as const;

export const UNREAD_NOTICE_DELAY_MS = 30 * 60 * 1000;
export const UNREAD_NOTICE_GAP_MS = 4 * 60 * 60 * 1000;
/** An older streak was mailed already, or predates this feature. Nobody is written to about it now. */
export const UNREAD_NOTICE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

const SCAN_LIMIT = 200;

export function unreadMessageDedupeKey(threadId: string, messageId: string): string {
  return `message-unread:${threadId}:${messageId}`;
}

@Injectable()
export class UnreadMessageNotices {
  private readonly logger = new Logger(UnreadMessageNotices.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async enqueueDue(now: Date = new Date()): Promise<{ enqueued: number }> {
    const dueBefore = new Date(now.getTime() - UNREAD_NOTICE_DELAY_MS);
    const notOlderThan = new Date(now.getTime() - UNREAD_NOTICE_MAX_AGE_MS);
    const gapSince = new Date(now.getTime() - UNREAD_NOTICE_GAP_MS);

    // The oldest unread message per thread and reader. The age bounds are
    // applied to that message, never used to pick another one.
    const rows = await this.prisma.$queryRaw<DueRow[]>(Prisma.sql`
      WITH first_unread AS (
        SELECT DISTINCT ON (m."threadId", m."senderRole")
          m."id" AS "messageId", m."createdAt", m."senderRole",
          t."id" AS "threadId", t."requestId", t."providerId", t."customerUserId", t."providerUserId"
        FROM "MessageThread" t
        JOIN "ServiceRequest" r ON r."id" = t."requestId"
        JOIN "ServiceRequestMatchRound" mr ON mr."id" = t."roundId"
        JOIN "Message" m ON m."threadId" = t."id"
        WHERE t."lastMessageAt" >= ${notOlderThan}
          AND r."currentRoundId" = t."roundId"
          AND r."status" = ${ServiceRequestStatus.MATCHED}::"ServiceRequestStatus"
          AND mr."status" = ${MatchRoundStatus.MATCHED}::"MatchRoundStatus"
          AND r."matchedOfferId" = t."offerId"
          AND mr."matchedOfferId" = t."offerId"
          AND r."customerId" = t."customerUserId"
          AND m."createdAt" > COALESCE(
            CASE WHEN m."senderRole" = ${MessageSenderRole.CUSTOMER}::"MessageSenderRole"
              THEN t."providerLastReadAt" ELSE t."customerLastReadAt" END,
            '-infinity'::timestamp)
        ORDER BY m."threadId", m."senderRole", m."createdAt", m."id"
      )
      SELECT u.*, recipient."id" AS "recipientUserId", recipient."email" AS "email"
      FROM first_unread u
      JOIN "User" recipient ON recipient."id" =
        CASE WHEN u."senderRole" = ${MessageSenderRole.CUSTOMER}::"MessageSenderRole"
          THEN u."providerUserId" ELSE u."customerUserId" END
      WHERE u."createdAt" <= ${dueBefore}
        AND u."createdAt" >= ${notOlderThan}
        AND recipient."isActive"
        AND recipient."email" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "NotificationLog" n
          WHERE n."template" = 'message-unread'
            AND n."dedupeKey" LIKE 'message-unread:' || u."threadId" || ':%'
            AND n."userId" = recipient."id"
            AND (n."createdAt" >= ${gapSince}
              OR n."dedupeKey" = 'message-unread:' || u."threadId" || ':' || u."messageId"))
      ORDER BY u."createdAt", u."messageId"
      LIMIT ${SCAN_LIMIT}
    `);
    if (rows.length === 0) return { enqueued: 0 };

    const created = await this.prisma.notificationLog.createMany({
      data: rows.map((row) =>
        intentRow({
          template: 'message-unread',
          to: row.email,
          dedupeKey: unreadMessageDedupeKey(row.threadId, row.messageId),
          requestId: row.requestId,
          userId: row.recipientUserId,
          // A notice to the customer is not the business's history.
          providerId: row.senderRole === MessageSenderRole.CUSTOMER ? row.providerId : null,
        }),
      ),
      skipDuplicates: true,
    });

    this.logger.log(`Unread message notices enqueued=${created.count}`);
    return { enqueued: created.count };
  }
}

type DueRow = {
  messageId: string;
  threadId: string;
  requestId: string;
  providerId: string;
  senderRole: MessageSenderRole;
  recipientUserId: string;
  email: string;
};
