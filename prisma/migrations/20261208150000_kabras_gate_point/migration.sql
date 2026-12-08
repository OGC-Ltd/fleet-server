-- Kabras' gate at the point the operator gave (2026-12-08): latitude
-- 0.3767059, longitude 34.8347611, "1" of the pair whose road point "2" is
-- 0.3766020, 34.8345865 (lib/gate-side GATE_ROADS). 1 then 2 is a sign out,
-- 2 then 1 a sign in, 40 m round each. The 2026-12-07 migration only filled
-- an empty gate, and put it 10 m away.
UPDATE "organisations"
   SET "gate_lat"      = 0.3767059,
       "gate_lng"      = 34.8347611,
       "gate_radius_m" = 40
 WHERE "code" = 'KABRAS';
