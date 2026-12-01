SET lock_timeout = '5s';

-- `fuel_record:write`: file an organisation's own fuel records from a
-- reconciliation sheet (operator, 1 Dec 2026). NOT folded into
-- `fuel_filling:read`: an upload rewrites a figure the whole organisation
-- reads off the Analytics page, which is not a read. Granted here rather than
-- by seed:rbac for the reason 20260925090000_fuel_theft_followups gives.
INSERT INTO "permissions" ("id", "name", "slug", "resource", "action")
VALUES ('perm_' || replace(gen_random_uuid()::text, '-', ''),
        'File fuel records from a reconciliation sheet', 'fuel_record:write', 'fuel_record', 'write')
ON CONFLICT ("slug") DO NOTHING;

-- The roles that already hold `fuel_filling:create` — recording a refuel is
-- the same kind of act — plus the administrators.
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
  FROM "roles" r
  JOIN "permissions" p ON p."slug" = 'fuel_record:write'
 WHERE r."slug" IN ('director', 'admin', 'manager', 'fleet_manager', 'fleet_analyst', 'hos')
ON CONFLICT DO NOTHING;
