SET lock_timeout = '5s';

-- A technician can pick the technician at the assessment step (2026-12-21).
--
-- 1. Who works the job can be a sensor technician off FactorySuite's register
--    (/sensor-technicians). Their email travels as technician.email in the
--    ticket events, so FactorySuite's job card reaches that person, and their
--    FactorySuite id is kept beside it. Both are nullable: an account holder
--    or a typed name, as before, leaves them empty.
-- 2. The technician role records the assessment (repair:assess). Roles are
--    edited as data, so the live rows are granted here; ROLE_DEFINITIONS
--    carries the same grant for organisations created later.

ALTER TABLE "repair_report_items"
    ADD COLUMN "workshop_technician_email" TEXT,
    ADD COLUMN "workshop_technician_fs_id" TEXT;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
  FROM "roles" r
  JOIN "permissions" p ON p."slug" = 'repair:assess'
 WHERE r."slug" = 'technician'
ON CONFLICT DO NOTHING;
