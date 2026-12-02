-- How a person opted out, so a START text undoes only an opt-out that came
-- from their own STOP and never one a person or an email link set.
ALTER TABLE "leads" ADD COLUMN "optOutSource" TEXT;
ALTER TABLE "surplus_heirs" ADD COLUMN "optedOutAt" TIMESTAMP(3);
ALTER TABLE "surplus_heirs" ADD COLUMN "optOutSource" TEXT;

-- One opt-out: the lead's Do Not Contact and its file's do not call now
-- always agree. Until now a STOP text or an email unsubscribe set only the
-- lead, so letters and call queues (which read the file) kept going, and the
-- probate box set only the file, so drips kept going.

-- A file marked do not call opts its lead out.
UPDATE "leads" l SET "doNotContact" = true
WHERE l."doNotContact" = false AND (
     EXISTS (SELECT 1 FROM "surplus_details" d WHERE d."leadId" = l."id" AND d."doNotCall")
  OR EXISTS (SELECT 1 FROM "probate_details" d WHERE d."leadId" = l."id" AND d."doNotCall")
  OR EXISTS (SELECT 1 FROM "tax_sale_details" d WHERE d."leadId" = l."id" AND d."doNotCall")
  OR EXISTS (SELECT 1 FROM "foreclosure_details" d WHERE d."leadId" = l."id" AND d."doNotCall")
);

-- A lead marked Do Not Contact marks its file.
UPDATE "surplus_details" d SET "doNotCall" = true FROM "leads" l
WHERE l."id" = d."leadId" AND l."doNotContact" AND NOT d."doNotCall";
UPDATE "probate_details" d SET "doNotCall" = true FROM "leads" l
WHERE l."id" = d."leadId" AND l."doNotContact" AND NOT d."doNotCall";
UPDATE "tax_sale_details" d SET "doNotCall" = true FROM "leads" l
WHERE l."id" = d."leadId" AND l."doNotContact" AND NOT d."doNotCall";
UPDATE "foreclosure_details" d SET "doNotCall" = true FROM "leads" l
WHERE l."id" = d."leadId" AND l."doNotContact" AND NOT d."doNotCall";

-- Where the old opt-outs came from. Only a STOP text ever stamped
-- unsubscribedAt; anything else is treated as set by a person, so a START
-- text cannot undo it.
UPDATE "leads" SET "optOutSource" = CASE WHEN "unsubscribedAt" IS NOT NULL THEN 'text' ELSE 'team' END
WHERE "doNotContact" AND "optOutSource" IS NULL;
UPDATE "surplus_heirs" SET "optOutSource" = 'team'
WHERE "doNotCall" AND "optOutSource" IS NULL;

-- Nobody who opted out stays on a drip. The claimant's opt-out ends only the
-- claimant's enrollments; a relative's ends only theirs.
UPDATE "campaign_enrollments" e SET "status" = 'OPTED_OUT', "nextSendAt" = NULL FROM "leads" l
WHERE e."leadId" = l."id" AND l."doNotContact" AND e."heirId" IS NULL
  AND e."status" IN ('ACTIVE', 'PAUSED', 'REPLIED');
UPDATE "campaign_enrollments" e SET "status" = 'OPTED_OUT', "nextSendAt" = NULL FROM "surplus_heirs" h
WHERE e."heirId" = h."id" AND h."doNotCall"
  AND e."status" IN ('ACTIVE', 'PAUSED', 'REPLIED');
