import type { Prisma } from '@prisma/client';

/**
 * Ends every session an account has (A-01).
 *
 * Called in the transaction that switches an account off *and* in the one that
 * switches it back on. Off alone is not enough: an inactive account's session
 * is refused but its row stays alive, so a sign-in that raced the switch, or a
 * row from before this rule, would start working again the moment the account
 * is reactivated. Whoever held a cookie then signs in again.
 */
export async function revokeUserSessions(
  tx: Pick<Prisma.TransactionClient, 'session'>,
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
}
