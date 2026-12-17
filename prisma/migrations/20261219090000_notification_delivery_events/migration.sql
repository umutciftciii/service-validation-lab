-- F4: what the e-mail provider reports after it accepted a message.
-- Additive: two nullable columns on "NotificationLog" and one new table.

-- CreateEnum
CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('DELAYED', 'DELIVERED', 'FAILED', 'SUPPRESSED', 'BOUNCED', 'COMPLAINED');

-- AlterTable
ALTER TABLE "NotificationLog" ADD COLUMN "deliveryStatus" "NotificationDeliveryStatus",
ADD COLUMN "deliveryStatusAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "NotificationDeliveryEvent" (
    "id" TEXT NOT NULL,
    "notificationLogId" TEXT NOT NULL,
    "status" "NotificationDeliveryStatus" NOT NULL,
    "bounceType" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationDeliveryEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NotificationDeliveryEvent_notificationLogId_occurredAt_idx" ON "NotificationDeliveryEvent"("notificationLogId", "occurredAt");

-- CreateIndex
CREATE INDEX "NotificationLog_providerMessageId_idx" ON "NotificationLog"("providerMessageId");

-- CreateIndex
CREATE INDEX "NotificationLog_deliveryStatus_createdAt_idx" ON "NotificationLog"("deliveryStatus", "createdAt");

-- AddForeignKey
ALTER TABLE "NotificationDeliveryEvent" ADD CONSTRAINT "NotificationDeliveryEvent_notificationLogId_fkey" FOREIGN KEY ("notificationLogId") REFERENCES "NotificationLog"("id") ON DELETE CASCADE ON UPDATE CASCADE;
