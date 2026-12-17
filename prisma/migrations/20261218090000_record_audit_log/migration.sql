-- A-02 / A-07 — who moved a request, closed a purchase, changed a provider's
-- details or its services, and which question a catalogue change was about.
--
-- Additive only: two enums, one append-only table, two nullable columns. No
-- existing row is touched and nothing is backfilled: what was not recorded at
-- the time reads as not recorded, never as a guessed actor.

-- CreateEnum
CREATE TYPE "RecordAuditEntity" AS ENUM ('SERVICE_REQUEST', 'PACKAGE_PURCHASE', 'PROVIDER');

-- CreateEnum
CREATE TYPE "RecordAuditAction" AS ENUM ('STATUS_CHANGED', 'DETAILS_UPDATED', 'CATEGORY_ADDED', 'CATEGORY_REMOVED');

-- AlterTable
ALTER TABLE "CatalogAuditLog" ADD COLUMN     "questionId" TEXT,
ADD COLUMN     "questionLabel" TEXT;

-- CreateTable
CREATE TABLE "RecordAuditLog" (
    "id" TEXT NOT NULL,
    "entityType" "RecordAuditEntity" NOT NULL,
    "entityId" TEXT NOT NULL,
    "action" "RecordAuditAction" NOT NULL,
    "changes" JSONB NOT NULL,
    "reason" TEXT,
    "note" TEXT,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecordAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RecordAuditLog_entityType_entityId_createdAt_id_idx" ON "RecordAuditLog"("entityType", "entityId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "RecordAuditLog_actorId_idx" ON "RecordAuditLog"("actorId");

-- AddForeignKey
ALTER TABLE "RecordAuditLog" ADD CONSTRAINT "RecordAuditLog_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Trigger: append-only, with the function CMP-006 PR-C created.
CREATE TRIGGER "RecordAuditLog_append_only"
  BEFORE UPDATE OR DELETE ON "RecordAuditLog"
  FOR EACH ROW EXECUTE FUNCTION "cmp006_append_only_fn"();
