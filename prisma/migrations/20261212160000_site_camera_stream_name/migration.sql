-- A site camera can carry the relay's name for its stream, and may have no
-- Protect camera id at all.
--
-- Additive: one new column with a default and one existing column gaining a
-- default. No row is rewritten (both are metadata-only in Postgres 11+), no
-- index changes, safe while the server is running.
--
-- Why: Protect's per-camera RTSP(S) path is a STATIC token, so a relay can
-- carry the picture with the token and the camera credentials alone -- no
-- Integration API key. A pairing made that way has a stream but no register
-- entry, so `camera_id` must be allowed to be empty.
ALTER TABLE "site_cameras"
  ADD COLUMN IF NOT EXISTS "stream_name" TEXT NOT NULL DEFAULT '';

ALTER TABLE "site_cameras"
  ALTER COLUMN "camera_id" SET DEFAULT '';
