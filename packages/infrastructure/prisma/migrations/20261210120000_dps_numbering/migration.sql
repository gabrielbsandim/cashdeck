-- AlterTable
ALTER TABLE "invoices" ADD COLUMN "dps_number" INTEGER,
ADD COLUMN "dps_series" TEXT;

-- CreateTable
CREATE TABLE "dps_sequences" (
    "tenant_id" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "series" TEXT NOT NULL,
    "next_number" INTEGER NOT NULL,

    CONSTRAINT "dps_sequences_pkey" PRIMARY KEY ("tenant_id","entity_id","series")
);

-- CreateIndex
CREATE UNIQUE INDEX "invoices_tenant_id_entity_id_dps_series_dps_number_key" ON "invoices"("tenant_id", "entity_id", "dps_series", "dps_number");
