-- Removing a team member deactivates them (Road to January 3.2): they keep
-- their history, lose access. Null for everyone today.
ALTER TABLE "users" ADD COLUMN "deactivatedAt" TIMESTAMP(3);
