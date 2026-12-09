-- Set gate coordinates for Nzoia Sugar and Kabras Sugar from their site plan main gates.
-- Only runs when gate_lat is currently NULL (safe to replay).

UPDATE "organisations"
   SET "gate_lat"      = 0.566558,
       "gate_lng"      = 34.652931,
       "gate_radius_m" = 40
 WHERE "name" ILIKE '%nzoia%'
   AND "gate_lat" IS NULL;

UPDATE "organisations"
   SET "gate_lat"      = 0.376764,
       "gate_lng"      = 34.834689,
       "gate_radius_m" = 40
 WHERE "name" ILIKE '%kabras%'
   AND "gate_lat" IS NULL;
