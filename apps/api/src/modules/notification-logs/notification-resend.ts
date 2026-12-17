import type { Logger } from '@nestjs/common';
import { NotificationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { maskEmail } from '../notifications/mask';
import type { AttemptClaim, NotificationDispatcher } from '../notifications/notification-dispatcher.service';
import type { TransactionalMailService } from '../notifications/transactional-mail.service';

/**
 * Re-sends one row its caller has just claimed (FAILED → PENDING, stamped
 * `lastAttemptAt = claim.claimedAt`), and records what came of it on that row.
 * Returns the failure class, or null when the provider accepted it or the row
 * turned out to be owned elsewhere.
 *
 * The rebuilt address has to be the recorded one. The raw address was never
 * stored, but the mask is a strong enough statement: a message that would now
 * go to a different person is not a retry of this row, and a source whose
 * recipient changed hands is exactly the case this must refuse. (For an
 * uncertain attempt the gate's digest check is the stronger guard: the address
 * is part of what it hashes.)
 */
export async function resendClaimedRow(
  services: {
    prisma: PrismaService;
    dispatcher: NotificationDispatcher;
    mail: Pick<TransactionalMailService, 'composeRetryMessage'>;
    logger: Logger;
  },
  row: { id: string; template: string; dedupeKey: string | null; maskedRecipient: string },
  claim: AttemptClaim,
): Promise<string | null> {
  const message = await services.mail.composeRetryMessage(row.template, row.dedupeKey);

  if (message && maskEmail(message.to) === row.maskedRecipient) {
    const outcome = await services.dispatcher.resendExistingEmail(row.id, message, row.maskedRecipient, claim);
    return outcome.errorCode;
  }

  services.logger.warn(`[${row.template}] retry refused for ${row.maskedRecipient}: SOURCE_UNAVAILABLE`);
  await services.prisma.notificationLog.updateMany({
    where: { id: row.id, status: NotificationStatus.PENDING, lastAttemptAt: claim.claimedAt },
    data: {
      status: NotificationStatus.FAILED,
      failedAt: new Date(),
      errorCode: 'SOURCE_UNAVAILABLE',
      // A source that went away does not make an uncertain attempt unsent.
      ...(claim.prior === 'UNCERTAIN' ? { deliveryUncertainSince: new Date() } : {}),
    },
  });
  return 'SOURCE_UNAVAILABLE';
}
