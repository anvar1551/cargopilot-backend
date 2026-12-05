import type { Prisma } from "@prisma/client";
import { DRIVER_PROFILES, driverProfileSchema, profileDriverType } from "./driver-profiles";
const membershipInclude={ tenantMembership: true, driverEligibility: { include: { acceptedAction: { select: { action: true, result: true } } } }, scopes: true,
      roles: { include: { role: { include: { rolePermissions: { include: { permission: true } } } } } } } satisfies Prisma.CompanyMembershipInclude;
type DriverMembership=Prisma.CompanyMembershipGetPayload<{include:typeof membershipInclude}>;
type DriverContext={tenantId:string;companyId:string};
const membershipWhere=(context:DriverContext,id:Prisma.StringFilter|string):Prisma.CompanyMembershipWhereInput=>({ id, tenantId: context.tenantId,
    companyId: context.companyId, status: "active", company: { tenantId: context.tenantId, isActive: true, type: "company" },
    tenant: { status: "active" }, OR: [{ branchId: null }, { branch: { tenantId: context.tenantId, isActive: true } }] });
function accepted(m:DriverMembership|null,context:DriverContext,type?:"local"|"linehaul",permission?:string){
  const e = m?.driverEligibility, tm = m?.tenantMembership;
  const profile = driverProfileSchema.safeParse(e?.profileRevision);
  const expected = profile.success ? [...DRIVER_PROFILES[profile.data]].sort() : [];
  const role = m?.roles[0]?.role;
  const actual = role?.rolePermissions.map(p => p.permission.key).sort() ?? [];
  const accepted = e?.acceptedAction.result as { companyMembershipId?: string; profileRevision?: string } | undefined;
  if (!m || !e?.enabled || !tm || tm.status !== "active" || tm.id !== m.tenantMembershipId ||
      tm.userId !== m.userId || tm.tenantId !== context.tenantId || e.userId !== m.userId ||
      e.tenantMembershipId !== tm.id || e.tenantId !== context.tenantId || e.companyId !== context.companyId ||
      !e.acceptedAction || !["accept", "grant"].includes(e.acceptedAction.action) || accepted?.companyMembershipId !== m.id || accepted.profileRevision !== e.profileRevision ||
      !profile.success || e.driverType !== profileDriverType(profile.data) || (type && e.driverType !== type) ||
      m.scopes.length || m.roles.length !== 1 || role?.id !== e.roleId || role.companyId !== context.companyId ||
      role.isSystem || role.isOwnerRole || role.code !== profile.data || JSON.stringify(actual) !== JSON.stringify(expected) ||
      (permission && !expected.includes(permission))) {
    throw Object.assign(new Error("Eligible exact driver membership required"), { statusCode: 403 });
  }
  return { id: m.id, userId: m.userId, tenantMembershipId: tm.id, profileRevision: profile.data,
    driverType: e.driverType as "local" | "linehaul" };
}

/** Scalar contract retained for transactional writers. */
export async function requireAcceptedDriver(tx:Prisma.TransactionClient,context:DriverContext,membershipId:string,type?:"local"|"linehaul",permission?:string){
 await tx.$queryRaw`SELECT "membershipId" FROM "CompanyDriverEligibility" WHERE "membershipId"=${membershipId}::uuid FOR SHARE`;
 return accepted(await tx.companyMembership.findFirst({where:membershipWhere(context,membershipId),include:membershipInclude}),context,type,permission);
}
/** Same validator, bounded scoped batch. No accepted result is retained across reads. */
export async function acceptedDrivers(tx:Prisma.TransactionClient,context:DriverContext,ids:string[],permission?:string){
 if(ids.length>100||!context.tenantId||!context.companyId)throw Object.assign(Error('Bounded exact driver scope required'),{statusCode:403});
 if(!ids.length)return [];
 const sorted=[...new Set(ids)].sort();
 await tx.$queryRaw`SELECT "membershipId" FROM "CompanyDriverEligibility" WHERE "tenantId"=${context.tenantId}::uuid AND "companyId"=${context.companyId}::uuid AND "membershipId"=ANY(${sorted}::uuid[]) ORDER BY "membershipId" FOR SHARE`;
 const rows=await tx.companyMembership.findMany({where:membershipWhere(context,{in:sorted}),include:membershipInclude,orderBy:{id:'asc'},take:101});
 const result:ReturnType<typeof accepted>[]=[];
 for(const row of rows){try{result.push(accepted(row,context,undefined,permission));}catch(error){if((error as {statusCode?:number}).statusCode!==403)throw error;}}
 return result;
}
