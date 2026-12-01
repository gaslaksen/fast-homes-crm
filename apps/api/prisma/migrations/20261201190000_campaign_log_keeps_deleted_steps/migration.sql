-- Deleting a campaign step used to delete every message log it had written,
-- so the history of what a lead was sent disappeared with an edit. The log
-- now keeps the row and drops the link.
ALTER TABLE "campaign_message_logs" ALTER COLUMN "stepId" DROP NOT NULL;

ALTER TABLE "campaign_message_logs" DROP CONSTRAINT "campaign_message_logs_stepId_fkey";
ALTER TABLE "campaign_message_logs" ADD CONSTRAINT "campaign_message_logs_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "campaign_steps"("id") ON DELETE SET NULL ON UPDATE CASCADE;
