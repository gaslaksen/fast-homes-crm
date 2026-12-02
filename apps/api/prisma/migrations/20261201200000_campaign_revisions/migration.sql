-- Each campaign edit that changes a step first saves the steps as they were,
-- so the edit can be undone from the campaign's version history.
CREATE TABLE "campaign_revisions" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "steps" JSONB NOT NULL,
    "createdById" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_revisions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "campaign_revisions_campaignId_createdAt_idx" ON "campaign_revisions"("campaignId", "createdAt");

ALTER TABLE "campaign_revisions" ADD CONSTRAINT "campaign_revisions_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
