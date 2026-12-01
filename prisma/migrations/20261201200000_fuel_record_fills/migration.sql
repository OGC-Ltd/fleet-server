SET lock_timeout = '5s';

-- An organisation's OWN fuel records, as uploaded on a reconciliation sheet
-- (operator, 1 Dec 2026: Aquamist's sheet figures beside the probes on the
-- Analytics page). A claim, not a reading: kept apart from "fuel_fillings",
-- which is the probe ledger, so neither can be mistaken for the other.
-- Two new tables, nothing altered.

-- CreateTable
CREATE TABLE IF NOT EXISTS "fuel_record_uploads" (
    "id" TEXT NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_sha256" TEXT NOT NULL,
    "sheet_names" TEXT[],
    "row_count" INTEGER NOT NULL,
    "from_day" TEXT,
    "to_day" TEXT,
    "unmatched_count" INTEGER NOT NULL DEFAULT 0,
    "uploaded_by_id" TEXT,
    "uploaded_by" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMP(3),
    "removed_by_id" TEXT,

    CONSTRAINT "fuel_record_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "fuel_record_fills" (
    "id" TEXT NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "vehicle_id" TEXT,
    "plate" TEXT NOT NULL,
    "plate_key" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "litres" DECIMAL(10,2) NOT NULL,
    "sheet_name" TEXT NOT NULL,
    "sheet_row" INTEGER NOT NULL,
    "upload_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fuel_record_fills_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "fuel_record_uploads_organisation_id_created_at_idx" ON "fuel_record_uploads"("organisation_id", "created_at");

-- CreateIndex
-- The Analytics window reads a span of days for one organisation; the second
-- index serves the same read once a unit or category filter narrows it.
CREATE INDEX IF NOT EXISTS "fuel_record_fills_organisation_id_day_idx" ON "fuel_record_fills"("organisation_id", "day");
CREATE INDEX IF NOT EXISTS "fuel_record_fills_organisation_id_vehicle_id_day_idx" ON "fuel_record_fills"("organisation_id", "vehicle_id", "day");
CREATE INDEX IF NOT EXISTS "fuel_record_fills_upload_id_idx" ON "fuel_record_fills"("upload_id");

-- CreateIndex
-- One row of one sheet, once. Re-uploading the same workbook rewrites its own
-- rows rather than doubling the day's litres.
CREATE UNIQUE INDEX IF NOT EXISTS "fuel_record_fills_organisation_id_plate_key_day_sheet_name_row_key"
    ON "fuel_record_fills"("organisation_id", "plate_key", "day", "sheet_name", "sheet_row");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "fuel_record_uploads" ADD CONSTRAINT "fuel_record_uploads_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "fuel_record_fills" ADD CONSTRAINT "fuel_record_fills_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "fuel_record_fills" ADD CONSTRAINT "fuel_record_fills_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "fuel_record_uploads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
