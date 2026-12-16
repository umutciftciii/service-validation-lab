-- ADMIN-MFA-001: a second factor for every staff sign-in.
--
-- Additive. Existing staff sessions have no "mfaVerifiedAt", so staff sign in
-- again and set up an authenticator; customer and provider sessions are not
-- affected. An older API ignores the new columns and tables.

-- CreateEnum
CREATE TYPE "StaffAuthenticatorAction" AS ENUM ('ENROLLED', 'RECOVERY_CODE_USED', 'RESET_BY_OWNER', 'RESET_BY_SUPER_ADMIN', 'RESET_ON_HOST');

-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "mfaEnrolment" TEXT,
ADD COLUMN     "mfaVerifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "StaffAuthenticator" (
    "userId" TEXT NOT NULL,
    "secretSealed" TEXT NOT NULL,
    "lastUsedStep" INTEGER NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StaffAuthenticator_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "StaffRecoveryCode" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),

    CONSTRAINT "StaffRecoveryCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffAuthenticatorEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "action" "StaffAuthenticatorAction" NOT NULL,
    "actorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StaffAuthenticatorEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StaffRecoveryCode_codeHash_key" ON "StaffRecoveryCode"("codeHash");

-- CreateIndex
CREATE INDEX "StaffRecoveryCode_userId_idx" ON "StaffRecoveryCode"("userId");

-- CreateIndex
CREATE INDEX "StaffAuthenticatorEvent_userId_createdAt_idx" ON "StaffAuthenticatorEvent"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "StaffAuthenticatorEvent_actorId_idx" ON "StaffAuthenticatorEvent"("actorId");

-- AddForeignKey
ALTER TABLE "StaffAuthenticator" ADD CONSTRAINT "StaffAuthenticator_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffRecoveryCode" ADD CONSTRAINT "StaffRecoveryCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "StaffAuthenticator"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffAuthenticatorEvent" ADD CONSTRAINT "StaffAuthenticatorEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffAuthenticatorEvent" ADD CONSTRAINT "StaffAuthenticatorEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- The code step counts its wrong attempts in the sign-in counters' own scope.
ALTER TABLE "AuthAttemptCounter" DROP CONSTRAINT "AuthAttemptCounter_scope_check";
ALTER TABLE "AuthAttemptCounter" ADD CONSTRAINT "AuthAttemptCounter_scope_check"
  CHECK ("scope" IN ('ACCOUNT', 'IP', 'IP_ACCOUNT', 'STAFF_MFA'));
