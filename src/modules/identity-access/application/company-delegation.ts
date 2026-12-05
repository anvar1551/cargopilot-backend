import { Prisma, PrismaClient } from "@prisma/client";
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import type { AppUser } from "../../../types/app-user";
import { lockCredentialUser } from "./credential-lock";
import { lockRefreshContext } from "./refresh-lineage";
import { hasLiveAccessSession } from "./access-session";
import { authenticateControlledOperatorPermit, ONBOARDING_PROFILE_V2 } from "./tenant-onboarding";
import { clearIdentityAccessCacheForUser } from "../access-control";
import {managerAuthority,lockManagerOperation,approveManagerCommand,bindManagerInvitation,managerOwnsTarget} from './manager-access';
import { DELEGATION_REVISION, OPERATIONAL_PROFILES, delegationFingerprint, operationIdSchema,
  reasonSchema, warehouseIdsSchema, type OperationalProfile } from "./operational-profiles";

import { INCIDENT_PROFILES, INCIDENT_DELEGATION_REVISION, incidentProfileSchema, isIncidentProfile } from "./warehouse-incident-profiles";
import { DELIVERY_ZONE_PROFILES, DELIVERY_ZONE_DELEGATION_REVISION, deliveryZoneProfileSchema, isDeliveryZoneProfile } from "./delivery-zone-profiles";
import {CONNECTION_PROFILES,CONNECTION_DELEGATION_REVISION,connectionProfileSchema,isConnectionProfile} from "./warehouse-connection-profiles";
const managedProfileSchema = z.enum(["operational-clerk.v1", "operational-dispatcher.v1", "operational-warehouse.v1", "linehaul-member.v1", "linehaul-warehouse-member.v1"]).or(incidentProfileSchema).or(deliveryZoneProfileSchema).or(connectionProfileSchema);
type ManagedProfile = OperationalProfile | keyof typeof INCIDENT_PROFILES | keyof typeof DELIVERY_ZONE_PROFILES | keyof typeof CONNECTION_PROFILES;
const managedProfiles = {...OPERATIONAL_PROFILES,...INCIDENT_PROFILES,...DELIVERY_ZONE_PROFILES,...CONNECTION_PROFILES};

const options = { maxWait: 3000, timeout: 15000 };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const emailSchema = z.string().trim().max(254).email().transform(v => v.toLowerCase());
function fail(code: string, statusCode = 403): never { throw Object.assign(new Error(code), { code, statusCode }); }
type Context = { id: string; tenantId: string; companyId: string; tenantMembershipId: string; companyMembershipId: string };
type Tx = Prisma.TransactionClient;
type Authority = { membershipId: string; userId: string; tenantId: string; companyId: string; tenantMembershipId: string;
  ceilingRevision: string; warehouseIds: string[]; enabled: boolean; authorizationVersion?:number;acceptedProfiles?:string[];managerAppointmentId?:string;managerAppointmentVersion?:number };
type Invitation = { id: string; operationId: string; tenantId: string; companyId: string; inviterMembershipId: string;
  email: string; profileRevision: ManagedProfile; warehouseIds: string[]; fingerprint: string; expiresAt: Date;
  state: string; acceptedMembershipId: string | null };

function context(actor: AppUser): Context {
  if (!actor || actor.membershipId !== actor.companyMembershipId ||
    ![actor.id, actor.tenantId, actor.companyId, actor.tenantMembershipId, actor.companyMembershipId].every(v => operationIdSchema.safeParse(v).success))
    return fail("DELEGATION_CONTEXT_REQUIRED");
  return { id: actor.id, tenantId: actor.tenantId!, companyId: actor.companyId!,
    tenantMembershipId: actor.tenantMembershipId!, companyMembershipId: actor.companyMembershipId! };
}
async function member(tx: Tx, id: string, lock = false) {
  if (lock) await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${id}::uuid FOR UPDATE`;
  const m = await tx.companyMembership.findUnique({ where: { id }, include: { user: { select: { id: true, email: true } },
    company: { select: { id: true, tenantId: true, type: true, isActive: true } }, tenant: { select: { id: true, status: true } },
    tenantMembership: { select: { id: true, userId: true, tenantId: true, status: true } },
    roles: { include: { role: { include: { rolePermissions: { include: { permission: { select: { key: true } } } } } } } }, scopes: true } });
  if (!m || m.status !== "active" || !m.tenantId || !m.tenantMembershipId || m.tenant?.status !== "active" ||
    m.company.tenantId !== m.tenantId || !m.company.isActive || m.company.type !== "company" ||
    m.tenantMembership?.status !== "active" || m.tenantMembership.userId !== m.userId || m.tenantMembership.tenantId !== m.tenantId)
    return fail("DELEGATION_MEMBERSHIP_UNAVAILABLE");
  return m;
}
function keys(m: Awaited<ReturnType<typeof member>>) {
  return m.roles.flatMap(r => r.role.companyId === m.companyId && !r.role.isSystem
    ? r.role.rolePermissions.map(p => p.permission.key) : []);
}
function agrees(m: Awaited<ReturnType<typeof member>>, c: Context) {
  if (m.userId !== c.id || m.tenantId !== c.tenantId || m.companyId !== c.companyId || m.tenantMembershipId !== c.tenantMembershipId || m.id !== c.companyMembershipId)
    fail("DELEGATION_CONTEXT_CONFLICT");
}
async function authority(tx: Tx, c: Context, inviting = false) {
  // Same membership -> authority order as the controlled owner mutations.
  const m = await member(tx, c.companyMembershipId, true); agrees(m, c);
  const rows = await tx.$queryRaw<Authority[]>`SELECT * FROM "CompanyDelegationAuthority" WHERE "membershipId"=${c.companyMembershipId}::uuid FOR UPDATE`;
  const a = rows[0];
  if (!a?.enabled || a.ceilingRevision !== DELEGATION_REVISION || a.userId !== c.id || a.tenantId !== c.tenantId ||
    a.companyId !== c.companyId || a.tenantMembershipId !== c.tenantMembershipId ||
    !keys(m).includes("membership.delegateOperational") || (inviting && !keys(m).includes("membership.invite")) ||
    !m.scopes.some(s => s.scopeType === "company" && s.scopeRefId === c.companyId)) fail("DELEGATION_AUTHORITY_REQUIRED");
  const manager=await managerAuthority(tx,c.companyMembershipId);
  if(manager&&JSON.stringify(manager.warehouseIds)!==JSON.stringify([...a.warehouseIds].sort()))fail('DELEGATION_MANAGER_CEILING_CHANGED');
  return {...a,authorizationVersion:m.authorizationVersion,...(manager?{acceptedProfiles:manager.profiles,managerAppointmentId:manager.id,managerAppointmentVersion:manager.version}:{})};
}
async function ownedWarehouses(tx: Tx, tenantId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.warehouse.findMany({ where: { id: { in: ids }, tenantId }, select: { id: true } });
  if (rows.length !== ids.length) fail("DELEGATION_FOREIGN_SCOPE");
}
async function withinCeiling(tx: Tx, a: Authority, profile: ManagedProfile, ids: string[]) {
  if(a.acceptedProfiles&&!a.acceptedProfiles.includes(profile))fail('DELEGATION_PROFILE_CEILING');
  if (isIncidentProfile(profile)) { await incidentCeiling(tx,a,profile,ids); return; }
  if (isDeliveryZoneProfile(profile)) { await deliveryZoneCeiling(tx,a,profile,ids); return; }
  if(isConnectionProfile(profile)){await connectionCeiling(tx,a,profile,ids);return;}
  if (!(profile in OPERATIONAL_PROFILES) || (["operational-warehouse.v1","linehaul-warehouse-member.v1"].includes(profile)) !== (ids.length > 0)) fail("DELEGATION_PROFILE_REJECTED");
  if (ids.some(id => !a.warehouseIds.includes(id))) fail("DELEGATION_SCOPE_CEILING");
  await ownedWarehouses(tx, a.tenantId, ids);
}
type IncidentCeiling = { membershipId:string; tenantId:string; companyId:string; profileRevisions:string[]; warehouseIds:string[]; acceptedOperationId:string; baseAuthorizationVersion:number; enabled:boolean; result: {contract?:string;profileRevisions?:string[];warehouseIds?:string[]}; action:string };
async function incidentSchema(tx:Tx) {
  const rows=await tx.$queryRaw<{installed:boolean}[]>`SELECT to_regclass('"WarehouseIncidentDelegationCeiling"') IS NOT NULL AS installed`;
  return rows[0]?.installed===true;
}
async function loadIncidentCeiling(tx:Tx,a:Authority) {
  if(!await incidentSchema(tx))return null;
  // authority() already holds the same membership row lock acquired by owner
  // ceiling changes. A second row lock here is unnecessary and would require
  // UPDATE authority on this deliberately SELECT-only runtime projection.
  return (await tx.$queryRaw<IncidentCeiling[]>`SELECT c.*,j.result,j.action FROM "WarehouseIncidentDelegationCeiling" c JOIN "CompanyDelegationAction" j ON j."operationId"=c."acceptedOperationId" AND j."targetMembershipId"=c."membershipId" AND j."tenantId"=c."tenantId" AND j."companyId"=c."companyId" WHERE c."membershipId"=${a.membershipId}::uuid AND c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid AND j."operatorId"='cargopilot-bootstrap-owner'`)[0]??null;
}
function validIncidentCeiling(c:IncidentCeiling|null,a:Authority) {
  return c?.enabled&&c.baseAuthorizationVersion===a.authorizationVersion&&c.action==='operator-authorize'&&c.result.contract===INCIDENT_DELEGATION_REVISION&&JSON.stringify(c.result.profileRevisions)===JSON.stringify(c.profileRevisions)&&JSON.stringify(c.result.warehouseIds)===JSON.stringify(c.warehouseIds);
}
async function incidentCeilingProfiles(tx:Tx,a:Authority) {
  const c=await loadIncidentCeiling(tx,a);
  return validIncidentCeiling(c,a)?c!.profileRevisions.filter(isIncidentProfile):[];
}
async function incidentCeiling(tx:Tx,a:Authority,profile:ManagedProfile,ids:string[]) {
  const c=await loadIncidentCeiling(tx,a);
  if(!validIncidentCeiling(c,a)||!c!.profileRevisions.includes(profile)||!ids.length||ids.some(id=>!c!.warehouseIds.includes(id)||!a.warehouseIds.includes(id)))fail('INCIDENT_DELEGATION_CEILING_REQUIRED');
  await ownedWarehouses(tx,a.tenantId,ids);
}
const incidentOwnerSchema=z.object({operationId:operationIdSchema,membershipId:operationIdSchema,userId:operationIdSchema,tenantId:operationIdSchema,companyId:operationIdSchema,tenantMembershipId:operationIdSchema,
  action:z.enum(['operator-authorize','operator-revoke']),profileRevision:z.literal(INCIDENT_DELEGATION_REVISION),
  profileRevisions:z.array(incidentProfileSchema).min(1).max(3).transform(v=>[...new Set(v)].sort()),warehouseIds:warehouseIdsSchema.refine(v=>v.length>0),expectedAcceptanceId:operationIdSchema.nullable(),expectedBaseAuthorizationVersion:z.number().int().positive(),reason:reasonSchema}).strict();
export function normalizeIncidentDelegationIntent(input:unknown){const intent=incidentOwnerSchema.parse(input);return{intent,fingerprint:delegationFingerprint('incident-ceiling',intent)};}
/** Owner invocation only. Existing registry/signature/expiry checks are mandatory; no HTTP signing endpoint. */
export async function authorizeWarehouseIncidentDelegation(db:PrismaClient,args:{intent:unknown;permit:unknown;signature:string}) {
  const {intent:v,fingerprint}=normalizeIncidentDelegationIntent(args.intent);
  const authenticate=()=>authenticateControlledOperatorPermit(args.permit,args.signature,v.operationId,fingerprint,INCIDENT_DELEGATION_REVISION);
  authenticate();
  const hint=await db.companyMembership.findUnique({where:{id:v.membershipId},select:{userId:true}});if(!hint)fail('INCIDENT_DELEGATOR_UNAVAILABLE');
  return db.$transaction(async tx=>{
    await lockCredentialUser(tx,hint.userId);await operationLock(tx,v.operationId);
    const m=await member(tx,v.membershipId,true),c={id:m.userId,tenantId:m.tenantId!,companyId:m.companyId,tenantMembershipId:m.tenantMembershipId!,companyMembershipId:m.id};
    if(c.id!==v.userId||c.tenantId!==v.tenantId||c.companyId!==v.companyId||c.tenantMembershipId!==v.tenantMembershipId)fail('INCIDENT_OWNER_CONTEXT_CONFLICT');
    const a=await authority(tx,c,true);authenticate();

    if(!await incidentSchema(tx))fail('INCIDENT_DELEGATION_MIGRATION_REQUIRED',503);
    if(v.warehouseIds.some(id=>!a.warehouseIds.includes(id)))fail('INCIDENT_BASE_CEILING_EXCEEDED');
    await ownedWarehouses(tx,c.tenantId,v.warehouseIds);
    const retry=await previous(tx,v.operationId,v.action,fingerprint,c,true);if(retry)return retry;
    if(a.authorizationVersion!==v.expectedBaseAuthorizationVersion)fail("INCIDENT_BASE_AUTHORITY_CHANGED",409);
    const prior=(await tx.$queryRaw<{acceptedOperationId:string}[]>`SELECT "acceptedOperationId" FROM "WarehouseIncidentDelegationCeiling" WHERE "membershipId"=${m.id}::uuid FOR UPDATE`)[0];
    if((prior?.acceptedOperationId??null)!==v.expectedAcceptanceId)fail('INCIDENT_CEILING_CHANGED',409);
    const result={contract:INCIDENT_DELEGATION_REVISION,baseAuthorizationVersion:m.authorizationVersion+1,companyMembershipId:m.id,profileRevisions:v.profileRevisions,warehouseIds:v.warehouseIds,enabled:v.action==='operator-authorize'};
    const verified=authenticate();await audit(tx,v.operationId,v.action,fingerprint,c,v.reason,result,m.id,true,null,verified.keyFingerprint);
    await tx.$executeRaw`INSERT INTO "WarehouseIncidentDelegationCeiling"("membershipId","tenantId","companyId","profileRevisions","warehouseIds","acceptedOperationId","baseAuthorizationVersion",enabled) VALUES(${m.id}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${v.profileRevisions}::text[],${v.warehouseIds}::uuid[],${v.operationId}::uuid,${result.baseAuthorizationVersion},${result.enabled}) ON CONFLICT("membershipId") DO UPDATE SET "profileRevisions"=EXCLUDED."profileRevisions","warehouseIds"=EXCLUDED."warehouseIds","acceptedOperationId"=EXCLUDED."acceptedOperationId","baseAuthorizationVersion"=EXCLUDED."baseAuthorizationVersion",enabled=EXCLUDED.enabled`;
    if(!result.enabled)await tx.$executeRaw`UPDATE "CompanyInvitation" SET state='cancelled' WHERE "inviterMembershipId"=${m.id}::uuid AND state='pending' AND "profileRevision"=ANY(${Object.keys(INCIDENT_PROFILES)}::text[])`;
    await revokeContextSessions(tx,m);return result;
  },options).finally(()=>clearIdentityAccessCacheForUser(hint.userId));
}
type DeliveryZoneCeiling = { membershipId:string; tenantId:string; companyId:string; profileRevisions:string[]; warehouseIds:string[]; acceptedOperationId:string; baseAuthorizationVersion:number; enabled:boolean; result: {contract?:string;profileRevisions?:string[];warehouseIds?:string[]}; action:string };
async function deliveryZoneSchema(tx:Tx) {
  const rows=await tx.$queryRaw<{installed:boolean}[]>`SELECT to_regclass('"DeliveryZoneDelegationCeiling"') IS NOT NULL AS installed`;
  return rows[0]?.installed===true;
}
async function loadDeliveryZoneCeiling(tx:Tx,a:Authority) {
  if(!await deliveryZoneSchema(tx))return null;
  // authority() already holds the same membership row lock acquired by owner
  // ceiling changes. A second row lock here is unnecessary and would require
  // UPDATE authority on this deliberately SELECT-only runtime projection.
  return (await tx.$queryRaw<DeliveryZoneCeiling[]>`SELECT c.*,j.result,j.action FROM "DeliveryZoneDelegationCeiling" c JOIN "CompanyDelegationAction" j ON j."operationId"=c."acceptedOperationId" AND j."targetMembershipId"=c."membershipId" AND j."tenantId"=c."tenantId" AND j."companyId"=c."companyId" WHERE c."membershipId"=${a.membershipId}::uuid AND c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid AND j."operatorId"='cargopilot-bootstrap-owner'`)[0]??null;
}
function validDeliveryZoneCeiling(c:DeliveryZoneCeiling|null,a:Authority) {
  return c?.enabled&&c.baseAuthorizationVersion===a.authorizationVersion&&c.action==='operator-authorize'&&c.result.contract===DELIVERY_ZONE_DELEGATION_REVISION&&JSON.stringify(c.result.profileRevisions)===JSON.stringify(c.profileRevisions)&&JSON.stringify(c.result.warehouseIds)===JSON.stringify(c.warehouseIds);
}
async function deliveryZoneCeilingProfiles(tx:Tx,a:Authority) {
  const c=await loadDeliveryZoneCeiling(tx,a);
  return validDeliveryZoneCeiling(c,a)?c!.profileRevisions.filter(isDeliveryZoneProfile):[];
}
async function deliveryZoneCeiling(tx:Tx,a:Authority,profile:ManagedProfile,ids:string[]) {
  const c=await loadDeliveryZoneCeiling(tx,a);
  if(!validDeliveryZoneCeiling(c,a)||!c!.profileRevisions.includes(profile)||!ids.length||ids.some(id=>!c!.warehouseIds.includes(id)||!a.warehouseIds.includes(id)))fail('DELIVERY_ZONE_DELEGATION_CEILING_REQUIRED');
  await ownedWarehouses(tx,a.tenantId,ids);
}
const deliveryZoneOwnerSchema=z.object({operationId:operationIdSchema,membershipId:operationIdSchema,userId:operationIdSchema,tenantId:operationIdSchema,companyId:operationIdSchema,tenantMembershipId:operationIdSchema,
  action:z.enum(['operator-authorize','operator-revoke']),profileRevision:z.literal(DELIVERY_ZONE_DELEGATION_REVISION),
  profileRevisions:z.array(deliveryZoneProfileSchema).min(1).max(3).transform(v=>[...new Set(v)].sort()),warehouseIds:warehouseIdsSchema.refine(v=>v.length>0),expectedAcceptanceId:operationIdSchema.nullable(),expectedBaseAuthorizationVersion:z.number().int().positive(),reason:reasonSchema}).strict();
export function normalizeDeliveryZoneDelegationIntent(input:unknown){const intent=deliveryZoneOwnerSchema.parse(input);return{intent,fingerprint:delegationFingerprint('deliveryZone-ceiling',intent)};}
/** Owner invocation only. Existing registry/signature/expiry checks are mandatory; no HTTP signing endpoint. */
export async function authorizeDeliveryZoneDelegation(db:PrismaClient,args:{intent:unknown;permit:unknown;signature:string}) {
  const {intent:v,fingerprint}=normalizeDeliveryZoneDelegationIntent(args.intent);
  const authenticate=()=>authenticateControlledOperatorPermit(args.permit,args.signature,v.operationId,fingerprint,DELIVERY_ZONE_DELEGATION_REVISION);
  authenticate();
  const hint=await db.companyMembership.findUnique({where:{id:v.membershipId},select:{userId:true}});if(!hint)fail('DELIVERY_ZONE_DELEGATOR_UNAVAILABLE');
  return db.$transaction(async tx=>{
    await lockCredentialUser(tx,hint.userId);await operationLock(tx,v.operationId);
    const m=await member(tx,v.membershipId,true),c={id:m.userId,tenantId:m.tenantId!,companyId:m.companyId,tenantMembershipId:m.tenantMembershipId!,companyMembershipId:m.id};
    if(c.id!==v.userId||c.tenantId!==v.tenantId||c.companyId!==v.companyId||c.tenantMembershipId!==v.tenantMembershipId)fail('DELIVERY_ZONE_OWNER_CONTEXT_CONFLICT');
    const a=await authority(tx,c,true);authenticate();

    if(!await deliveryZoneSchema(tx))fail('DELIVERY_ZONE_DELEGATION_MIGRATION_REQUIRED',503);
    if(v.warehouseIds.some(id=>!a.warehouseIds.includes(id)))fail('DELIVERY_ZONE_BASE_CEILING_EXCEEDED');
    await ownedWarehouses(tx,c.tenantId,v.warehouseIds);
    const retry=await previous(tx,v.operationId,v.action,fingerprint,c,true);if(retry)return retry;
    if(a.authorizationVersion!==v.expectedBaseAuthorizationVersion)fail("DELIVERY_ZONE_BASE_AUTHORITY_CHANGED",409);
    const prior=(await tx.$queryRaw<{acceptedOperationId:string}[]>`SELECT "acceptedOperationId" FROM "DeliveryZoneDelegationCeiling" WHERE "membershipId"=${m.id}::uuid FOR UPDATE`)[0];
    if((prior?.acceptedOperationId??null)!==v.expectedAcceptanceId)fail('DELIVERY_ZONE_CEILING_CHANGED',409);
    const result={contract:DELIVERY_ZONE_DELEGATION_REVISION,baseAuthorizationVersion:m.authorizationVersion,companyMembershipId:m.id,profileRevisions:v.profileRevisions,warehouseIds:v.warehouseIds,enabled:v.action==='operator-authorize'};
    const verified=authenticate();await audit(tx,v.operationId,v.action,fingerprint,c,v.reason,result,m.id,true,null,verified.keyFingerprint);
    await tx.$executeRaw`INSERT INTO "DeliveryZoneDelegationCeiling"("membershipId","tenantId","companyId","profileRevisions","warehouseIds","acceptedOperationId","baseAuthorizationVersion",enabled) VALUES(${m.id}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${v.profileRevisions}::text[],${v.warehouseIds}::uuid[],${v.operationId}::uuid,${result.baseAuthorizationVersion},${result.enabled}) ON CONFLICT("membershipId") DO UPDATE SET "profileRevisions"=EXCLUDED."profileRevisions","warehouseIds"=EXCLUDED."warehouseIds","acceptedOperationId"=EXCLUDED."acceptedOperationId","baseAuthorizationVersion"=EXCLUDED."baseAuthorizationVersion",enabled=EXCLUDED.enabled`;
    if(!result.enabled)await tx.$executeRaw`UPDATE "CompanyInvitation" SET state='cancelled' WHERE "inviterMembershipId"=${m.id}::uuid AND state='pending' AND "profileRevision"=ANY(${Object.keys(DELIVERY_ZONE_PROFILES)}::text[])`;
    // This supplement changes no membership role or scope. Fresh ceiling checks
    // authorize each invitation; advancing the shared membership version would
    // invalidate unrelated accepted linehaul delegation chains.
    return result;
  },options).finally(()=>clearIdentityAccessCacheForUser(hint.userId));
}
type WarehouseConnectionCeiling = { membershipId:string; tenantId:string; companyId:string; profileRevisions:string[]; warehouseIds:string[]; acceptedOperationId:string; baseAuthorizationVersion:number; enabled:boolean; result: {contract?:string;profileRevisions?:string[];warehouseIds?:string[]}; action:string };
async function connectionSchema(tx:Tx) {
  const rows=await tx.$queryRaw<{installed:boolean}[]>`SELECT to_regclass('"WarehouseConnectionDelegationCeiling"') IS NOT NULL AS installed`;
  return rows[0]?.installed===true;
}
async function loadWarehouseConnectionCeiling(tx:Tx,a:Authority) {
  if(!await connectionSchema(tx))return null;
  // authority() already holds the same membership row lock acquired by owner
  // ceiling changes. A second row lock here is unnecessary and would require
  // UPDATE authority on this deliberately SELECT-only runtime projection.
  return (await tx.$queryRaw<WarehouseConnectionCeiling[]>`SELECT c.*,j.result,j.action FROM "WarehouseConnectionDelegationCeiling" c JOIN "CompanyDelegationAction" j ON j."operationId"=c."acceptedOperationId" AND j."targetMembershipId"=c."membershipId" AND j."tenantId"=c."tenantId" AND j."companyId"=c."companyId" WHERE c."membershipId"=${a.membershipId}::uuid AND c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid AND j."operatorId"='cargopilot-bootstrap-owner'`)[0]??null;
}
function validWarehouseConnectionCeiling(c:WarehouseConnectionCeiling|null,a:Authority) {
  return c?.enabled&&c.baseAuthorizationVersion===a.authorizationVersion&&c.action==='operator-authorize'&&c.result.contract===CONNECTION_DELEGATION_REVISION&&JSON.stringify(c.result.profileRevisions)===JSON.stringify(c.profileRevisions)&&JSON.stringify(c.result.warehouseIds)===JSON.stringify(c.warehouseIds);
}
async function connectionCeilingProfiles(tx:Tx,a:Authority) {
  const c=await loadWarehouseConnectionCeiling(tx,a);
  return validWarehouseConnectionCeiling(c,a)?c!.profileRevisions.filter(isConnectionProfile):[];
}
async function connectionCeiling(tx:Tx,a:Authority,profile:ManagedProfile,ids:string[]) {
  const c=await loadWarehouseConnectionCeiling(tx,a);
  if(!validWarehouseConnectionCeiling(c,a)||!c!.profileRevisions.includes(profile)||!ids.length||ids.some(id=>!c!.warehouseIds.includes(id)||!a.warehouseIds.includes(id)))fail('CONNECTION_DELEGATION_CEILING_REQUIRED');
  await ownedWarehouses(tx,a.tenantId,ids);
}
const connectionOwnerSchema=z.object({operationId:operationIdSchema,membershipId:operationIdSchema,userId:operationIdSchema,tenantId:operationIdSchema,companyId:operationIdSchema,tenantMembershipId:operationIdSchema,
  action:z.enum(['operator-authorize','operator-revoke']),profileRevision:z.literal(CONNECTION_DELEGATION_REVISION),
  profileRevisions:z.array(connectionProfileSchema).min(1).max(3).transform(v=>[...new Set(v)].sort()),warehouseIds:warehouseIdsSchema.refine(v=>v.length>0),expectedAcceptanceId:operationIdSchema.nullable(),expectedBaseAuthorizationVersion:z.number().int().positive(),reason:reasonSchema}).strict();
export function normalizeWarehouseConnectionDelegationIntent(input:unknown){const intent=connectionOwnerSchema.parse(input);return{intent,fingerprint:delegationFingerprint('connection-ceiling',intent)};}
/** Owner invocation only. Existing registry/signature/expiry checks are mandatory; no HTTP signing endpoint. */
export async function authorizeWarehouseConnectionDelegation(db:PrismaClient,args:{intent:unknown;permit:unknown;signature:string}) {
  const {intent:v,fingerprint}=normalizeWarehouseConnectionDelegationIntent(args.intent);
  const authenticate=()=>authenticateControlledOperatorPermit(args.permit,args.signature,v.operationId,fingerprint,CONNECTION_DELEGATION_REVISION);
  authenticate();
  const hint=await db.companyMembership.findUnique({where:{id:v.membershipId},select:{userId:true}});if(!hint)fail('CONNECTION_DELEGATOR_UNAVAILABLE');
  return db.$transaction(async tx=>{
    await lockCredentialUser(tx,hint.userId);await operationLock(tx,v.operationId);
    const m=await member(tx,v.membershipId,true),c={id:m.userId,tenantId:m.tenantId!,companyId:m.companyId,tenantMembershipId:m.tenantMembershipId!,companyMembershipId:m.id};
    if(c.id!==v.userId||c.tenantId!==v.tenantId||c.companyId!==v.companyId||c.tenantMembershipId!==v.tenantMembershipId)fail('CONNECTION_OWNER_CONTEXT_CONFLICT');
    const a=await authority(tx,c,true);authenticate();

    if(!await connectionSchema(tx))fail('CONNECTION_DELEGATION_MIGRATION_REQUIRED',503);
    if(v.warehouseIds.some(id=>!a.warehouseIds.includes(id)))fail('CONNECTION_BASE_CEILING_EXCEEDED');
    await ownedWarehouses(tx,c.tenantId,v.warehouseIds);
    const retry=await previous(tx,v.operationId,v.action,fingerprint,c,true);if(retry)return retry;
    if(a.authorizationVersion!==v.expectedBaseAuthorizationVersion)fail("CONNECTION_BASE_AUTHORITY_CHANGED",409);
    const prior=(await tx.$queryRaw<{acceptedOperationId:string}[]>`SELECT "acceptedOperationId" FROM "WarehouseConnectionDelegationCeiling" WHERE "membershipId"=${m.id}::uuid FOR UPDATE`)[0];
    if((prior?.acceptedOperationId??null)!==v.expectedAcceptanceId)fail('CONNECTION_CEILING_CHANGED',409);
    const result={contract:CONNECTION_DELEGATION_REVISION,baseAuthorizationVersion:m.authorizationVersion,companyMembershipId:m.id,profileRevisions:v.profileRevisions,warehouseIds:v.warehouseIds,enabled:v.action==='operator-authorize'};
    const verified=authenticate();await audit(tx,v.operationId,v.action,fingerprint,c,v.reason,result,m.id,true,null,verified.keyFingerprint);
    await tx.$executeRaw`INSERT INTO "WarehouseConnectionDelegationCeiling"("membershipId","tenantId","companyId","profileRevisions","warehouseIds","acceptedOperationId","baseAuthorizationVersion",enabled) VALUES(${m.id}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${v.profileRevisions}::text[],${v.warehouseIds}::uuid[],${v.operationId}::uuid,${result.baseAuthorizationVersion},${result.enabled}) ON CONFLICT("membershipId") DO UPDATE SET "profileRevisions"=EXCLUDED."profileRevisions","warehouseIds"=EXCLUDED."warehouseIds","acceptedOperationId"=EXCLUDED."acceptedOperationId","baseAuthorizationVersion"=EXCLUDED."baseAuthorizationVersion",enabled=EXCLUDED.enabled`;
    if(!result.enabled)await tx.$executeRaw`UPDATE "CompanyInvitation" SET state='cancelled' WHERE "inviterMembershipId"=${m.id}::uuid AND state='pending' AND "profileRevision"=ANY(${Object.keys(CONNECTION_PROFILES)}::text[])`;
    // This supplement changes no membership role or scope. Fresh ceiling checks
    // authorize each invitation; advancing the shared membership version would
    // invalidate unrelated accepted linehaul delegation chains.
    return result;
  },options).finally(()=>clearIdentityAccessCacheForUser(hint.userId));
}
async function operationLock(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${"company-delegation:" + id},0))) AS held`;
}
async function previous(tx: Tx, id: string, action: string, fingerprint: string, c: Context | { tenantId: string; companyId: string }, operator = false) {
  const rows = await tx.$queryRaw<any[]>`SELECT * FROM "CompanyDelegationAction" WHERE "operationId"=${id}::uuid`;
  const p = rows[0];
  if (p && (p.action !== action || p.fingerprint !== fingerprint || p.tenantId !== c.tenantId || p.companyId !== c.companyId ||
    (operator ? p.operatorId !== "cargopilot-bootstrap-owner" : p.actorUserId !== (c as Context).id || p.actorMembershipId !== (c as Context).companyMembershipId)))
    fail("DELEGATION_OPERATION_CONFLICT", 409);
  return p?.result;
}
async function audit(tx: Tx, operationId: string, action: string, fingerprint: string,
  c: Context | { tenantId: string; companyId: string }, reason: string, result: object, targetId: string | null, operator = false, recipientUserId: string | null = null, operatorKeyFingerprint: string | null = null) {
  const actor = c as Context;
  await tx.$executeRaw`INSERT INTO "CompanyDelegationAction" ("operationId","tenantId","companyId",action,fingerprint,"actorUserId","actorMembershipId","operatorId","targetMembershipId",reason,result,"recipientUserId","operatorKeyFingerprint")
    VALUES (${operationId}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${action},${fingerprint},${operator ? null : actor.id}::uuid,
      ${operator ? null : actor.companyMembershipId}::uuid,${operator ? "cargopilot-bootstrap-owner" : null},${targetId}::uuid,${reason},${JSON.stringify(result)}::jsonb,${recipientUserId}::uuid,${operatorKeyFingerprint})`;
}
async function revokeContextSessions(tx: Tx, m: Awaited<ReturnType<typeof member>>) {
  await lockRefreshContext(tx, { userId: m.userId, tenantId: m.tenantId, tenantMembershipId: m.tenantMembershipId, companyMembershipId: m.id });
  await tx.userRefreshSession.updateMany({ where: { userId: m.userId, companyMembershipId: m.id, tenantId: m.tenantId, revokedAt: null }, data: { revokedAt: new Date() } });
  await tx.$executeRaw`UPDATE "CompanyMembership" SET "authorizationVersion"="authorizationVersion"+1 WHERE id=${m.id}::uuid`;
}
async function staticRole(tx: Tx, companyId: string, code: string, permissions: readonly string[]) {
  const catalog = await tx.permission.findMany({ where: { key: { in: [...permissions] } }, select: { id: true } });
  if (catalog.length !== permissions.length) fail("DELEGATION_CATALOG_INCOMPLETE");
  const role = await tx.role.upsert({ where: { companyId_code: { companyId, code } }, create: { companyId, code, name: code,
    rolePermissions: { create: catalog.map(p => ({ permissionId: p.id })) } }, update: {},
    include: { rolePermissions: { include: { permission: { select: { key: true } } } } } });
  if (role.isSystem || role.isOwnerRole || JSON.stringify(role.rolePermissions.map(p => p.permission.key).sort()) !== JSON.stringify([...permissions].sort())) fail("DELEGATION_ROLE_CONFLICT");
  return role;
}

const operatorSchema = z.object({ operationId: operationIdSchema, membershipId: operationIdSchema,
  action: z.enum(["operator-authorize", "operator-revoke"]), warehouseIds: warehouseIdsSchema,
  ceilingRevision: z.literal(DELEGATION_REVISION), profileRevision: z.literal(ONBOARDING_PROFILE_V2), reason: reasonSchema }).strict();
/** Internal owner mechanism only. No HTTP route, default registry or automatic signing. */
export async function authorizeCompanyDelegator(db: PrismaClient, args: { intent: unknown; permit: unknown; signature: string }) {
  const v = operatorSchema.parse(args.intent), fingerprint = delegationFingerprint("operator-authority", v);
  const authenticate = () => authenticateControlledOperatorPermit(args.permit, args.signature, v.operationId, fingerprint, ONBOARDING_PROFILE_V2);
  authenticate();
  const found = await db.companyMembership.findUnique({ where: { id: v.membershipId }, select: { userId: true } });
  if (!found) return fail("DELEGATION_MEMBERSHIP_UNAVAILABLE");
  return db.$transaction(async tx => {
    await lockCredentialUser(tx, found.userId); await operationLock(tx, v.operationId);
    const m = await member(tx, v.membershipId, true), c = { tenantId: m.tenantId!, companyId: m.companyId };
    authenticate(); await ownedWarehouses(tx, c.tenantId, v.warehouseIds);
    const old = await previous(tx, v.operationId, v.action, fingerprint, c, true);
    if (old) return old;
    if (v.action === "operator-authorize") {
      if (m.roles.some(r => r.role.isSystem || r.role.isOwnerRole || r.role.companyId !== m.companyId) ||
        !m.scopes.some(s => s.scopeType === "company" && s.scopeRefId === m.companyId)) fail("DELEGATION_TARGET_NOT_COMPANY_ADMIN");
      const role = await staticRole(tx, m.companyId, "company-delegator.v1", ["membership.invite", "membership.delegateOperational"]);
      await tx.membershipRole.upsert({ where: { membershipId_roleId: { membershipId: m.id, roleId: role.id } }, create: { membershipId: m.id, roleId: role.id }, update: {} });
      await tx.$executeRaw`INSERT INTO "CompanyDelegationAuthority" ("membershipId","userId","tenantId","companyId","tenantMembershipId","ceilingRevision","warehouseIds")
        VALUES (${m.id}::uuid,${m.userId}::uuid,${m.tenantId}::uuid,${m.companyId}::uuid,${m.tenantMembershipId}::uuid,${DELEGATION_REVISION},${v.warehouseIds}::uuid[])
        ON CONFLICT ("membershipId") DO UPDATE SET "warehouseIds"=EXCLUDED."warehouseIds",enabled=true`;
    } else {
      // Common order: membership -> authority -> invitation (also acceptance/cancellation).
      await tx.$queryRaw`SELECT "membershipId" FROM "CompanyDelegationAuthority" WHERE "membershipId"=${m.id}::uuid FOR UPDATE`;
      await tx.$executeRaw`UPDATE "CompanyDelegationAuthority" SET enabled=false WHERE "membershipId"=${m.id}::uuid`;
      await tx.$executeRaw`UPDATE "CompanyInvitation" SET state='cancelled' WHERE "inviterMembershipId"=${m.id}::uuid AND state='pending'`;
    }
    await revokeContextSessions(tx, m); const acceptedAuthority = authenticate();
    const result = { companyMembershipId: m.id, enabled: v.action === "operator-authorize", ceilingRevision: DELEGATION_REVISION };
    await audit(tx, v.operationId, v.action, fingerprint, c, v.reason, result, m.id, true, null, acceptedAuthority.keyFingerprint); return result;
  }, options).finally(() => clearIdentityAccessCacheForUser(found.userId));
}

const inviteSchema = z.object({ operationId: operationIdSchema, email: emailSchema,
  profileRevision: managedProfileSchema,
  warehouseIds: warehouseIdsSchema, reason: reasonSchema,approvalId:operationIdSchema.optional(),approvalContext:operationIdSchema.optional() }).strict();
export async function createCompanyInvitation(db: PrismaClient, actor: AppUser, input: unknown) {
  const c = context(actor), {approvalId,approvalContext,...v} = inviteSchema.parse(input);
  if (v.email === actor.email?.trim().toLowerCase()) fail("DELEGATION_SELF_CHANGE");
  const fingerprint = delegationFingerprint("invite", { ...c, ...v }), token = randomBytes(32).toString("base64url");
  return db.$transaction(async tx => {
    await lockManagerOperation(tx,c.companyMembershipId);
    await lockCredentialUser(tx, c.id); await operationLock(tx, v.operationId);
    const a = await authority(tx, c, true); await withinCeiling(tx, a, v.profileRevision, v.warehouseIds);
    if ((await member(tx, c.companyMembershipId)).user.email.toLowerCase() === v.email) fail("DELEGATION_SELF_CHANGE");
    const old = await previous(tx, v.operationId, "invite", fingerprint, c); if (old) return old; // Raw token never persisted/recovered.
    await approveManagerCommand(tx,c,'invite',v,{approvalId,approvalContext});
    const rows = await tx.$queryRaw<Array<{ id: string; expiresAt: Date }>>`INSERT INTO "CompanyInvitation" ("operationId","tenantId","companyId","inviterMembershipId",email,"profileRevision","warehouseIds",fingerprint,"tokenHash","expiresAt")
      VALUES (${v.operationId}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${c.companyMembershipId}::uuid,${v.email},${v.profileRevision},${v.warehouseIds}::uuid[],${fingerprint},${digest(token)},CURRENT_TIMESTAMP+interval '72 hours') RETURNING id,"expiresAt"`;
    const result = { invitationId: rows[0].id, expiresAt: rows[0].expiresAt.toISOString(), delivery: "token-returned-once" };
    await audit(tx, v.operationId, "invite", fingerprint, c, v.reason, result, null);
    return { ...result, token };
  }, options);
}

const acceptanceSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  operationId: operationIdSchema, name: z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/).optional(),
  password: z.string().min(12).max(72).optional() }).strict();
/** Existing identity requires current verified access claims, never an email selector. */
export async function acceptCompanyInvitation(db: PrismaClient, input: unknown, accessToken?: string) {
  const v = acceptanceSchema.parse(input);
  const { isBoundAccessSession } = await import("./access-session");
  let claims: unknown;
  if (accessToken !== undefined) {
    try { claims = jwt.verify(accessToken, process.env.JWT_SECRET!, { algorithms: ["HS256"] }); }
    catch { fail("INVITATION_IDENTITY_REQUIRED", 401); }
    if (!isBoundAccessSession(claims) || !await hasLiveAccessSession(claims)) fail("INVITATION_IDENTITY_REQUIRED", 401);
  }
  if (v.password && (v.password.trim().length < 12 || Buffer.byteLength(v.password, "utf8") > 72 || /[\u0000-\u001f\u007f]/.test(v.password))) fail("INVITATION_CREDENTIAL_INVALID", 400);
  const hash = v.password ? await bcrypt.hash(v.password, 12) : null;
  return db.$transaction(async tx => {
    await operationLock(tx, v.operationId);
    await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${"invitation-token:" + digest(v.token)},0))) AS held`;
    // Routing hint only. State must be reloaded after acquiring inviter authority.
    const hint = (await tx.$queryRaw<Invitation[]>`SELECT * FROM "CompanyInvitation" WHERE "tokenHash"=${digest(v.token)}`)[0];
    if (!hint) fail("INVITATION_UNAVAILABLE");
    await lockManagerOperation(tx,hint.inviterMembershipId);
    let inv = hint;
    await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${"tenant-onboarding-email:" + inv.email},0))) AS held`;
    let user = await tx.user.findFirst({ where: { email: { equals: inv.email, mode: "insensitive" } }, select: { id: true, email: true } });
    if (user) {
      if (!isBoundAccessSession(claims) || user.id !== claims.id || v.password !== undefined || v.name !== undefined) fail("INVITATION_IDENTITY_REQUIRED", 401);
      await lockCredentialUser(tx, user.id);
      // Serialize against refresh/logout, preserving valid predecessor access
      // claims whose recorded successor remains live. No uncommitted writes exist
      // yet: the shared authoritative reader observes the locked committed lineage.
      await lockRefreshContext(tx, { userId: claims.id, tenantId: claims.tenantId,
        tenantMembershipId: claims.tenantMembershipId, companyMembershipId: claims.companyMembershipId });
      if (!await hasLiveAccessSession(claims)) fail("INVITATION_IDENTITY_REQUIRED", 401);
      agrees(await member(tx, claims.companyMembershipId), { id: claims.id, tenantId: claims.tenantId, companyId: claims.companyId, tenantMembershipId: claims.tenantMembershipId, companyMembershipId: claims.companyMembershipId });
    } else if (claims !== undefined || !hash || !v.name) fail("INVITATION_NEW_CREDENTIAL_REQUIRED", 400);
    const inviter = await member(tx, inv.inviterMembershipId), c: Context = { id: inviter.userId, tenantId: inviter.tenantId!, companyId: inviter.companyId, tenantMembershipId: inviter.tenantMembershipId!, companyMembershipId: inviter.id };
    const a = await authority(tx, c, true);
    const locked = (await tx.$queryRaw<Invitation[]>`SELECT * FROM "CompanyInvitation" WHERE id=${hint.id}::uuid AND "tokenHash"=${digest(v.token)} FOR UPDATE`)[0];
    if (!locked || locked.email !== hint.email || locked.inviterMembershipId !== hint.inviterMembershipId) fail("INVITATION_CONTEXT_CONFLICT");
    inv = locked;
    if(a.managerAppointmentId&&((inv as Invitation&{managerAppointmentId?:string;managerAppointmentVersion?:number}).managerAppointmentId!==a.managerAppointmentId||
      (inv as Invitation&{managerAppointmentVersion?:number}).managerAppointmentVersion!==a.managerAppointmentVersion))fail('INVITATION_PARENT_CHANGED');
    if (inv.tenantId !== c.tenantId || inv.companyId !== c.companyId) fail("INVITATION_CONTEXT_CONFLICT");
    await withinCeiling(tx, a, inv.profileRevision, inv.warehouseIds);
    if (user?.id === inviter.userId) fail("DELEGATION_SELF_CHANGE");
    const fingerprint = delegationFingerprint("accept", { invitationId: inv.id, operationId: v.operationId });
    if (inv.state === "accepted") {
      const old = await previous(tx, v.operationId, "accept", fingerprint, c);
      if (!old || !user || inv.acceptedMembershipId !== old.companyMembershipId) fail("INVITATION_ALREADY_USED", 409);
      const m = await member(tx, old.companyMembershipId); if (m.userId !== user.id) fail("INVITATION_IDENTITY_REQUIRED", 401);
      return old;
    }
    if (inv.state !== "pending" || inv.expiresAt.getTime() <= Date.now()) fail("INVITATION_UNAVAILABLE");
    if (await previous(tx, v.operationId, "accept", fingerprint, c)) fail("INVITATION_OPERATION_CONFLICT", 409);
    if (!user) user = await tx.user.create({ data: { email: inv.email, name: v.name!, password: hash! }, select: { id: true, email: true } });
    if (await tx.companyMembership.findUnique({ where: { userId_companyId: { userId: user.id, companyId: c.companyId } }, select: { id: true } })) fail("INVITATION_EXISTING_MEMBERSHIP", 409);
    const tm = await tx.tenantMembership.upsert({ where: { tenantId_userId: { tenantId: c.tenantId, userId: user.id } }, create: { tenantId: c.tenantId, userId: user.id }, update: {} });
    if (tm.status !== "active") fail("INVITATION_TENANT_MEMBERSHIP_UNAVAILABLE");
    const m = await tx.companyMembership.create({ data: { tenantId: c.tenantId, companyId: c.companyId, userId: user.id, tenantMembershipId: tm.id } });
    await bindManagerInvitation(tx,c.companyMembershipId);
    await applyProfile(tx, m.id, inv.profileRevision, inv.warehouseIds, { creating: true });
    const changed = await tx.$executeRaw`UPDATE "CompanyInvitation" SET state='accepted',"acceptedMembershipId"=${m.id}::uuid WHERE id=${inv.id}::uuid AND state='pending'`;
    if (changed !== 1) fail("INVITATION_STATE_CONFLICT", 409);
    const result = { companyMembershipId: m.id, tenantId: c.tenantId, companyId: c.companyId, tenantMembershipId: tm.id, userId: user.id };
    await audit(tx, v.operationId, "accept", fingerprint, c, "Recipient accepted approved invitation", result, m.id, false, user.id);
    return result;
  }, options);
}

export async function cancelCompanyInvitation(db: PrismaClient, actor: AppUser, input: unknown) {
  const c = context(actor), {approvalId,approvalContext,...v} = z.object({ operationId: operationIdSchema, invitationId: operationIdSchema, reason: reasonSchema,approvalId:operationIdSchema.optional(),approvalContext:operationIdSchema.optional() }).strict().parse(input);
  const fingerprint = delegationFingerprint("cancel", { ...c, ...v });
  return db.$transaction(async tx => {
    await lockManagerOperation(tx,c.companyMembershipId);
    await lockCredentialUser(tx, c.id); await operationLock(tx, v.operationId); await authority(tx, c, true);
    const inv = (await tx.$queryRaw<Invitation[]>`SELECT * FROM "CompanyInvitation" WHERE id=${v.invitationId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "inviterMembershipId"=${c.companyMembershipId}::uuid FOR UPDATE`)[0];
    if (!inv) fail("INVITATION_UNAVAILABLE");
    const old = await previous(tx, v.operationId, "cancel", fingerprint, c); if (old) return old;
    if (inv.state !== "pending") fail("INVITATION_STATE_CONFLICT", 409);
    await approveManagerCommand(tx,c,'cancel',v,{approvalId,approvalContext});
    await tx.$executeRaw`UPDATE "CompanyInvitation" SET state='cancelled' WHERE id=${inv.id}::uuid`;
    const result = { invitationId: inv.id, state: "cancelled" };
    await audit(tx, v.operationId, "cancel", fingerprint, c, v.reason, result, null); return result;
  }, options);
}

async function applyProfile(tx: Tx, membershipId: string, profile: ManagedProfile, warehouseIds: string[], mode: { creating: true } | { authority: Authority }) {
  const creating = "creating" in mode;
  const m = await member(tx, membershipId, true);
  const current = (await tx.$queryRaw<any[]>`SELECT * FROM "CompanyOperationalGrant" WHERE "membershipId"=${m.id}::uuid FOR UPDATE`)[0];
  if ((!creating && !current) || (creating && (current || m.roles.length || m.scopes.length)) ||
    m.roles.some(r => r.roleId !== current?.roleId)) fail("DELEGATION_UNMANAGED_TARGET");
  if (current) assertManagedScopes(m, current);
  // Replacements remove the existing managed access, so authority must cover
  // that access as well as the requested profile. Disabled grants have no scopes.
  if (current?.enabled && "authority" in mode) await withinCeiling(tx, mode.authority, current.profileRevision as ManagedProfile, current.warehouseIds);
  await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${"operational-role:" + m.companyId + ":" + profile},0))) AS held`;
  const role = await staticRole(tx, m.companyId, profile, managedProfiles[profile]);
  await tx.membershipRole.deleteMany({ where: { membershipId: m.id } });
  await tx.membershipScope.deleteMany({ where: { membershipId: m.id } });
  await tx.membershipRole.create({ data: { membershipId: m.id, roleId: role.id } });
  await tx.membershipScope.createMany({ data: warehouseIds.length ? warehouseIds.map(id => ({ membershipId: m.id, scopeType: "warehouse" as const, scopeRefId: id })) : [{ membershipId: m.id, scopeType: "company", scopeRefId: m.companyId }] });
  await tx.$executeRaw`INSERT INTO "CompanyOperationalGrant" ("membershipId","userId","tenantId","companyId","tenantMembershipId","profileRevision","warehouseIds","roleId") VALUES (${m.id}::uuid,${m.userId}::uuid,${m.tenantId}::uuid,${m.companyId}::uuid,${m.tenantMembershipId}::uuid,${profile},${warehouseIds}::uuid[],${role.id}::uuid)
    ON CONFLICT ("membershipId") DO UPDATE SET "profileRevision"=EXCLUDED."profileRevision","warehouseIds"=EXCLUDED."warehouseIds","roleId"=EXCLUDED."roleId",enabled=true`;
  await revokeContextSessions(tx, m);
}
function assertManagedScopes(m: Awaited<ReturnType<typeof member>>, grant: { enabled: boolean; warehouseIds: string[] }) {
  const expected = !grant.enabled ? [] : grant.warehouseIds.length
    ? grant.warehouseIds.map(id => `warehouse:${id}`).sort() : [`company:${m.companyId}`];
  const actual = m.scopes.map(s => `${s.scopeType}:${s.scopeRefId}`).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail("DELEGATION_UNMANAGED_SCOPES");
}
// Shared server membership primitives confer no delegation authority.
export const companyMembershipPrimitives = Object.freeze({ context, member, keys, agrees, operationLock, revokeContextSessions, staticRole });
const mutationSchema = z.object({ operationId: operationIdSchema, membershipId: operationIdSchema,
  action: z.enum(["grant", "revoke"]), profileRevision: managedProfileSchema, warehouseIds: warehouseIdsSchema, reason: reasonSchema,
  expectedAuthorizationVersion: z.number().int().positive().optional(),approvalId:operationIdSchema.optional(),approvalContext:operationIdSchema.optional() }).strict();

const discoveryQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(512).optional(), invitationId: operationIdSchema.optional() }).strict();
function discoveryPage(input: unknown, c: Context, kind: string) {
  const v = discoveryQuery.parse(input);
  let after: string | undefined;
  if (v.cursor) {
    try {
      const cursor = z.object({ tenantId: operationIdSchema, companyId: operationIdSchema,
        membershipId: operationIdSchema, kind: z.literal(kind), after: operationIdSchema }).strict()
        .parse(JSON.parse(Buffer.from(v.cursor, "base64url").toString("utf8")));
      if (cursor.tenantId !== c.tenantId || cursor.companyId !== c.companyId || cursor.membershipId !== c.companyMembershipId)
        fail("DELEGATION_CURSOR_REJECTED", 400);
      after = cursor.after;
    } catch { fail("DELEGATION_CURSOR_REJECTED", 400); }
  }
  if (kind !== "invitations" && v.invitationId) fail("DELEGATION_REQUEST_REJECTED", 400);
  const next = (id: string) => Buffer.from(JSON.stringify({ tenantId: c.tenantId, companyId: c.companyId,
    membershipId: c.companyMembershipId, kind, after: id })).toString("base64url");
  return { ...v, after, next };
}
/** Read transactions reuse the accepted mutation authority. No receipt/audit/session writes. */
export async function readOperationalDelegation(db: PrismaClient, actor: AppUser) {
  const c = context(actor);
  return db.$transaction(async tx => {
    const a = await authority(tx, c);
    return { ceilingRevision: a.ceilingRevision, companyMembershipId: c.companyMembershipId,
      stepUpRequired:!!a.managerAppointmentId,profiles: (a.acceptedProfiles??[...Object.keys(OPERATIONAL_PROFILES),...await incidentCeilingProfiles(tx,a),...await deliveryZoneCeilingProfiles(tx,a),...await connectionCeilingProfiles(tx,a)]).map(revision => ({ revision,
        scopeKind: ["operational-warehouse.v1","linehaul-warehouse-member.v1"].includes(revision) || isIncidentProfile(revision) || isDeliveryZoneProfile(revision) || isConnectionProfile(revision) ? "warehouse" : "company" })),
      canInvite: keys(await member(tx, c.companyMembershipId)).includes("membership.invite") };
  }, options);
}
export async function listOperationalWarehouses(db: PrismaClient, actor: AppUser, input: unknown) {
  const c = context(actor), p = discoveryPage(input, c, "warehouses");
  return db.$transaction(async tx => {
    const a = await authority(tx, c);
    const rows = await tx.warehouse.findMany({ where: { tenantId: c.tenantId,
      id: { in: a.warehouseIds, ...(p.after ? { gt: p.after } : {}) } },
      select: { id: true, name: true, location: true, type: true }, orderBy: { id: "asc" }, take: p.limit + 1 });
    return { items: rows.slice(0, p.limit), nextCursor: rows.length > p.limit ? p.next(rows[p.limit - 1].id) : null };
  }, options);
}
export async function listCompanyInvitations(db: PrismaClient, actor: AppUser, input: unknown) {
  const c = context(actor), p = discoveryPage(input, c, "invitations");
  return db.$transaction(async tx => {
    await authority(tx, c, true);
    const rows = await tx.companyInvitation.findMany({ where: { tenantId: c.tenantId, companyId: c.companyId,
      inviterMembershipId: c.companyMembershipId, id: { ...(p.after ? { gt: p.after } : {}), ...(p.invitationId ? { equals: p.invitationId } : {}) } },
      select: { id: true, operationId: true, email: true, profileRevision: true, warehouseIds: true,
        state: true, expiresAt: true, createdAt: true, acceptedMembershipId: true }, orderBy: { id: "asc" }, take: p.limit + 1 });
    const now = Date.now();
    return { items: rows.slice(0, p.limit).map(r => ({ id:r.id,operationId:r.operationId,email:r.email,
      profileRevision:r.profileRevision,warehouseIds:r.warehouseIds,expiresAt:r.expiresAt,createdAt:r.createdAt,
      acceptedMembershipId:r.acceptedMembershipId,
      state: r.state === "pending" && r.expiresAt.getTime() <= now ? "expired" : r.state })),
      nextCursor: rows.length > p.limit ? p.next(rows[p.limit - 1].id) : null };
  }, options);
}
export async function listOperationalGrants(db: PrismaClient, actor: AppUser, input: unknown) {
  const c = context(actor), p = discoveryPage(input, c, "grants");
  return db.$transaction(async tx => {
    const a = await authority(tx, c);
    const rows = await tx.companyOperationalGrant.findMany({ where: { tenantId: c.tenantId, companyId: c.companyId,
      userId: { not: c.id }, ...(p.after ? { membershipId: { gt: p.after } } : {}) },
      select: { membershipId: true, userId: true, tenantId: true, companyId: true, tenantMembershipId: true,
        profileRevision: true, warehouseIds: true, roleId: true, enabled: true, member: { select: { user: { select: { name: true } } } } }, orderBy: { membershipId: "asc" }, take: p.limit + 1 });
    const items = [];
    // Scan at most one bounded candidate page. Empty pages may still have a cursor.
    for (const g of rows.slice(0, p.limit)) {
      try {
        const m = await member(tx, g.membershipId);
        if (m.userId !== g.userId || m.tenantId !== c.tenantId || m.companyId !== c.companyId ||
          m.tenantMembershipId !== g.tenantMembershipId || m.roles.some(r => r.roleId !== g.roleId) ||
          (await tx.companyDelegationAuthority.findUnique({ where: { membershipId: m.id }, select: { membershipId: true } }))) continue;
        assertManagedScopes(m, g);
        if (g.enabled) await withinCeiling(tx, a, g.profileRevision as ManagedProfile, g.warehouseIds);
        else if (!(g.profileRevision in managedProfiles) || g.warehouseIds.some(id => !a.warehouseIds.includes(id))) continue;
        if(!await managerOwnsTarget(tx,c.companyMembershipId,m.id))continue;
        items.push({ membershipId: m.id, name: g.member.user.name, email: m.user.email,
          profileRevision: g.profileRevision, warehouseIds: g.warehouseIds, enabled: g.enabled, managed: true });
      } catch (error) {
        if ((error as {statusCode?: number}).statusCode !== 403) throw error;
      }
    }
    return { items, nextCursor: rows.length > p.limit ? p.next(rows[p.limit - 1].membershipId) : null };
  }, options);
}
export async function mutateCompanyOperationalGrant(db: PrismaClient, actor: AppUser, input: unknown) {
  const c = context(actor), {approvalId,approvalContext,...v} = mutationSchema.parse(input);
  const target = await db.companyMembership.findUnique({ where: { id: v.membershipId }, select: { userId: true } });
  if (!target || target.userId === c.id) fail("DELEGATION_TARGET_REJECTED");
  const fingerprint = delegationFingerprint(v.action, { ...c, ...v });
  return db.$transaction(async tx => {
    await lockManagerOperation(tx,c.companyMembershipId);
    for (const id of [c.id, target.userId].sort()) await lockCredentialUser(tx, id);
    await operationLock(tx, v.operationId); const a = await authority(tx, c);
    await withinCeiling(tx, a, v.profileRevision, v.warehouseIds);
    const m = await member(tx, v.membershipId, true);
    if (m.tenantId !== c.tenantId || m.companyId !== c.companyId) fail("DELEGATION_FOREIGN_TARGET");
    if ((await tx.$queryRaw<any[]>`SELECT 1 FROM "CompanyDelegationAuthority" WHERE "membershipId"=${m.id}::uuid`).length) fail("DELEGATION_TARGET_IS_DELEGATOR");
    const old = await previous(tx, v.operationId, v.action, fingerprint, c); if (old) return old;
    if(!await managerOwnsTarget(tx,c.companyMembershipId,m.id))fail('DELEGATION_OTHER_MANAGER_TARGET');
    if (v.expectedAuthorizationVersion !== undefined && m.authorizationVersion !== v.expectedAuthorizationVersion)
      fail('DELEGATION_TARGET_CHANGED',409);
    if (v.action === "grant" && isIncidentProfile(v.profileRevision)) fail("INCIDENT_INVITATION_ACCEPTANCE_REQUIRED",409);
    if (v.action === "grant" && isDeliveryZoneProfile(v.profileRevision)) fail("DELIVERY_ZONE_INVITATION_ACCEPTANCE_REQUIRED",409);
    if (v.action === "grant" && isConnectionProfile(v.profileRevision)) fail("CONNECTION_INVITATION_ACCEPTANCE_REQUIRED",409);
    await approveManagerCommand(tx,c,'grant',v,{approvalId,approvalContext});
    if (v.action === "grant") await applyProfile(tx, m.id, v.profileRevision, v.warehouseIds, { authority: a });
    else {
      const grant = (await tx.$queryRaw<any[]>`SELECT * FROM "CompanyOperationalGrant" WHERE "membershipId"=${m.id}::uuid FOR UPDATE`)[0];
      if (!grant || grant.profileRevision !== v.profileRevision || JSON.stringify([...grant.warehouseIds].sort()) !== JSON.stringify(v.warehouseIds) || m.roles.some(r => r.roleId !== grant.roleId)) fail("DELEGATION_TARGET_CONFLICT");
      assertManagedScopes(m, grant);
      await tx.membershipRole.deleteMany({ where: { membershipId: m.id, roleId: grant.roleId } });
      await tx.membershipScope.deleteMany({ where: { membershipId: m.id } });
      await tx.$executeRaw`UPDATE "CompanyOperationalGrant" SET enabled=false WHERE "membershipId"=${m.id}::uuid`;
      await revokeContextSessions(tx, m);
    }
    const result = { companyMembershipId: m.id, action: v.action, profileRevision: v.profileRevision };
    await audit(tx, v.operationId, v.action, fingerprint, c, v.reason, result, m.id); return result;
  }, options).finally(() => clearIdentityAccessCacheForUser(target.userId));
}

// Read adapters reuse these exact guards; they confer no additional mutation authority.
export const operationalReadGuards = { authority, withinCeiling, assertManagedScopes, managedProfiles, incidentCeilingProfiles, deliveryZoneCeilingProfiles, connectionCeilingProfiles };
