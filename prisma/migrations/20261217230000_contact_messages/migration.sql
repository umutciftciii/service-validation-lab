-- U-09: messages from the public contact page, kept apart from support tickets
-- because the sender has no account (or cannot sign in to it).
-- CreateEnum
CREATE TYPE "ContactMessageTopic" AS ENUM ('ACCOUNT_ACCESS', 'REQUEST', 'PROVIDER_APPLICATION', 'OTHER');

-- CreateEnum
CREATE TYPE "ContactMessageStatus" AS ENUM ('NEW', 'HANDLED');

-- CreateTable
CREATE TABLE "ContactMessage" (
    "id" TEXT NOT NULL,
    "topic" "ContactMessageTopic" NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "ContactMessageStatus" NOT NULL DEFAULT 'NEW',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "handledAt" TIMESTAMP(3),
    "handledById" TEXT,

    CONSTRAINT "ContactMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContactMessageStatusChange" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "fromStatus" "ContactMessageStatus" NOT NULL,
    "toStatus" "ContactMessageStatus" NOT NULL,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContactMessageStatusChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContactMessage_status_createdAt_idx" ON "ContactMessage"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ContactMessage_createdAt_idx" ON "ContactMessage"("createdAt");

-- CreateIndex
CREATE INDEX "ContactMessage_handledById_idx" ON "ContactMessage"("handledById");

-- CreateIndex
CREATE INDEX "ContactMessageStatusChange_messageId_createdAt_idx" ON "ContactMessageStatusChange"("messageId", "createdAt");

-- CreateIndex
CREATE INDEX "ContactMessageStatusChange_actorId_idx" ON "ContactMessageStatusChange"("actorId");

-- AddForeignKey
ALTER TABLE "ContactMessage" ADD CONSTRAINT "ContactMessage_handledById_fkey" FOREIGN KEY ("handledById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactMessageStatusChange" ADD CONSTRAINT "ContactMessageStatusChange_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "ContactMessage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactMessageStatusChange" ADD CONSTRAINT "ContactMessageStatusChange_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Closed exactly when it says who closed it and when.
ALTER TABLE "ContactMessage" ADD CONSTRAINT "ContactMessage_handled_shape_check" CHECK (
  ("status" = 'HANDLED') = ("handledAt" IS NOT NULL)
  AND ("handledAt" IS NULL) = ("handledById" IS NULL)
);

ALTER TABLE "ContactMessageStatusChange" ADD CONSTRAINT "ContactMessageStatusChange_changed_check" CHECK (
  "fromStatus" <> "toStatus"
);
