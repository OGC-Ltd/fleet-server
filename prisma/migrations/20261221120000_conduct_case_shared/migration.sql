-- A driver conduct case shared on WhatsApp: when, and by whom.
-- Two new columns only, both empty to start; nothing existing changes.
-- IF NOT EXISTS so the columns can be added on the box before the code that
-- reads them is deployed (the new Prisma client selects them on every read).
-- Undo: ALTER TABLE "driver_conduct_cases" DROP COLUMN "shared_at", DROP COLUMN "shared_by";
ALTER TABLE "driver_conduct_cases" ADD COLUMN IF NOT EXISTS "shared_at" TIMESTAMP(3);
ALTER TABLE "driver_conduct_cases" ADD COLUMN IF NOT EXISTS "shared_by" TEXT NOT NULL DEFAULT '';
