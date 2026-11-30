SET lock_timeout = '5s';

-- Filed reports (operator, 1 Dec 2026: the Monthly report saved to
-- s3://…/ndoo/reports/). The PDF is in S3; this row says where, whose and
-- which month. One new table, nothing altered.

-- CreateTable
CREATE TABLE IF NOT EXISTS "report_files" (
    "id" TEXT NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "file_name" TEXT NOT NULL,
    "file_key" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "file_sha256" TEXT NOT NULL,
    "draft_id" TEXT,
    "saved_by_id" TEXT,
    "saved_by" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "report_files_organisation_id_kind_period_idx" ON "report_files"("organisation_id", "kind", "period");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "report_files" ADD CONSTRAINT "report_files_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
