-- DropIndex
DROP INDEX "invoices_tenant_id_external_id_idx";

-- CreateIndex
CREATE UNIQUE INDEX "invoices_tenant_id_external_id_key" ON "invoices"("tenant_id", "external_id");

