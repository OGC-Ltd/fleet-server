SET lock_timeout = '5s';

-- The Daily Output page (user, 1 Jan 2027): the output log's figures typed
-- against a plan line, and the working time where staff changed it. Uploaded
-- rows keep line_id null and are not touched.

ALTER TABLE "output_log_entries"
    ALTER COLUMN "actual" DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS "line_id" TEXT,
    ADD COLUMN IF NOT EXISTS "output_typed" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "start_time" TEXT,
    ADD COLUMN IF NOT EXISTS "end_time" TEXT,
    ADD COLUMN IF NOT EXISTS "figures" JSONB,
    ADD COLUMN IF NOT EXISTS "measured_at" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "output_log_entries_organisation_id_line_id_key"
    ON "output_log_entries"("organisation_id", "line_id");
