-- Stop all automated sends on a lead, and who switched it on.
ALTER TABLE "leads" ADD COLUMN "sendsHeldAt" TIMESTAMP(3);
ALTER TABLE "leads" ADD COLUMN "sendsHeldById" TEXT;

-- What sent an outbound text nobody typed ('drip' or 'ai'), so the thread
-- stops calling every drip text the AI agent.
ALTER TABLE "messages" ADD COLUMN "source" TEXT;

-- The duplicate guard looks up recent texts to one number on every
-- automated send.
CREATE INDEX "messages_to_createdAt_idx" ON "messages"("to", "createdAt");
