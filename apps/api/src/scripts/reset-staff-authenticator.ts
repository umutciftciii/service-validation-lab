import { realpathSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { STAFF_ROLES } from '../modules/auth/admin-permissions';
import { attemptKeyHash } from '../modules/auth/login-attempts.service';
import { pendingSetupCode, removeStaffAuthenticator } from '../modules/auth/staff-authenticator.service';
import { parseArgs } from './clear-auth-lock';

/**
 * Takes a staff account's authenticator away (ADMIN-MFA-001), for the operator
 * on the host — the way back in when a super admin has lost both the phone and
 * the recovery codes and nobody else can reset it from the panel.
 *
 *   pnpm --filter @taktic/api staff-authenticator:reset -- inspect --email EMAIL
 *   clear --email EMAIL --confirm-email EMAIL [--apply]
 *   setup-code --email EMAIL
 *
 * The password still stands: the next sign-in asks for it and then sets up a
 * new authenticator. Every session of the account ends, and its code lock is
 * lifted. Dry run unless --apply is given.
 *
 * `setup-code` prints the code the account's newest waiting sign-in was mailed,
 * for the day e-mail does not arrive. It changes nothing.
 */
export async function resetStaffAuthenticatorOnHost(
  prisma: PrismaClient,
  email: string,
  apply: boolean,
): Promise<'not-staff' | 'none' | 'would-reset' | 'reset'> {
  const user = await prisma.user.findFirst({
    where: { email, role: { in: [...STAFF_ROLES] } },
    select: { id: true, staffAuthenticator: { select: { userId: true } } },
  });
  if (!user) return 'not-staff';
  if (apply) {
    await prisma.authAttemptCounter.deleteMany({
      where: { scope: 'STAFF_MFA', keyHash: attemptKeyHash('STAFF_MFA', user.id) },
    });
  }
  if (!user.staffAuthenticator) return 'none';
  if (!apply) return 'would-reset';
  await prisma.$transaction((tx) => removeStaffAuthenticator(tx, user.id, 'RESET_ON_HOST', null, new Date()));
  return 'reset';
}

const ANSWERS = {
  'not-staff': 'no staff account has this e-mail; nothing changed',
  none: 'no authenticator is set up; the next sign-in will ask for one',
  'would-reset': 'an authenticator is set up; clear --apply would remove it and end every session',
  reset: 'authenticator removed and sessions ended; the next sign-in sets up a new one',
} as const;

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2).filter((arg) => arg !== '--');
  const showCode = command === 'setup-code';
  const cli = parseArgs(showCode ? ['inspect', ...rest] : [command ?? '', ...rest]);
  const prisma = new PrismaClient();
  try {
    if (showCode) {
      const code = await pendingSetupCode(prisma, cli.email, new Date());
      console.log(code ? `staff-authenticator: set-up code ${code}` : 'staff-authenticator: no sign-in is waiting for a set-up code; sign in with the password first');
      return;
    }
    console.log(`staff-authenticator: ${ANSWERS[await resetStaffAuthenticatorOnHost(prisma, cli.email, cli.command === 'clear' && cli.apply)]}`);
  } finally {
    await prisma.$disconnect();
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(__filename);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
