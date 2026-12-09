-- Set the Nzoia gate from the existing "Nzoia Main Gate" Wialon geofence,
-- so the gate log uses the same point already shown on the map.
-- Only runs when gate_lat is currently NULL (safe to replay).
UPDATE "organisations" o
   SET "gate_lat"      = g."center_lat",
       "gate_lng"      = g."center_lng",
       "gate_radius_m" = 40
  FROM "geofences" g
 WHERE o."name" ILIKE '%nzoia%'
   AND o."gate_lat" IS NULL
   AND g."organisation_id" = o."id"
   AND g."name" ILIKE '%nzoia%gate%'
   AND g."center_lat" IS NOT NULL;
