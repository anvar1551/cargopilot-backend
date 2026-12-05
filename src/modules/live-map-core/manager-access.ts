import type {Prisma} from "@prisma/client";
import {orderError,type OrderActor} from "../orders-core/shared";
import {linehaulIdentity} from "../linehaul-core/access";
import {LOCATION_PROFILES,type LocationProfile} from "./manager-profiles";
export {LOCATION_PROFILES,type LocationProfile} from "./manager-profiles";
export type LocationActor=OrderActor & {authorizedProfiles:{profile:LocationProfile;driverMembershipIds:string[]}[];grantId:string;profile:LocationProfile;driverMembershipIds:string[];authorityVersion:number};
export async function requireLocationInstalled(tx:Prisma.TransactionClient){const rows=await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"LocationAccessGrant"') IS NOT NULL AS ok`;if(!rows[0]?.ok)throw orderError("Manager location access is not installed",503);}
export async function requireLocationActor(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
  permission: string,
): Promise<LocationActor> {
  const actor = await linehaulIdentity(tx, requested);
  await requireLocationInstalled(tx);
  const rows = await tx.$queryRaw<
    {
      id: string;
      profile: string;
      driverMembershipIds: string[];
      authorityVersion: number;
    }[]
  >`SELECT g.id,g.profile,g."driverMembershipIds",g."authorityVersion" FROM "LocationAccessGrant" g JOIN "LocationAccessAction" a ON a.id=g."acceptedActionId" AND a."targetMembershipId"=g."membershipId" AND a."tenantId"=g."tenantId" AND a."companyId"=g."companyId" WHERE g."membershipId"=${actor.companyMembershipId}::uuid AND g."tenantId"=${actor.tenantId}::uuid AND g."companyId"=${actor.companyId}::uuid AND g."revokedAt" IS NULL AND a.action='accept' AND a."actorMembershipId"=g."membershipId" ORDER BY g."createdAt" DESC LIMIT 10`;
  const candidates = rows.filter(
    (g) =>
      g.authorityVersion === actor.authorityVersion &&
      Object.prototype.hasOwnProperty.call(LOCATION_PROFILES, g.profile) &&
      (
        LOCATION_PROFILES[g.profile as LocationProfile] as readonly string[]
      ).includes(permission),
  );
  if (!candidates.length)
    throw orderError("Accepted scoped location access required", 403);
  const valid:typeof rows=[];
  for(const grant of candidates){
    if(!grant.driverMembershipIds.length)continue;
  {
    const issuers = await tx.$queryRaw<
      { id: string }[]
    >`SELECT x."actorMembershipId" AS id FROM "LocationAccessAction" x JOIN "LocationAccessGrant" g ON g.id=${grant.id}::uuid JOIN "LocationAccessAction" a ON a.id=g."acceptedActionId" WHERE x.id=a."proposalId" OR x.id=(a.result->>'approvalId')::uuid`;
    for (const id of [...new Set(issuers.map((i) => i.id))].sort())
      await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${id}::uuid FOR SHARE`;
  }
  // Resolve the exact action chain before planning the issuer joins. This
  // bounds SQL planning work without carrying any approval across checks.
  const chain = await tx.$queryRaw<
    { ok: boolean }[]
  >`WITH accepted AS MATERIALIZED (
 SELECT g.id,g."tenantId",g."companyId",p.profile,p."driverMembershipIds",
        p."actorMembershipId" AS "makerMembershipId",c."actorMembershipId" AS "checkerMembershipId",
        (p.result->>'ceilingId')::uuid AS "makerCeilingId",(c.result->>'ceilingId')::uuid AS "checkerCeilingId"
 FROM "LocationAccessGrant" g
 JOIN "LocationAccessAction" a ON a.id=g."acceptedActionId" AND a.profile=g.profile AND a."driverMembershipIds"=g."driverMembershipIds"
 JOIN "LocationAccessAction" p ON p.id=a."proposalId" AND p.action='propose' AND p."targetMembershipId"=g."membershipId" AND p."tenantId"=g."tenantId" AND p."companyId"=g."companyId" AND p.profile=g.profile AND p."driverMembershipIds"=g."driverMembershipIds"
 JOIN "LocationAccessAction" c ON c.id=(a.result->>'approvalId')::uuid AND c."proposalId"=p.id AND c.action='approve' AND c.profile=p.profile AND c."driverMembershipIds"=p."driverMembershipIds" AND c."expectedVersion"=p."expectedVersion" AND c."tenantId"=g."tenantId" AND c."companyId"=g."companyId" AND c."targetMembershipId"=g."membershipId"
 WHERE g.id=${grant.id}::uuid
 ), current_issuers AS MATERIALIZED (
 SELECT ceiling.id,ceiling."membershipId",ceiling."tenantId",ceiling."companyId",
        ceiling."delegationRole",ceiling.profiles,ceiling."driverMembershipIds",
        ceiling.revision,cm."userId" AS "issuerUserId"
 FROM "LocationDelegationCeiling" ceiling
 JOIN "CompanyMembership" cm ON cm.id=ceiling."membershipId" AND cm.status='active' AND cm."authorizationVersion"=ceiling."baseAuthorizationVersion"
 JOIN "TenantMembership" tm ON tm.id=cm."tenantMembershipId" AND tm.status='active'
 WHERE ceiling.enabled AND cm."tenantId"=ceiling."tenantId" AND cm."companyId"=ceiling."companyId"
   AND tm."tenantId"=ceiling."tenantId" AND tm."userId"=cm."userId"
   AND ceiling.id IN (SELECT "makerCeilingId" FROM accepted UNION SELECT "checkerCeilingId" FROM accepted)
 )
 SELECT true AS ok FROM accepted g
 JOIN current_issuers m ON m.id=g."makerCeilingId" AND m."membershipId"=g."makerMembershipId" AND m."tenantId"=g."tenantId" AND m."companyId"=g."companyId" AND m."delegationRole"='maker'
 JOIN current_issuers k ON k.id=g."checkerCeilingId" AND k."membershipId"=g."checkerMembershipId" AND k."tenantId"=g."tenantId" AND k."companyId"=g."companyId" AND k."delegationRole"='checker'
 WHERE m."issuerUserId"<>k."issuerUserId" AND m."issuerUserId"<>${actor.id}::uuid AND k."issuerUserId"<>${actor.id}::uuid
 AND g.profile=ANY(m.profiles) AND g.profile=ANY(k.profiles) AND g."driverMembershipIds"<@m."driverMembershipIds" AND g."driverMembershipIds"<@k."driverMembershipIds"
 AND NOT EXISTS(SELECT 1 FROM "LocationDelegationCeiling" n WHERE n."membershipId"=m."membershipId" AND n."tenantId"=m."tenantId" AND n."companyId"=m."companyId" AND n.revision>m.revision)
 AND NOT EXISTS(SELECT 1 FROM "LocationDelegationCeiling" n WHERE n."membershipId"=k."membershipId" AND n."tenantId"=k."tenantId" AND n."companyId"=k."companyId" AND n.revision>k.revision)`;
  if (!chain.length) continue;

  valid.push(grant);
  }
  const grant=valid[0];if(!grant)throw orderError("Current accepted exact driver location authority required",403);
  return {
    ...actor,
    authorizedProfiles:valid.map(g=>({profile:g.profile as LocationProfile,driverMembershipIds:g.driverMembershipIds})),
    grantId: grant.id,
    profile: grant.profile as LocationProfile,
    driverMembershipIds: [...new Set(valid.flatMap(g=>g.driverMembershipIds))].sort(),
  };
}
export function locationDriverScope(a: LocationActor, ids: string[]) {
  if (!ids.length || ids.some((id) => !a.driverMembershipIds.includes(id)))
    throw orderError("Exact driver location scope required", 403);
}
