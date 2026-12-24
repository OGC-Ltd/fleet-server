SET lock_timeout = '5s';

-- Auto Workshop own cards (operator, 2026-12-24): a restriction on no role.
-- Whoever holds it sees on Auto Workshop only the cards of their own and
-- ControlTech jobs. One row, nothing altered.

INSERT INTO "permissions" ("id", "name", "slug", "resource", "action")
VALUES ('perm_' || replace(gen_random_uuid()::text, '-', ''), 'Auto Workshop: see only the cards of your own jobs', 'repair:workshop_own_cards', 'repair', 'workshop_own_cards')
ON CONFLICT ("slug") DO NOTHING;
