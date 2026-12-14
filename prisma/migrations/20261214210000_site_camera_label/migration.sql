-- A site-plan feature can have several cameras: the Sukari main gate has four
-- (the gate itself, its left and right sides, and the road heading to it).
--
-- Each row gains a label (which camera, in the operator's words) and a
-- position (tile order). The unique key widens from (org, site, feature) to
-- (org, site, feature, label). Existing rows keep label '' and position 0, so
-- every pairing made so far stays its feature's first and only camera.
--
-- The new columns have constant defaults (metadata-only in Postgres 11+). The
-- index swap rebuilds a unique index on a table of a handful of rows. Re-runnable.
ALTER TABLE "site_cameras"
  ADD COLUMN IF NOT EXISTS "label" TEXT NOT NULL DEFAULT '';

ALTER TABLE "site_cameras"
  ADD COLUMN IF NOT EXISTS "position" INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS "site_cameras_organisation_id_site_feature_name_label_key"
  ON "site_cameras" ("organisation_id", "site", "feature_name", "label");

DROP INDEX IF EXISTS "site_cameras_organisation_id_site_feature_name_key";
