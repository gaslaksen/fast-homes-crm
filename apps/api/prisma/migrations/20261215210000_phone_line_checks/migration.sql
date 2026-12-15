-- Text reach: Twilio Lookup line types and delivery failures per number, so
-- automated texts stop going to landlines and numbers that never deliver.
ALTER TABLE "messages" ADD COLUMN "errorCode" INTEGER;

CREATE TABLE "phone_line_checks" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "lineType" TEXT,
    "carrierName" TEXT,
    "lookedUpAt" TIMESTAMP(3),
    "textBlockedCode" INTEGER,
    "textBlockedAt" TIMESTAMP(3),
    "softFailures" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "phone_line_checks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "phone_line_checks_number_key" ON "phone_line_checks"("number");
