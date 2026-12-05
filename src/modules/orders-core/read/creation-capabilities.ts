import prisma from "../../../config/prismaClient";
import { hasCompanyScope, requireTenantBoundOrderCompanyAuthority } from "../domain/company-authority";
import { authorityError } from "../domain/creation-authority";
import type { OrderActor } from "../shared";
export async function readCreationCapabilities(actor: OrderActor) {
  const membership = await requireTenantBoundOrderCompanyAuthority(prisma, actor, "shipment.create");
  if (!hasCompanyScope(membership)) throw authorityError("Company creation scope required", 403);
  const rows = await prisma.$queryRaw<{ definition: string }[]>`SELECT pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname='public' AND t.relname='OrderCreationIntent' AND c.conname='OrderCreationIntent_shape_check' AND c.convalidated`;
  const v3 = rows.some(row => /"normalizationVersion"\s*=\s*ANY\s*\(ARRAY\[1,\s*2,\s*3\]\)/.test(row.definition));
  const installed = v3 || rows.some(row => /"normalizationVersion"\s*=\s*ANY\s*\(ARRAY\[1,\s*2\]\)/.test(row.definition));
  let coverageReady = false;
  if (v3) {
    const readiness = await prisma.$queryRaw<{ready:boolean}[]>`SELECT
      to_regclass('"DeliveryZoneRevision"') IS NOT NULL
      AND to_regclass('"OrderDeliveryCoverageDecision"') IS NOT NULL
      AND EXISTS(SELECT 1 FROM pg_extension WHERE extname='postgis')
      AND has_table_privilege(current_user,to_regclass('"OrderDeliveryCoverageDecision"'),'INSERT')
      AND has_table_privilege(current_user,to_regclass('"DeliveryZoneRevision"'),'SELECT')
      AND has_table_privilege(current_user,to_regclass('"DeliveryZone"'),'SELECT')
      AND has_table_privilege(current_user,to_regclass('"DeliveryCoverageCatalog"'),'SELECT') AS ready`;
    coverageReady=readiness[0]?.ready===true;
  }
  return { normalizationVersions: coverageReady ? [1,2,3] : installed ? [1, 2] : [1], locationPairs: true, maxParcels: 100, deliveryCoverage: coverageReady ? "at_creation_v1" : "unavailable" };
}
