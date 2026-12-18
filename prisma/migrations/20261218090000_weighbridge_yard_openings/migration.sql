-- A centre's cane yard at 00:00 on a fleet day (weighment.yard). Only counted
-- openings are stored; every other midnight rolls forward from the latest one.
-- CreateTable
CREATE TABLE "weighbridge_yard_openings" (
    "id" TEXT NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "center_code" INTEGER NOT NULL,
    "day" DATE NOT NULL,
    "net_kg" DOUBLE PRECISION NOT NULL,
    "note" TEXT,
    "set_by_id" TEXT,
    "set_by_name" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "weighbridge_yard_openings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "weighbridge_yard_openings_organisation_id_center_code_day_key" ON "weighbridge_yard_openings"("organisation_id", "center_code", "day");

-- AddForeignKey
ALTER TABLE "weighbridge_yard_openings" ADD CONSTRAINT "weighbridge_yard_openings_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- The openings the operator gave on 18 Dec 2026 for Sukari (Ndhiwa) at
-- 17 Dec 00:00: OPAPO (102) 25 t, OYANI (103) 19 t, NYAONDO (104) 10 t. Skipped where the
-- organisation does not exist (any database but production's).
INSERT INTO "weighbridge_yard_openings" ("id", "organisation_id", "center_code", "day", "net_kg", "note", "set_by_name", "updated_at")
SELECT gen_random_uuid()::text, o."id", v.code, DATE '2026-12-17', v.kg, 'Opening given by the operator, 18 Dec 2026', 'Operator', CURRENT_TIMESTAMP
FROM "organisations" o
CROSS JOIN (VALUES (102, 25000::double precision), (103, 19000::double precision), (104, 10000::double precision)) AS v(code, kg)
WHERE o."id" = 'cmr6da1bp0000vzizby6z0dzw'
ON CONFLICT ("organisation_id", "center_code", "day") DO NOTHING;
