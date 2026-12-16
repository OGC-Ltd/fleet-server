-- The people who may be named under "Feedback provided by" on a driver conduct
-- case, per organisation. Until now the name was free text: 23 people had been
-- typed 101 different ways, so nothing could count who had given feedback.
--
-- A new table only. No existing table is read, written or locked by this
-- migration, and nothing reads conduct_supervisors except the new list
-- endpoint, so applying it changes no behaviour on its own. Re-runnable.
CREATE TABLE IF NOT EXISTS "conduct_supervisors" (
  "id"              TEXT NOT NULL,
  "organisation_id" TEXT NOT NULL,
  "name"            TEXT NOT NULL,
  "title"           TEXT NOT NULL DEFAULT '',
  "active"          BOOLEAN NOT NULL DEFAULT true,
  "created_by"      TEXT NOT NULL DEFAULT '',
  "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"      TIMESTAMP(3) NOT NULL,
  CONSTRAINT "conduct_supervisors_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "conduct_supervisors_organisation_id_name_key"
  ON "conduct_supervisors" ("organisation_id", "name");

CREATE INDEX IF NOT EXISTS "conduct_supervisors_organisation_id_active_idx"
  ON "conduct_supervisors" ("organisation_id", "active");

DO $$ BEGIN
  ALTER TABLE "conduct_supervisors"
    ADD CONSTRAINT "conduct_supervisors_organisation_id_fkey"
    FOREIGN KEY ("organisation_id") REFERENCES "organisations" ("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
