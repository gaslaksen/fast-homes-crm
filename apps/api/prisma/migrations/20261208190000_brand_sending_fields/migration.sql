-- Branding from settings (Road to January 3.1). Each company's email sending
-- setup, credibility links and AI persona move onto its brands row. All
-- nullable: a null falls back to the Railway variable or constant used
-- before, so production sends exactly what it sent the day before.
ALTER TABLE "brands" ADD COLUMN "emailDomain" TEXT;
ALTER TABLE "brands" ADD COLUMN "emailFromAddress" TEXT;
ALTER TABLE "brands" ADD COLUMN "emailFromName" TEXT;
ALTER TABLE "brands" ADD COLUMN "filingUrl" TEXT;
ALTER TABLE "brands" ADD COLUMN "onePagerUrl" TEXT;
ALTER TABLE "brands" ADD COLUMN "aiPersonaName" TEXT;
