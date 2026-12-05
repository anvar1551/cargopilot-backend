import {Prisma} from '@prisma/client';
import {createHash} from 'node:crypto';
import {actionFingerprint,type SecurityAction} from './security/actions';
type DB=Pick<Prisma.TransactionClient,'$queryRaw'|'$executeRaw'>;
type Manager={managed:boolean;live?:boolean;id?:string;version?:number;profiles?:string[];warehouseIds?:string[]};
const fail=(code:string):never=>{throw Object.assign(Error(code),{code,statusCode:403});};
export async function managerSchema(db:DB){return (await db.$queryRaw<{present:boolean}[]>`SELECT to_regprocedure('company_control.manager_context(uuid)') IS NOT NULL AS present`)[0]?.present===true;}
export async function managerAuthority(db:DB,membership:string):Promise<Manager|null>{
 if(!await managerSchema(db))return null;
 const row=(await db.$queryRaw<{value:Manager}[]>`SELECT company_control.manager_context(${membership}::uuid) AS value`)[0]?.value;
 if(!row||typeof row.managed!=='boolean')return fail('DELEGATION_MANAGER_STATE_UNAVAILABLE');
 if(!row.managed)return null;if(!row.live||!row.id||!row.version||!row.profiles||!row.warehouseIds)return fail('DELEGATION_MANAGER_AUTHORITY_REVOKED');return row;
}
export async function lockManagerOperation(db:DB,membership:string){if(await managerSchema(db))await db.$queryRaw`SELECT company_control.lock_manager(${membership}::uuid)::text`;}
export async function managerAdmits(db:DB,membership:string){if(!await managerSchema(db))return true;
 return (await db.$queryRaw<{valid:boolean}[]>`SELECT company_control.manager_admits(${membership}::uuid) AS valid`)[0]?.valid===true;
}
export async function managerOwnsTarget(db:DB,manager:string,target:string){if(!await managerAuthority(db,manager))return true;
 return (await db.$queryRaw<{valid:boolean}[]>`SELECT company_control.manager_target(${manager}::uuid,${target}::uuid) AS valid`)[0]?.valid===true;
}
export const employeeCommandFingerprint=(kind:string,v:Record<string,unknown>)=>createHash('sha256').update(JSON.stringify(['manager.employee.v1',kind,v.operationId,v.email??null,v.membershipId??null,v.invitationId??null,v.action??null,v.profileRevision??null,
 Array.isArray(v.warehouseIds)?[...v.warehouseIds].sort():[],v.reason??null,v.expectedAuthorizationVersion??null])).digest('hex');
export async function approveManagerCommand(db:DB,c:{id:string;companyMembershipId:string},kind:string,v:Record<string,unknown>,proof?:{approvalId?:string;approvalContext?:string}){
 const a=await managerAuthority(db,c.companyMembershipId);if(!a)return;
 if(!proof?.approvalId||!proof.approvalContext)fail('DELEGATION_STEP_UP_REQUIRED');
 const state=(await db.$queryRaw<{security_version:number}[]>`SELECT security_version FROM identity_security.user_state WHERE user_id=${c.id}::uuid`)[0];
 if(!state)fail('DELEGATION_MANAGER_STATE_UNAVAILABLE');
 const action:SecurityAction={kind:'business.delegate',operationId:String(v.operationId),expectedVersion:state.security_version,targetId:employeeCommandFingerprint(kind,v)};
 const rows=await db.$queryRaw<{id:string}[]>(Prisma.sql`UPDATE identity_security.approval p SET consumed_at=clock_timestamp()
  FROM identity_security.session s,identity_security.user_state u WHERE p.id=${proof!.approvalId}::uuid AND p.session_id=s.id AND s.id=${proof!.approvalContext}::uuid
   AND p.user_id=${c.id}::uuid AND s.user_id=p.user_id AND u.user_id=p.user_id AND p.version=u.security_version AND s.version=u.security_version
   AND s.stage='identity' AND s.mfa_at IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.selected_membership=${c.companyMembershipId}::uuid
   AND s.business_session_id IS NOT NULL AND EXISTS(SELECT 1 FROM public."UserRefreshSession" r WHERE r.id=s.business_session_id AND r."userId"=s.user_id AND r."companyMembershipId"=s.selected_membership AND r."revokedAt" IS NULL AND r."expiresAt">clock_timestamp())
   AND p.purpose='security.manage.v1' AND p.fingerprint=${actionFingerprint(action)} AND p.consumed_at IS NULL AND p.expires_at>clock_timestamp() RETURNING p.id`);
 if(rows.length!==1)fail('DELEGATION_STEP_UP_REJECTED');
 await db.$queryRaw`SELECT set_config('cargopilot.manager_appointment',${a.id!},true)`;
}
export async function bindManagerInvitation(db:DB,membership:string){const a=await managerAuthority(db,membership);if(a)await db.$queryRaw`SELECT set_config('cargopilot.manager_appointment',${a.id!},true)`;}
