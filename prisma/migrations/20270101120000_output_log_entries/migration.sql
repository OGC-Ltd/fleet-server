SET lock_timeout = '5s';

-- The daily output log for the Operations performance report (user, 1 Jan 2027).
-- A new table; nothing existing is altered.

CREATE TABLE IF NOT EXISTS "output_log_entries" (
    "id" TEXT NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "machine" TEXT NOT NULL,
    "department" TEXT,
    "planned" DOUBLE PRECISION,
    "actual" DOUBLE PRECISION NOT NULL,
    "unit" TEXT,
    "file_name" TEXT,
    "sheet" TEXT,
    "row_number" INTEGER,
    "saved_by_id" TEXT,
    "saved_by_name" TEXT,
    "saved_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "output_log_entries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "output_log_entries_organisation_id_day_idx"
    ON "output_log_entries"("organisation_id", "day");
