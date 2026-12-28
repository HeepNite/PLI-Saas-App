-- Additive notification outbox; no changes to existing bookings or users.
CREATE TABLE "BookingEmailNotification" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "courseTitle" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "durationMinutes" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BookingEmailNotification_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BookingEmailNotification_dedupeKey_key" ON "BookingEmailNotification"("dedupeKey");
CREATE INDEX "BookingEmailNotification_status_nextAttemptAt_idx" ON "BookingEmailNotification"("status", "nextAttemptAt");
CREATE INDEX "BookingEmailNotification_status_leaseUntil_idx" ON "BookingEmailNotification"("status", "leaseUntil");
