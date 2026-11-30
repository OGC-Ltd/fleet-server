SET lock_timeout = '5s';

-- Saved report drafts (operator, 30 Nov 2026: Monthly report 2 opened again
-- without reading the month again, by anyone in the organisation). One new
-- table, nothing altered.

-- CreateTable
CREATE TABLE IF NOT EXISTS "report_drafts" (
    "id" TEXT NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "data" JSONB NOT NULL,
    "saved_by_id" TEXT,
    "saved_by" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "report_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "report_drafts_organisation_id_kind_period_idx" ON "report_drafts"("organisation_id", "kind", "period");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "report_drafts" ADD CONSTRAINT "report_drafts_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
