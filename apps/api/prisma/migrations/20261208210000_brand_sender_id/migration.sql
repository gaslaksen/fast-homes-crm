-- The compliance footer's sender name moves onto each company (Road to
-- January 3.1, part B), copied from the two fixed settings it replaces so
-- the first text to a lead says exactly what it said before.
ALTER TABLE "brands" ADD COLUMN "senderIdText" TEXT;

UPDATE "brands" b
SET "senderIdText" = NULLIF(TRIM(m."senderIdText"), '')
FROM "messaging_compliance" m
WHERE m."id" = 'default' AND b."key" = 'qchb';

UPDATE "brands" b
SET "senderIdText" = NULLIF(TRIM(m."senderIdTextDigDeeper"), '')
FROM "messaging_compliance" m
WHERE m."id" = 'default' AND b."key" = 'digdeeper';
