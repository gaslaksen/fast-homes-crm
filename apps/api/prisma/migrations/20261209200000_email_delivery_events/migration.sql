-- Drip stats (Road to January 4A): what Mailgun's event webhook says
-- happened to each email. All nullable; nothing is backfilled.
ALTER TABLE "emails" ADD COLUMN "deliveredAt" TIMESTAMP(3);
ALTER TABLE "emails" ADD COLUMN "openedAt" TIMESTAMP(3);
ALTER TABLE "emails" ADD COLUMN "failedAt" TIMESTAMP(3);
ALTER TABLE "emails" ADD COLUMN "failReason" TEXT;
ALTER TABLE "emails" ADD COLUMN "complainedAt" TIMESTAMP(3);
