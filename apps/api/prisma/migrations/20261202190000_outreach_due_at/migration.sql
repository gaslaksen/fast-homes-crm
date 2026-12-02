-- The first text to a new lead that arrived outside 9 AM to 8 PM in their
-- own time, held for their morning and sent by a cron.
ALTER TABLE "leads" ADD COLUMN "outreachDueAt" TIMESTAMP(3);
CREATE INDEX "leads_outreachDueAt_idx" ON "leads"("outreachDueAt");
