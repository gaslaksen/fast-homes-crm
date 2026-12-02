-- Why a drip row is waiting or paused, shown on the row.
ALTER TABLE "campaign_enrollments" ADD COLUMN "waitReason" TEXT;

-- Failed tries before this time do not count toward the five that pause a
-- row, so Send now, Retry and Resume give it a fresh set.
ALTER TABLE "campaign_enrollments" ADD COLUMN "attemptsFrom" TIMESTAMP(3);
