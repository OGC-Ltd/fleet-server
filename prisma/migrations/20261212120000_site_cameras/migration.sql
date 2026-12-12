-- Which UniFi Protect camera watches one named feature of a site plan.
--
-- Additive: a new table nothing else reads yet. No existing table, index or
-- row is touched, so this is safe to apply while the server is running and
-- safe to leave in place if the feature is reverted.
--
-- Keyed by (organisation, site plan, feature name) rather than by a geofence
-- id, because the gates and weighbridges this pairs to are named POINTs in a
-- static survey asset and deliberately not fence rows -- see the schema's
-- comment on SiteCamera for why that distinction is load-bearing.
CREATE TABLE IF NOT EXISTS "site_cameras" (
  "id"              TEXT         NOT NULL,
  "organisation_id" TEXT         NOT NULL,
  "site"            TEXT         NOT NULL,
  "feature_name"    TEXT         NOT NULL,
  "camera_id"       TEXT         NOT NULL,
  "camera_name"     TEXT         NOT NULL DEFAULT '',
  "disabled_at"     TIMESTAMP(3),
  "created_by_id"   TEXT,
  "created_by"      TEXT         NOT NULL DEFAULT '',
  "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "site_cameras_pkey" PRIMARY KEY ("id")
);

-- One camera per named feature, per organisation.
CREATE UNIQUE INDEX IF NOT EXISTS "site_cameras_organisation_id_site_feature_name_key"
  ON "site_cameras" ("organisation_id", "site", "feature_name");

-- The card asks for a whole plan's pairings in one read when it opens.
CREATE INDEX IF NOT EXISTS "site_cameras_organisation_id_site_idx"
  ON "site_cameras" ("organisation_id", "site");

-- Named to match the convention Prisma generates, so a later `migrate diff`
-- does not read this constraint as missing and try to add it again. Wrapped
-- because every other statement here is idempotent and a half-applied
-- migration should be re-runnable; plain ADD CONSTRAINT is not.
DO $$
BEGIN
  ALTER TABLE "site_cameras"
    ADD CONSTRAINT "site_cameras_organisation_id_fkey"
    FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
