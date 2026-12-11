-- Did this session come from a sign-in that asked to be remembered?
--
-- Additive, with a default, so it is safe to apply while the server is
-- running: no row is rewritten by hand and no existing query names the
-- column.
--
-- DEFAULT TRUE, deliberately. Before the choice existed every session lasted
-- thirty days, so every row already in this table was, in effect, remembered.
-- Backfilling FALSE would sign out everyone who is signed in right now, which
-- is a change nobody asked for dressed up as a migration.
ALTER TABLE "auth_sessions"
  ADD COLUMN IF NOT EXISTS "remember" BOOLEAN NOT NULL DEFAULT true;
