SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "fuel_log_versions" (
    "id" TEXT NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "rows" JSONB NOT NULL,
    "read_count" INTEGER NOT NULL,
    "skipped" JSONB NOT NULL,
    "sheets" JSONB NOT NULL,
    "unmatched_plate_count" INTEGER NOT NULL DEFAULT 0,
    "uploaded_by_id" TEXT,
    "uploaded_by_name" TEXT,
    "file_key" TEXT,
    "file_size" INTEGER,
    "file_type" TEXT,
    "file_sha256" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "fuel_log_versions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "fuel_log_versions_organisation_id_created_at_idx"
    ON "fuel_log_versions"("organisation_id", "created_at");
