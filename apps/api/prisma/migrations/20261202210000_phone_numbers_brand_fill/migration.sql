-- Sending now goes by the company a number is assigned to. Nothing ever set
-- it, so assign each company's own published number to that company. Any
-- other number stays unassigned (today's rule applies to it) until a person
-- picks its company in Settings > Phone Numbers.
UPDATE "phone_numbers" p
SET "brandId" = b."id"
FROM "brands" b
WHERE p."brandId" IS NULL
  AND b."phoneE164" IS NOT NULL
  AND RIGHT(REGEXP_REPLACE(p."number", '\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(b."phoneE164", '\D', '', 'g'), 10);
