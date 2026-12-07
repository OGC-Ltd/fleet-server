UPDATE "organisations"
   SET "gate_lat"      = 0.566558,
       "gate_lng"      = 34.652931,
       "gate_radius_m" = 40
 WHERE "name" ILIKE '%nzoia%'
   AND "gate_lat" IS NULL;
