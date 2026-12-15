-- G11-A: stuck PENDING recovery and delivery certainty.
--
-- 1. Three evidence columns on NotificationLog: when a request for the row
--    first left and the digest of the request that left (both written by the
--    dispatcher's pre-send gate), and since when the row has been uncertain —
--    sticky, so a later refusal cannot downgrade a possibly-delivered row. Both NULL-able; no index (the recovery and the
--    sweep read through the existing (status, createdAt) and
--    (template, status, lastAttemptAt) indexes).
-- 2. A one-off, conservative backfill: a PENDING row that had already been
--    attempted before this migration may have reached the provider, so it is
--    marked as submitted at its last claim. It carries no digest, which keeps
--    any repeat of it refused. No other row is touched.
-- 3. NotificationRetryAudit (K1): append-only record of who re-sent which
--    notification, why, and what came of it.

-- CreateEnum
CREATE TYPE "NotificationRetryAuditPhase" AS ENUM ('REQUESTED', 'COMPLETED');

-- AlterTable
ALTER TABLE "NotificationLog" ADD COLUMN     "firstSubmittedAt" TIMESTAMP(3),
ADD COLUMN     "payloadDigest" TEXT,
ADD COLUMN     "deliveryUncertainSince" TIMESTAMP(3);

-- Backfill (see 2.)
UPDATE "NotificationLog"
SET "firstSubmittedAt" = coalesce("lastAttemptAt", "createdAt"),
    "deliveryUncertainSince" = coalesce("lastAttemptAt", "createdAt")
WHERE "status" = 'PENDING' AND "attemptCount" >= 1;

-- Before this migration every attempt overwrote the error class, so a FAILED
-- row that was attempted more than once may hide an earlier timeout or 5xx
-- behind a later refusal. Its earlier attempts could have been accepted: it is
-- marked uncertain (and, carrying no digest, cannot be repeated).
UPDATE "NotificationLog"
SET "deliveryUncertainSince" = coalesce("failedAt", "lastAttemptAt", "createdAt")
WHERE "status" = 'FAILED' AND "attemptCount" > 1;

-- CreateTable
CREATE TABLE "NotificationRetryAudit" (
    "id" TEXT NOT NULL,
    "retryRunId" TEXT NOT NULL,
    "notificationLogId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "phase" "NotificationRetryAuditPhase" NOT NULL,
    "reason" TEXT,
    "priorErrorCode" TEXT,
    "attemptNumber" INTEGER,
    "outcomeStatus" "NotificationStatus",
    "outcomeErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationRetryAudit_pkey" PRIMARY KEY ("id")
);

-- A REQUESTED row carries the operator's reason and no outcome; a COMPLETED
-- row carries the outcome and no reason. One of each per retryRunId.
ALTER TABLE "NotificationRetryAudit" ADD CONSTRAINT "NotificationRetryAudit_phase_shape" CHECK (
  ("phase" = 'REQUESTED' AND "reason" IS NOT NULL AND char_length(btrim("reason")) BETWEEN 10 AND 500
     AND "outcomeStatus" IS NULL AND "outcomeErrorCode" IS NULL)
  OR
  ("phase" = 'COMPLETED' AND "reason" IS NULL AND "outcomeStatus" IS NOT NULL)
);

-- CreateIndex
CREATE UNIQUE INDEX "NotificationRetryAudit_retryRunId_phase_key" ON "NotificationRetryAudit"("retryRunId", "phase");

-- CreateIndex
CREATE INDEX "NotificationRetryAudit_notificationLogId_createdAt_id_idx" ON "NotificationRetryAudit"("notificationLogId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "NotificationRetryAudit_actorId_idx" ON "NotificationRetryAudit"("actorId");

-- AddForeignKey
ALTER TABLE "NotificationRetryAudit" ADD CONSTRAINT "NotificationRetryAudit_notificationLogId_fkey" FOREIGN KEY ("notificationLogId") REFERENCES "NotificationLog"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationRetryAudit" ADD CONSTRAINT "NotificationRetryAudit_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only, with the function every other audit table uses.
CREATE TRIGGER "NotificationRetryAudit_append_only"
  BEFORE UPDATE OR DELETE ON "NotificationRetryAudit"
  FOR EACH ROW EXECUTE FUNCTION "cmp006_append_only_fn"();
