-- Additive and nullable: queued notifications without a name use a neutral greeting.
ALTER TABLE "BookingEmailNotification" ADD COLUMN "recipientName" TEXT;
