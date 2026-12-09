-- What VSS last told us about each dashcam's connection.
--
-- Additive: a new table nothing else reads yet. No existing table, index or
-- row is touched, so this is safe to apply while the server is running and
-- safe to leave in place if the feature is reverted.
--
-- Keyed by VSS's device number rather than by vehicle: the camera-to-unit
-- match is by plate and is imperfect, and what VSS said should stay true
-- even when that match changes.
CREATE TABLE IF NOT EXISTS "vss_device_status" (
  "device_id"       TEXT         NOT NULL,
  "access_mode"     INTEGER      NOT NULL,
  "last_online_at"  TIMESTAMP(3),
  "last_offline_at" TIMESTAMP(3),
  "plate"           TEXT,
  "name"            TEXT,
  "checked_at"      TIMESTAMP(3) NOT NULL,

  CONSTRAINT "vss_device_status_pkey" PRIMARY KEY ("device_id")
);

-- The report orders by how fresh the sweep is, and the job needs the oldest first.
CREATE INDEX IF NOT EXISTS "vss_device_status_checked_at_idx" ON "vss_device_status" ("checked_at");
