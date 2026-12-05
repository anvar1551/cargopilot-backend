import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {PoolClient} from 'pg';
import {generateAuthenticationOptions} from '@simplewebauthn/server';
import {PrivilegedMaintenanceService} from './maintenance';
import type {ControlContext} from './service';
import {Denied,digest,type Session} from '../security/service';
export const managerProfiles=['operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1'] as const;
const uuid=z.uuid(),ids=z.array(uuid).max(20).transform(v=>[...new Set(v)].sort());
export const managerAction=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('manager.appoint'),operationId:uuid,companyId:uuid,email:z.email().max(254).transform(v=>v.trim().toLowerCase()),
  profiles:z.array(z.enum(managerProfiles)).min(1).max(3).transform(v=>[...new Set(v)].sort()),warehouseIds:ids,reason:z.string().trim().min(8).max(500)}).strict(),
 z.object({kind:z.literal('manager.accept'),operationId:uuid,companyId:uuid,appointmentId:uuid,expectedVersion:z.number().int().positive()}).strict(),
 z.object({kind:z.literal('manager.revoke'),operationId:uuid,companyId:uuid,appointmentId:uuid,expectedVersion:z.number().int().positive(),reason:z.string().trim().min(8).max(500)}).strict()
]);
type Action=z.infer<typeof managerAction>;
export const managerFingerprint=(action:Action)=>digest(JSON.stringify(['company.manager.v1',action]));
export class ManagerDelegationService extends PrivilegedMaintenanceService {
 private enabled(){if(process.env.CARGOPILOT_MANAGER_DELEGATION_ENABLED!=='true'||process.env.CARGOPILOT_CONTROL_DELIVERY!=='isolated-sink')throw new Denied('manager_delegation_unavailable',503);}
 private async lockCompany(db:PoolClient,company:string){await db.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-delegation:'||$1::text,0))",[company]);}
 private async owner(db:PoolClient,s:Session,company:string){this.requireIdentity(s);const c=await this.context(db,s);
  if(c.realm!=='owner'||c.binding!==company)throw new Denied('owner_company_required');
  const row=(await db.query(`SELECT o.tenant_id,c.name FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id
   JOIN public."Tenant" t ON t.id=o.tenant_id JOIN identity_security.user_state u ON u.user_id=o.user_id
   JOIN company_control.installation i ON i.singleton AND i.completed_at IS NOT NULL
   WHERE o.company_id=$1 AND o.user_id=$2 AND c.owner_id=o.user_id AND c.state='active' AND t.status='active'
    AND u.required_mfa AND u.maintenance_state='clear' AND i.environment=$3 AND i.origin=$4 AND i.rp=$5`,[company,s.user_id,process.env.CARGOPILOT_CONTROL_ENVIRONMENT,this.config.origin,this.config.rp])).rows[0];
  if(!row)throw new Denied('owner_authority_required');return row;
 }
 protected override async managerBinding(db:PoolClient,realm:string,user:string,email:string,authorization?:string){this.enabled();
  const rows=(await db.query(`SELECT a.* FROM company_control.manager_appointment a WHERE a.recipient_user=$1 AND a.recipient_email=$2
   AND (($3='manager_invitation' AND a.token_digest=$4 AND a.state='pending' AND a.expires_at>clock_timestamp())
    OR ($3='manager' AND a.state='accepted' AND ($5::uuid IS NULL OR a.id=$5))) ORDER BY a.id LIMIT 2`,[user,email,realm,digest(authorization??''),realm==='manager'&&authorization?uuid.parse(authorization):null])).rows;
  if(rows.length!==1)throw new Denied('manager_context_required');return rows[0].id;
 }
 protected override async managerContext(db:PoolClient,s:Session,c:ControlContext){
  const a=(await db.query('SELECT * FROM company_control.manager_appointment WHERE id=$1 AND recipient_user=$2 AND recipient_email=$3',[c.binding,s.user_id,s.email])).rows[0];
  if(!a)throw new Denied('manager_context_required');
  if(c.realm==='manager_invitation'){
   if(a.state!=='pending'||+a.expires_at<=Date.now()||!(await db.query(`SELECT 1 FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id JOIN identity_security.user_state u ON u.user_id=o.user_id
    WHERE o.company_id=$1 AND o.user_id=$2 AND c.state='active' AND u.security_version=$3 AND u.required_mfa AND u.maintenance_state='clear'`,[a.company_id,a.owner_user,a.owner_security_version])).rowCount)throw new Denied('manager_invitation_unavailable');
  }else if(!(await db.query("SELECT (company_control.manager_context($1)->>'live')::boolean AS live",[a.membership_id])).rows[0]?.live)throw new Denied('manager_authority_unavailable');
 }
 async managerInventory(token:string,cursor?:string){this.enabled();return this.tx(async db=>{const s=await this.session(db,token),c=await this.context(db,s);
  if(c.realm==='manager_invitation'||c.realm==='manager'){
   const a=(await db.query(`SELECT a.id,a.company_id,a.version,a.state,a.profiles,a.warehouse_ids,a.expires_at,c.name,a.membership_id,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',w.id,'name',w.name)),'[]') FROM public."Warehouse" w WHERE w.id=ANY(a.warehouse_ids) AND w."tenantId"=a.tenant_id) AS warehouses
    FROM company_control.manager_appointment a JOIN company_control.company c ON c.id=a.company_id WHERE a.id=$1 AND a.recipient_user=$2`,[c.binding,s.user_id])).rows[0];return {appointment:a,businessAccess:false};
  }
  if(c.realm!=='owner'||!c.binding)throw new Denied('owner_company_required');const owned=await this.owner(db,s,c.binding);
  const rows=(await db.query(`SELECT a.id,a.recipient_email,u.name,a.version,a.state,a.profiles,a.warehouse_ids,a.expires_at,a.membership_id,
   CASE WHEN a.membership_id IS NULL THEN NULL ELSE company_control.manager_context(a.membership_id)->>'live' END AS live
   FROM company_control.manager_appointment a JOIN public."User" u ON u.id=a.recipient_user
   WHERE a.company_id=$1 AND a.owner_user=$2 AND ($3::uuid IS NULL OR a.id>$3) ORDER BY a.id LIMIT 21`,[c.binding,s.user_id,cursor?uuid.parse(cursor):null])).rows;
  const warehouses=(await db.query('SELECT id,name FROM public."Warehouse" WHERE "tenantId"=$1 ORDER BY id LIMIT 51',[owned.tenant_id])).rows;
  return {companyId:c.binding,name:owned.name,profiles:managerProfiles,warehouses:warehouses.slice(0,50),warehouseInventoryTruncated:warehouses.length>50,
   items:rows.slice(0,20),nextCursor:rows.length>20?rows[19].id:null,businessAccess:false};
 });}
 private async validate(db:PoolClient,s:Session,a:Action){
  if(a.kind==='manager.accept'){
   this.requireIdentity(s);const ctx=await this.context(db,s);if(ctx.realm!=='manager_invitation'||ctx.binding!==a.appointmentId)throw new Denied('manager_recipient_required');
   const row=(await db.query('SELECT * FROM company_control.manager_appointment WHERE id=$1 AND company_id=$2 AND recipient_user=$3',[a.appointmentId,a.companyId,s.user_id])).rows[0];
   if(!row||row.version!==a.expectedVersion||row.state!=='pending'||row.recipient_email!==s.email||+row.expires_at<=Date.now())throw new Denied('manager_version',409);
   if(!s.methods.includes('webauthn')||+s.primary_at+300000<=Date.now())throw new Denied('fresh_mfa_required');return row;
  }
  const owned=await this.owner(db,s,a.companyId);
  if(a.kind==='manager.revoke'){
   const row=(await db.query('SELECT * FROM company_control.manager_appointment WHERE id=$1 AND company_id=$2 AND owner_user=$3',[a.appointmentId,a.companyId,s.user_id])).rows[0];
   if(!row||row.version!==a.expectedVersion||!['pending','accepted'].includes(row.state))throw new Denied('manager_version',409);return row;
  }
  if(a.profiles.includes('operational-warehouse.v1')&&!a.warehouseIds.length||!a.profiles.includes('operational-warehouse.v1')&&a.warehouseIds.length)throw new Denied('manager_exact_scope_required');
  if(a.warehouseIds.length&&(await db.query('SELECT id FROM public."Warehouse" WHERE id=ANY($1::uuid[]) AND "tenantId"=$2',[a.warehouseIds,owned.tenant_id])).rowCount!==a.warehouseIds.length)throw new Denied('manager_foreign_scope');
  const people=(await db.query('SELECT id,email FROM public."User" WHERE lower(email)=$1 LIMIT 2',[a.email])).rows;
  if(people.length!==1||people[0].id===s.user_id||(await db.query('SELECT 1 FROM company_control.operator WHERE user_id=$1 AND revoked_at IS NULL',[people[0].id])).rowCount)throw new Denied('manager_existing_recipient_required');
  if((await db.query("SELECT 1 FROM company_control.manager_appointment WHERE company_id=$1 AND recipient_user=$2 AND state IN('pending','accepted')",[a.companyId,people[0].id])).rowCount)throw new Denied('manager_appointment_exists',409);
  return {tenant_id:owned.tenant_id,recipient_user:people[0].id};
 }
 async managerOptions(token:string,input:unknown){this.enabled();const a=managerAction.parse(input);return this.tx(async db=>{
  const s=await this.session(db,token);await this.validate(db,s,a);
  const keys=(await db.query('SELECT id,transports FROM identity_security.authenticator WHERE user_id=$1 AND enabled AND rp=$2',[s.user_id,this.config.rp])).rows;
  const options=await generateAuthenticationOptions({rpID:this.config.rp,userVerification:'required',allowCredentials:keys.map(k=>({id:k.id,transports:k.transports}))});
  return {options,ceremonyId:await this.prepare(db,s,'security.manage.v1',options.challenge,{fingerprint:managerFingerprint(a)})};
 });}
 async managerCommand(token:string,input:unknown,approval:string){this.enabled();const a=managerAction.parse(input),fp=managerFingerprint(a);return this.tx(async db=>{
  const s=await this.session(db,token);await this.lockCompany(db,a.companyId);
  const prior=(await db.query('SELECT * FROM company_control.receipt WHERE operation_id=$1',[a.operationId])).rows[0];
  if(prior){if(prior.user_id!==s.user_id||prior.fingerprint!==fp)throw new Denied('operation_conflict',409);return {...prior.result,replayed:true};}
  const row=await this.validate(db,s,a);
  const consumed=await db.query(`UPDATE company_control.approval SET consumed_at=clock_timestamp() WHERE id=$1 AND user_id=$2 AND session_id=$3 AND version=$4 AND fingerprint=$5 AND consumed_at IS NULL AND expires_at>clock_timestamp()
   AND EXISTS(SELECT 1 FROM identity_security.authenticator k WHERE k.id=credential_id AND k.user_id=$2 AND k.enabled AND k.rp=$6)`,[uuid.parse(approval),s.user_id,s.id,s.version,fp,this.config.rp]);
  if(consumed.rowCount!==1)throw new Denied('manager_action_proof',409);
  const record=async(result:object)=>{await db.query('INSERT INTO company_control.receipt(operation_id,user_id,session_id,kind,fingerprint,result) VALUES($1,$2,$3,$4,$5,$6)',[a.operationId,s.user_id,s.id,a.kind,fp,result]);};
  if(a.kind==='manager.appoint'){
   const id=randomUUID(),raw=randomBytes(32).toString('base64url'),result={operationId:a.operationId,appointmentId:id,companyId:a.companyId,state:'pending',version:1,businessAccess:false};await record(result);
   await db.query(`INSERT INTO company_control.manager_appointment(id,operation_id,company_id,tenant_id,owner_user,owner_security_version,recipient_user,recipient_email,profiles,warehouse_ids,token_digest,expires_at,reason)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,clock_timestamp()+interval '72 hours',$12)`,[id,a.operationId,a.companyId,row.tenant_id,s.user_id,s.version,row.recipient_user,a.email,a.profiles,a.warehouseIds,digest(raw),a.reason]);
   const mailId=await this.queue(db,a.email,'manager.invitation',{event:'manager.invitation',company:(await this.owner(db,s,a.companyId)).name,token:raw,appointmentId:id,operationId:a.operationId});return {...result,mailId,delivery:'queued-to-local-test-sink'};
  }
  if(a.kind==='manager.accept'){
   const result={operationId:a.operationId,appointmentId:a.appointmentId,companyId:a.companyId,accepted:true,loginRequired:true,businessAccess:false};await record(result);
   await db.query('SELECT company_control.accept_manager($1,$2)',[a.appointmentId,s.id]);
   await this.queue(db,s.email,'manager.accepted',{event:'manager.accepted',operationId:a.operationId});return result;
  }
  const expected=(await db.query('SELECT count(*)::int AS n FROM company_control.manager_grant WHERE appointment_id=$1',[a.appointmentId])).rows[0].n;
  const result={operationId:a.operationId,appointmentId:a.appointmentId,companyId:a.companyId,revoked:true,dependentAccessRevoked:true,dependentMemberships:expected,businessAccess:false};await record(result);
  const count=(await db.query('SELECT company_control.revoke_manager($1,$2,$3) AS n',[a.appointmentId,s.id,a.operationId])).rows[0].n;
  if(count!==expected)throw new Denied('manager_dependency_conflict',409);
  await this.queue(db,row.recipient_email,'manager.revoked',{event:'manager.revoked',operationId:a.operationId});return result;
 });}
}
