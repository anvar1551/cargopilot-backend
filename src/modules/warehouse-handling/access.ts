import type {Prisma} from "@prisma/client";
import {orderError,type OrderActor} from "../orders-core/shared";
import {linehaulIdentity} from "../linehaul-core/access";
import {HANDLING_PROFILES,type HandlingProfile} from "../identity-access/application/handling-profiles";
export {HANDLING_PROFILES,type HandlingProfile} from "../identity-access/application/handling-profiles";
export type HandlingActor=OrderActor & {authorizedProfiles:{profile:HandlingProfile;warehouseIds:string[]}[];grantId:string;profile:HandlingProfile;warehouseIds:string[];authorityVersion:number};
export async function requireHandlingInstalled(tx:Prisma.TransactionClient){
 const rows=await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"PackedLoadRevision"') IS NOT NULL AND to_regclass('"HandlingAccessGrant"') IS NOT NULL AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='PackedLoadMember_history' AND NOT tgisinternal) AS ok`;
 if(!rows[0]?.ok)throw orderError("Container handling is not installed; no work was changed",503);
}
export async function requireHandlingActor(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
  permission: string,
): Promise<HandlingActor> {
  const actor = await linehaulIdentity(tx, requested);
  await requireHandlingInstalled(tx);
  const rows = await tx.$queryRaw<
    {
      id: string;
      profile: string;
      warehouseIds: string[];
      authorityVersion: number;
    }[]
  >`SELECT g.id,g.profile,g."warehouseIds",g."authorityVersion" FROM "HandlingAccessGrant" g JOIN "HandlingAccessAction" a ON a.id=g."acceptedActionId" AND a."targetMembershipId"=g."membershipId" AND a."tenantId"=g."tenantId" AND a."companyId"=g."companyId" WHERE g."membershipId"=${actor.companyMembershipId}::uuid AND g."tenantId"=${actor.tenantId}::uuid AND g."companyId"=${actor.companyId}::uuid AND g."revokedAt" IS NULL AND a.action='accept' AND a."actorMembershipId"=g."membershipId" ORDER BY g."createdAt" DESC LIMIT 10`;
  const candidates = rows.filter(
    (g) =>
      g.authorityVersion === actor.authorityVersion &&
      Object.prototype.hasOwnProperty.call(HANDLING_PROFILES, g.profile) &&
      (
        HANDLING_PROFILES[g.profile as HandlingProfile] as readonly string[]
      ).includes(permission),
  );
  if (!candidates.length)
    throw orderError("Accepted scoped handling access required", 403);
  const valid:typeof rows=[];
  for(const grant of candidates){
    if(!grant.warehouseIds.length)continue;
  {
    const issuers = await tx.$queryRaw<
      { id: string }[]
    >`SELECT x."actorMembershipId" AS id FROM "HandlingAccessAction" x JOIN "HandlingAccessGrant" g ON g.id=${grant.id}::uuid JOIN "HandlingAccessAction" a ON a.id=g."acceptedActionId" WHERE x.id=a."proposalId" OR x.id=(a.result->>'approvalId')::uuid`;
    for (const id of [...new Set(issuers.map((i) => i.id))].sort())
      await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${id}::uuid FOR SHARE`;
  }
  const chain = await tx.$queryRaw<
    { ok: boolean }[]
  >`SELECT true AS ok FROM "HandlingAccessGrant" g
 JOIN "HandlingAccessAction" a ON a.id=g."acceptedActionId" AND a.profile=g.profile AND a."warehouseIds"=g."warehouseIds"
 JOIN "HandlingAccessAction" p ON p.id=a."proposalId" AND p.action='propose' AND p."targetMembershipId"=g."membershipId" AND p."tenantId"=g."tenantId" AND p."companyId"=g."companyId" AND p.profile=g.profile AND p."warehouseIds"=g."warehouseIds"
 JOIN "HandlingAccessAction" c ON c.id=(a.result->>'approvalId')::uuid AND c."proposalId"=p.id AND c.action='approve' AND c.profile=p.profile AND c."warehouseIds"=p."warehouseIds" AND c."expectedVersion"=p."expectedVersion" AND c."tenantId"=g."tenantId" AND c."companyId"=g."companyId" AND c."targetMembershipId"=g."membershipId"
 JOIN "HandlingDelegationCeiling" m ON m.id=(p.result->>'ceilingId')::uuid AND m."membershipId"=p."actorMembershipId" AND m."tenantId"=g."tenantId" AND m."companyId"=g."companyId" AND m.enabled AND m."delegationRole"='maker'
 JOIN "HandlingDelegationCeiling" k ON k.id=(c.result->>'ceilingId')::uuid AND k."membershipId"=c."actorMembershipId" AND k."tenantId"=g."tenantId" AND k."companyId"=g."companyId" AND k.enabled AND k."delegationRole"='checker'
 JOIN "CompanyMembership" mm ON mm.id=m."membershipId" AND mm.status='active' AND mm."authorizationVersion"=m."baseAuthorizationVersion"
 JOIN "CompanyMembership" cm ON cm.id=k."membershipId" AND cm.status='active' AND cm."authorizationVersion"=k."baseAuthorizationVersion"
 JOIN "TenantMembership" mt ON mt.id=mm."tenantMembershipId" AND mt.status='active'
 JOIN "TenantMembership" ct ON ct.id=cm."tenantMembershipId" AND ct.status='active'
 WHERE g.id=${grant.id}::uuid AND mm."userId"<>cm."userId" AND mm."userId"<>${actor.id}::uuid AND cm."userId"<>${actor.id}::uuid
 AND p.profile=ANY(m.profiles) AND p.profile=ANY(k.profiles) AND p."warehouseIds"<@m."warehouseIds" AND p."warehouseIds"<@k."warehouseIds"
 AND NOT EXISTS(SELECT 1 FROM "HandlingDelegationCeiling" n WHERE n."membershipId"=m."membershipId" AND n."tenantId"=m."tenantId" AND n."companyId"=m."companyId" AND n.revision>m.revision)
 AND NOT EXISTS(SELECT 1 FROM "HandlingDelegationCeiling" n WHERE n."membershipId"=k."membershipId" AND n."tenantId"=k."tenantId" AND n."companyId"=k."companyId" AND n.revision>k.revision)`;

  if (!chain.length) continue;
  if (!actor.permissionCodes?.includes("shipment.view") || grant.warehouseIds.some(id => !actor.scopes?.some(s=>s.scopeType==='warehouse'&&s.scopeRefId===id))) continue;
  valid.push(grant);
  }
  const grant=valid[0];if(!grant)throw orderError("Current accepted handling authority and exact warehouse read scope required",403);
  return {
    ...actor,
    authorizedProfiles:valid.map(g=>({profile:g.profile as HandlingProfile,warehouseIds:g.warehouseIds})),
    grantId: grant.id,
    profile: grant.profile as HandlingProfile,
    warehouseIds: [...new Set(valid.flatMap(g=>g.warehouseIds))].sort(),
  };
}
export function handlingWarehouseScope(a: HandlingActor, ids: string[]) {
  if (!ids.length || ids.some((id) => !a.warehouseIds.includes(id)))
    throw orderError("Exact handling warehouse scope required", 403);
}
