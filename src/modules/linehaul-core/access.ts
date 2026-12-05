import type { Prisma } from "@prisma/client";
import { loadAccessSnapshot } from "../identity-access/access-control";
import { requireAcceptedDriver } from "../identity-access/application/driver-eligibility";
import { orderError, type OrderActor } from "../orders-core/shared";
export const LINEHAUL_PROFILES = Object.freeze({
  "linehaul-planner.v1": [
    "linehaul.trip.view",
    "linehaul.trip.plan",
    "linehaul.trip.publish",
  ],
  "linehaul-vehicle-curator.v1": ["linehaul.vehicle.manage"],
  "linehaul-driver.v1": [
    "linehaul.trip.view",
    "linehaul.trip.progress",
    "warehouse.incident.report",
  ],
  "linehaul-warehouse.v1": ["linehaul.trip.view"],
} as const);
export type LinehaulProfile = keyof typeof LINEHAUL_PROFILES;
export type TripActor = OrderActor & {
  grantId: string;
  profile: LinehaulProfile;
  warehouseIds: string[];
  authorityVersion: number;
};
export async function requireLinehaulInstalled(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<
    { ok: boolean }[]
  >`SELECT to_regclass('"LinehaulTrip"') IS NOT NULL AND to_regclass('"LinehaulAccessGrant"') IS NOT NULL AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='OrderLeg_internal_source' AND NOT tgisinternal) AS ok`;
  if (!rows[0]?.ok)
    throw orderError(
      "Linehaul setup is not installed; no work was changed",
      503,
    );
}
export async function linehaulIdentity(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
): Promise<OrderActor & { authorityVersion: number }> {
  if (
    !requested?.id ||
    !requested.tenantId ||
    !requested.companyId ||
    !requested.tenantMembershipId ||
    !requested.companyMembershipId ||
    requested.membershipId !== requested.companyMembershipId
  )
    throw orderError("Selected active membership required", 403);
  await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${requested.companyMembershipId}::uuid AND "tenantId"=${requested.tenantId}::uuid AND "companyId"=${requested.companyId}::uuid FOR SHARE`;
  const snapshot = await loadAccessSnapshot({
    userId: requested.id,
    membershipId: requested.companyMembershipId,
    companyMembershipId: requested.companyMembershipId,
    companyId: requested.companyId,
    tenantId: requested.tenantId,
    tenantMembershipId: requested.tenantMembershipId,
    requireFresh: true,
    explicitScopesOnly: true,
  }, tx);
  if (!snapshot || snapshot.userId !== requested.id)
    throw orderError("Current membership access unavailable", 403);
  const rows = await tx.$queryRaw<
    { authorizationVersion: number }[]
  >`SELECT "authorizationVersion" FROM "CompanyMembership" WHERE id=${requested.companyMembershipId}::uuid AND status='active'`;
  if (!rows.length) throw orderError("Current active membership required", 403);
  return {
    ...snapshot,
    id: snapshot.userId,
    authorityVersion: rows[0].authorizationVersion,
  };
}
export async function requireTripActor(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
  permission: string,
): Promise<TripActor> {
  const actor = await linehaulIdentity(tx, requested);
  await requireLinehaulInstalled(tx);
  const rows = await tx.$queryRaw<
    {
      id: string;
      profile: string;
      warehouseIds: string[];
      authorityVersion: number;
    }[]
  >`SELECT g.id,g.profile,g."warehouseIds",g."authorityVersion" FROM "LinehaulAccessGrant" g JOIN "LinehaulAccessAction" a ON a.id=g."acceptedActionId" AND a."targetMembershipId"=g."membershipId" AND a."tenantId"=g."tenantId" AND a."companyId"=g."companyId" WHERE g."membershipId"=${actor.companyMembershipId}::uuid AND g."tenantId"=${actor.tenantId}::uuid AND g."companyId"=${actor.companyId}::uuid AND g."revokedAt" IS NULL AND a.action='accept' AND a."actorMembershipId"=g."membershipId" ORDER BY g."createdAt" DESC LIMIT 10`;
  const grant = rows.find(
    (g) =>
      g.authorityVersion === actor.authorityVersion &&
      Object.prototype.hasOwnProperty.call(LINEHAUL_PROFILES, g.profile) &&
      (
        LINEHAUL_PROFILES[g.profile as LinehaulProfile] as readonly string[]
      ).includes(permission),
  );
  if (!grant || !grant.warehouseIds.length)
    throw orderError("Accepted scoped linehaul access required", 403);
  {
    const issuers = await tx.$queryRaw<
      { id: string }[]
    >`SELECT x."actorMembershipId" AS id FROM "LinehaulAccessAction" x JOIN "LinehaulAccessGrant" g ON g.id=${grant.id}::uuid JOIN "LinehaulAccessAction" a ON a.id=g."acceptedActionId" WHERE x.id=a."proposalId" OR x.id=(a.result->>'approvalId')::uuid`;
    for (const id of [...new Set(issuers.map((i) => i.id))].sort())
      await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${id}::uuid FOR SHARE`;
  }
  const chain = await tx.$queryRaw<
    { ok: boolean }[]
  >`WITH accepted AS MATERIALIZED (
 SELECT g.id,g."tenantId",g."companyId",p."actorMembershipId" AS "makerMembershipId",c."actorMembershipId" AS "checkerMembershipId",(p.result->>'ceilingId')::uuid AS "makerCeilingId",(c.result->>'ceilingId')::uuid AS "checkerCeilingId",p.profile,p."warehouseIds"
 FROM "LinehaulAccessGrant" g
 JOIN "LinehaulAccessAction" a ON a.id=g."acceptedActionId" AND a.profile=g.profile AND a."warehouseIds"=g."warehouseIds"
 JOIN "LinehaulAccessAction" p ON p.id=a."proposalId" AND p.action='propose' AND p."targetMembershipId"=g."membershipId" AND p."tenantId"=g."tenantId" AND p."companyId"=g."companyId" AND p.profile=g.profile AND p."warehouseIds"=g."warehouseIds"
 JOIN "LinehaulAccessAction" c ON c.id=(a.result->>'approvalId')::uuid AND c."proposalId"=p.id AND c.action='approve' AND c.profile=p.profile AND c."warehouseIds"=p."warehouseIds" AND c."expectedVersion"=p."expectedVersion" AND c."tenantId"=g."tenantId" AND c."companyId"=g."companyId" AND c."targetMembershipId"=g."membershipId"
 WHERE g.id=${grant.id}::uuid
 ), current_issuers AS MATERIALIZED (
 SELECT m.id,m."membershipId",m."tenantId",m."companyId",m.enabled,m."delegationRole",m.profiles,m."warehouseIds",m.revision,cm."userId" AS "issuerUserId" FROM "LinehaulDelegationCeiling" m
 JOIN "CompanyMembership" cm ON cm.id=m."membershipId" AND cm.status='active' AND cm."authorizationVersion"=m."baseAuthorizationVersion"
 JOIN "TenantMembership" tm ON tm.id=cm."tenantMembershipId" AND tm.status='active'
 WHERE m."tenantId"=${actor.tenantId}::uuid AND m."companyId"=${actor.companyId}::uuid AND m.id IN (SELECT "makerCeilingId" FROM accepted UNION SELECT "checkerCeilingId" FROM accepted)
 ) SELECT true AS ok FROM accepted g
 JOIN current_issuers m ON m.id=g."makerCeilingId" AND m."membershipId"=g."makerMembershipId" AND m."tenantId"=g."tenantId" AND m."companyId"=g."companyId" AND m.enabled AND m."delegationRole"='maker'
 JOIN current_issuers k ON k.id=g."checkerCeilingId" AND k."membershipId"=g."checkerMembershipId" AND k."tenantId"=g."tenantId" AND k."companyId"=g."companyId" AND k.enabled AND k."delegationRole"='checker'
 WHERE g.id=${grant.id}::uuid AND m."issuerUserId"<>k."issuerUserId" AND m."issuerUserId"<>${actor.id}::uuid AND k."issuerUserId"<>${actor.id}::uuid
 AND g.profile=ANY(m.profiles) AND g.profile=ANY(k.profiles) AND g."warehouseIds"<@m."warehouseIds" AND g."warehouseIds"<@k."warehouseIds"
 AND NOT EXISTS(SELECT 1 FROM "LinehaulDelegationCeiling" n WHERE n."membershipId"=m."membershipId" AND n."tenantId"=m."tenantId" AND n."companyId"=m."companyId" AND n.revision>m.revision)
 AND NOT EXISTS(SELECT 1 FROM "LinehaulDelegationCeiling" n WHERE n."membershipId"=k."membershipId" AND n."tenantId"=k."tenantId" AND n."companyId"=k."companyId" AND n.revision>k.revision)`;

  if (!chain.length)
    throw orderError(
      "Linehaul approval authority changed; access is denied",
      403,
    );
  if (grant.profile === "linehaul-driver.v1")
    await requireAcceptedDriver(
      tx,
      { tenantId: actor.tenantId!, companyId: actor.companyId! },
      actor.companyMembershipId!,
      "linehaul",
      "shipment.custody.transport-accept",
    );
  if (
    grant.profile === "linehaul-warehouse.v1" &&
    (!actor.permissionCodes?.includes("shipment.view") ||
      grant.warehouseIds.some(
        (id) =>
          !actor.scopes?.some(
            (s) => s.scopeType === "warehouse" && s.scopeRefId === id,
          ),
      ))
  )
    throw orderError("Current exact warehouse membership scope required", 403);
  return {
    ...actor,
    grantId: grant.id,
    profile: grant.profile as LinehaulProfile,
    warehouseIds: grant.warehouseIds,
  };
}
export function tripWarehouseScope(a: Pick<TripActor, "warehouseIds">, ids: string[]) {
  if (!ids.length || ids.some((id) => !a.warehouseIds.includes(id)))
    throw orderError("Exact linehaul warehouse scope required", 403);
}
