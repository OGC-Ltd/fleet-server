-- FactorySuite's "Other Weighment" tickets: anything weighed that is not cane
-- (sugar, molasses, filter mud, diesel …), from GET /weighment/other.
-- One new enum value only; no table, column or existing row changes. The
-- product already has columns (product_code, product_name).
-- IF NOT EXISTS so it can be applied on the box before the code is deployed.
-- Undo: an enum value cannot be dropped in place. Delete the rows first
-- (DELETE FROM "weighments" WHERE "category" = 'OTHER_WEIGHMENT'); the unused
-- value can then stay, harmlessly.
ALTER TYPE "WeighmentCategory" ADD VALUE IF NOT EXISTS 'OTHER_WEIGHMENT';
