-- Nzoia's main gate at the point the operator gave (2026-12-08): latitude
-- 0.5666110, longitude 34.6529440, the "Nzoia Main Gate" pin of the site
-- survey. The two 2026-12-07 migrations only filled an empty gate, so this one
-- sets it outright. 40 m is the barrier itself; lib/gate-side reads IN and OUT
-- off which side of the surveyed fence the unit is on either side of it.
UPDATE "organisations"
   SET "gate_lat"      = 0.566611,
       "gate_lng"      = 34.652944,
       "gate_radius_m" = 40
 WHERE "code" = 'NZOIA';
