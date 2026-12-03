-- The Letters view's "mailing address verified" tick, set by hand on the file.
ALTER TABLE "surplus_details" ADD COLUMN "mailingAddressVerifiedAt" TIMESTAMP(3);
ALTER TABLE "surplus_details" ADD COLUMN "mailingAddressVerifiedByUserId" TEXT;
