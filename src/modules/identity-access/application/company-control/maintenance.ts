import {randomBytes,randomUUID} from 'node:crypto';
import bcrypt from 'bcryptjs';
import {z} from 'zod';
import type {Pool,PoolClient} from 'pg';
import {generateAuthenticationOptions,generateRegistrationOptions,type AuthenticationResponseJSON,type RegistrationResponseJSON} from '@simplewebauthn/server';
import {CompanyControlService} from './service';
import {Denied,digest,type Session,type Purpose,type SecurityAction} from '../security/service';
import type {Config} from '../security/config';
import {codeDigest} from '../security/keys';
import {verifyMaintenanceReview, type MaintenanceReview} from './maintenance-review';
const uuid=z.uuid(),address=z.string().trim().toLowerCase().pipe(z.email().max(254));
export const repairSchema=z.object({operationId:uuid,targetId:z.string().min(1).max(2048),expectedPolicyVersion:z.number().int().positive(),reason:z.string().trim().min(8).max(500)}).strict();
export type Repair=z.infer<typeof repairSchema>;
export const repairFingerprint=(a:Repair)=>digest(JSON.stringify(['maintenance.repair.v1',a.operationId,a.targetId,a.expectedPolicyVersion,a.reason]));
type Policy={user_id:string;profile:'operator'|'owner';version:number;keys:string[];backup_totp:string|null};
type Intent={id:string;user_id:string;kind:'repair'|'recovery';profile:'operator'|'owner';company_id:string|null;target_id:string|null;
 policy_version:number;reason:string;phase:string;expires_at:Date;new_code_set:string|null;operation_id:string;fingerprint:string};
export class PrivilegedMaintenanceService extends CompanyControlService {
 constructor(pool:Pool,config:Config,private readonly reviewersPath:string,liveMail?:ConstructorParameters<typeof CompanyControlService>[2]){
  super(pool,{...config,allowMaintenanceSessions:true},liveMail);
 }
 private async authority(db:PoolClient,user:string,company?:string|null):Promise<Policy&{company_id:string|null}>{
  const root=(await db.query('SELECT environment,origin,rp FROM company_control.installation WHERE singleton AND completed_at IS NOT NULL')).rows[0];
  if(!root||root.environment!==process.env.CARGOPILOT_CONTROL_ENVIRONMENT||root.origin!==this.config.origin||root.rp!==this.config.rp)throw new Denied('authority_context');
  // Control transactions already hold the global control lock before the subject lock.
  // Policy writes remain confined to the definer procedures; the runtime cannot UPDATE it.
  const p=(await db.query('SELECT * FROM company_control.credential_policy WHERE user_id=$1',[user])).rows[0] as Policy|undefined;
  if(!p)throw new Denied('privileged_subject_required');
  if(p.profile==='operator'){
   if(company||!(await db.query('SELECT 1 FROM company_control.operator WHERE user_id=$1 AND revoked_at IS NULL',[user])).rowCount)throw new Denied('authority_context');
   return {...p,company_id:null};
  }
  const rows=(await db.query(`SELECT o.company_id FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id
   JOIN public."Tenant" t ON t.id=o.tenant_id WHERE o.user_id=$1 AND c.state='active' AND t.status='active'
   AND ($2::uuid IS NULL OR o.company_id=$2) ORDER BY o.company_id LIMIT 2`,[user,company??null])).rows;
  if(rows.length!==1)throw new Denied('owner_context');return {...p,company_id:rows[0].company_id};
 }
 protected override async maintenanceContext(db:PoolClient,s:Session,row:{realm:string;binding:string|null}){
  if(row.realm==='maintenance_entry'){await this.authority(db,s.user_id,row.binding);return;}
  const i=(await db.query('SELECT * FROM company_control.maintenance_intent WHERE id=$1 AND user_id=$2 FOR UPDATE',[row.binding,s.user_id])).rows[0] as Intent;
  if(!i||i.phase!=='quarantined'||+i.expires_at<=Date.now()||s.stage!=='recovery'||s.maintenance_state!==i.kind)throw new Denied('maintenance_expired',409);
  const p=await this.authority(db,s.user_id,i.company_id);if(p.version!==i.policy_version||p.profile!==i.profile)throw new Denied('policy_version',409);
 }
 override async options(token:string,purpose:Purpose,action?:SecurityAction){
  await this.tx(async db=>{const s=await this.session(db,token),c=await this.context(db,s);
   if(c.realm==='maintenance'||c.realm==='maintenance_entry'&&purpose!=='passkey.login.v1')throw new Denied('maintenance_entry_only');});
  return super.options(token,purpose,action);
 }
 override async verify(token:string,id:string,purpose:Purpose,response:RegistrationResponseJSON|AuthenticationResponseJSON){
  await this.tx(async db=>{const s=await this.session(db,token),c=await this.context(db,s);
   if(c.realm==='maintenance')throw new Denied('maintenance_entry_only');
   if(c.realm==='maintenance_entry'&&purpose!=='passkey.login.v1'){
    const challenge=await this.ceremony(db,s,id,purpose);if(!challenge.binding.maintenanceBegin)throw new Denied('maintenance_entry_only');}
  });return super.verify(token,id,purpose,response);
 }
 private async primary(email:string,password:string){
  const normalized=address.parse(email),rows=(await this.pool.query('SELECT id,password FROM public."User" WHERE lower(email)=$1 LIMIT 2',[normalized])).rows;
  const hash=rows.length===1?rows[0].password:'$2b$12$zU8Hs2aPWlBo9cfdyzq/eOmNv3lAjy8UiNu.LNi1oMJj8kc4HIKpC';
  if(!await bcrypt.compare(z.string().min(1).max(256).parse(password),hash)||rows.length!==1)throw new Denied('credentials',401);
  return {user:rows[0].id,hash,email:normalized};
 }
 async maintenanceLogin(email:string,password:string,company?:string){
  const person=await this.primary(email,password);return this.tx(async db=>{await this.lock(db);
   const state=(await db.query('SELECT * FROM identity_security.user_state WHERE user_id=$1 FOR UPDATE',[person.user])).rows[0];
   const current=(await db.query('SELECT password FROM public."User" WHERE id=$1',[person.user])).rows[0];
   if(!state?.verified_at||state.email!==person.email||current.password!==person.hash)throw new Denied('fresh_verified_identity_required');
   const p=await this.authority(db,person.user,company);
   const created=await this.createSession(db,person.user,state.security_version,'primary',digest(person.hash));
   await this.bind(db,created,person.user,'maintenance_entry',p.company_id);return created;
  });
 }
 async repairOptions(token:string,input:unknown){const action=repairSchema.parse(input);return this.tx(async db=>{
  const s=await this.session(db,token);this.requireIdentity(s);if(+s.primary_at+300000<=Date.now())throw new Denied('fresh_primary_required');const c=await this.context(db,s);
  if(!['platform','owner','maintenance_entry'].includes(c.realm))throw new Denied('repair_context');
  const p=await this.authority(db,s.user_id,c.realm==='platform'?null:c.binding);
  if(action.expectedPolicyVersion!==p.version||!p.keys.includes(action.targetId))throw new Denied('policy_version',409);
  const keys=(await db.query('SELECT id,transports FROM identity_security.authenticator WHERE user_id=$1 AND enabled AND id=ANY($2::text[]) AND id<>$3',[s.user_id,p.keys,action.targetId])).rows;
  if(!keys.length)throw new Denied('surviving_uv_key_required');
  const options=await generateAuthenticationOptions({rpID:this.config.rp,userVerification:'required',allowCredentials:keys.map(k=>({id:k.id,transports:k.transports}))});
  return {options,ceremonyId:await this.prepare(db,s,'security.manage.v1',options.challenge,{fingerprint:repairFingerprint(action),maintenanceBegin:true})};
 });}
 private async active(db:PoolClient,s:Session){const ctx=await this.context(db,s);if(ctx.realm!=='maintenance')throw new Denied('maintenance_required');
  const i=(await db.query('SELECT * FROM company_control.maintenance_intent WHERE id=$1 AND user_id=$2 FOR UPDATE',[ctx.binding,s.user_id])).rows[0] as Intent;
  if(!i||i.phase!=='quarantined'||+i.expires_at<=Date.now())throw new Denied('maintenance_expired',409);return i;}
 private async receiptFor(db:PoolClient,s:Session,operation:string,kind:string,fingerprint:string,result:object){
  await db.query('INSERT INTO company_control.receipt(operation_id,user_id,session_id,kind,fingerprint,result) VALUES($1,$2,$3,$4,$5,$6)',[operation,s.user_id,s.id,kind,fingerprint,result]);
 }
 private async restricted(db:PoolClient,old:Session,i:Intent){
  // Resume invalidates prior sessions/proofs and the one-time staged code display; the
  // intent deadline and original authority never change. Old acknowledged codes permit resume.
  if(i.new_code_set){await db.query('UPDATE identity_security.code_set SET revoked_at=clock_timestamp() WHERE id=$1',[i.new_code_set]);await db.query('UPDATE company_control.maintenance_intent SET new_code_set=NULL WHERE id=$1',[i.id]);}
  await this.invalidateUser(db,old);
  const state=(await db.query('SELECT security_version FROM identity_security.user_state WHERE user_id=$1',[old.user_id])).rows[0];
  const created=await this.createSession(db,old.user_id,state.security_version,'recovery',old.credential_stamp,old.primary_at??new Date(),['pwd',i.kind==='repair'?'webauthn':'recovery-code']);
  await db.query('UPDATE identity_security.session SET expires_at=LEAST(expires_at,$2) WHERE id=$1',[created.id,i.expires_at]);
  await this.bind(db,created,old.user_id,'maintenance',i.id);return created;
 }
 async beginRepair(token:string,input:unknown,proof:string){const a=repairSchema.parse(input);return this.tx(async db=>{
  const s=await this.session(db,token);this.requireIdentity(s);if(+s.primary_at+300000<=Date.now())throw new Denied('fresh_primary_required');const c=await this.context(db,s);
  const p=await this.authority(db,s.user_id,c.realm==='platform'?null:c.binding);
  if(!['platform','owner','maintenance_entry'].includes(c.realm)||a.expectedPolicyVersion!==p.version||!p.keys.includes(a.targetId))throw new Denied('repair_context');
  const checked=await db.query(`UPDATE company_control.approval SET consumed_at=clock_timestamp() WHERE id=$1 AND user_id=$2 AND session_id=$3 AND version=$4
   AND fingerprint=$5 AND consumed_at IS NULL AND expires_at>clock_timestamp() AND credential_id=ANY($6::text[]) AND credential_id<>$7
   AND EXISTS(SELECT 1 FROM identity_security.authenticator k WHERE k.id=credential_id AND k.user_id=$2 AND k.enabled)`,[proof,s.user_id,s.id,s.version,repairFingerprint(a),p.keys,a.targetId]);
  if(checked.rowCount!==1)throw new Denied('surviving_key_approval',409);
  await db.query('SELECT company_control.expire_maintenance($1)',[s.user_id]);
  let i=(await db.query("SELECT * FROM company_control.maintenance_intent WHERE user_id=$1 AND phase='quarantined' FOR UPDATE",[s.user_id])).rows[0] as Intent|undefined;
  if(i){if(i.kind!=='repair'||i.target_id!==a.targetId||i.reason!==a.reason||i.policy_version!==p.version)throw new Denied('active_intent_conflict',409);}
  else{const id=randomUUID();i=(await db.query(`INSERT INTO company_control.maintenance_intent(id,user_id,operation_id,kind,profile,company_id,target_id,reason,policy_version,fingerprint,authorizing_proof,expires_at)
   VALUES($1,$2,$3,'repair',$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '30 minutes') RETURNING *`,[id,s.user_id,a.operationId,p.profile,p.company_id,a.targetId,a.reason,p.version,repairFingerprint(a),proof])).rows[0];
   await db.query('SELECT company_control.enter_maintenance($1)',[id]);}
  const session=await this.restricted(db,s,i!);await this.receiptFor(db,s,a.operationId,'maintenance.begin',repairFingerprint(a),{intentId:i!.id,quarantined:true,requiresFreshLogin:true});
  await this.queue(db,s.email,'authenticator.quarantined',{event:'authenticator.quarantined',operationId:a.operationId},null,false);
  return {session,intentId:i!.id,businessAccess:false};
 });}
 async recoverPrivileged(input:{email:string;password:string;code:string;operationId:string;companyId?:string}){
  uuid.parse(input.operationId);if(!/^[A-Za-z0-9_-]{32}$/.test(input.code))throw new Denied('recovery_proof');
  const person=await this.primary(input.email,input.password);
  const result=await this.tx(async db=>{await this.lock(db);
   const state=(await db.query('SELECT * FROM identity_security.user_state WHERE user_id=$1 FOR UPDATE',[person.user])).rows[0];
   const user=(await db.query('SELECT password FROM public."User" WHERE id=$1',[person.user])).rows[0];
   if(!state?.verified_at||state.email!==person.email||user.password!==person.hash)throw new Denied('fresh_verified_identity_required');
   const p=await this.authority(db,person.user,input.companyId);
   await db.query(`INSERT INTO company_control.recovery_throttle(user_id) VALUES($1) ON CONFLICT DO NOTHING`,[person.user]);
   await db.query("UPDATE company_control.recovery_throttle SET failures=0,window_started=clock_timestamp() WHERE user_id=$1 AND window_started<clock_timestamp()-interval '15 minutes'",[person.user]);
   const throttle=(await db.query('SELECT failures FROM company_control.recovery_throttle WHERE user_id=$1 FOR UPDATE',[person.user])).rows[0];
   if(throttle.failures>=5)throw new Denied('recovery_attempts',429);
   await db.query('SELECT company_control.expire_maintenance($1)',[person.user]);
   let i=(await db.query("SELECT * FROM company_control.maintenance_intent WHERE user_id=$1 AND phase='quarantined' FOR UPDATE",[person.user])).rows[0] as Intent|undefined;
   if(i&&(i.kind!=='recovery'||i.company_id!==p.company_id))throw new Denied('active_intent_conflict',409);
   const stagedSets=(await db.query("SELECT new_code_set FROM company_control.maintenance_intent WHERE user_id=$1 AND phase<>'complete' AND new_code_set IS NOT NULL",[person.user])).rows.map(r=>r.new_code_set);
   const code=await this.consumeRecoveryCode(db,person.user,input.code,stagedSets);
   if(!code){await db.query('UPDATE company_control.recovery_throttle SET failures=failures+1 WHERE user_id=$1',[person.user]);return null;}
   // Fresh proof session exists only for safe receipt ownership; never business issuance.
   const primary=await this.createSession(db,person.user,state.security_version,'primary',digest(person.hash));await this.bind(db,primary,person.user,'maintenance_entry',p.company_id);
   const old={...state,id:primary.id,user_id:person.user,primary_at:new Date(),credential_stamp:digest(person.hash)} as Session;
   if(!i){i=(await db.query(`INSERT INTO company_control.maintenance_intent(id,user_id,operation_id,kind,profile,company_id,reason,policy_version,fingerprint,recovery_code_id,expires_at)
    VALUES($1,$2,$3,'recovery',$4,$5,'Code-backed privileged recovery',$6,$7,$8,clock_timestamp()+interval '30 minutes') RETURNING *`,[randomUUID(),person.user,input.operationId,p.profile,p.company_id,p.version,digest(JSON.stringify(['maintenance.recovery.v1',input.operationId,person.user,p.company_id,p.version])),code.id])).rows[0];
    await db.query('SELECT company_control.enter_maintenance($1)',[i!.id]);}
   const session=await this.restricted(db,old,i!);await this.receiptFor(db,old,input.operationId,'maintenance.recovery',digest(input.operationId),{intentId:i!.id,quarantined:true,requiresAnotherCodeToResume:true});
   await this.queue(db,state.email,'authenticator.quarantined',{event:'authenticator.quarantined',operationId:input.operationId},null,false);
   return {session,intentId:i!.id,businessAccess:false};
  });if(!result)throw new Denied('recovery_proof');return result;
 }
 private async restoration(db:PoolClient,s:Session,i:Intent){
  const p=await this.authority(db,s.user_id,i.company_id);
  const staged=(await db.query('SELECT * FROM company_control.staged_credential WHERE intent_id=$1 ORDER BY id',[i.id])).rows;
  const keys=i.kind==='repair'?[...p.keys.filter(k=>k!==i.target_id),...staged.map(k=>k.id)]:staged.map(k=>k.id);
  const fingerprint=digest(JSON.stringify(['maintenance.action.v2',i.id,s.user_id,s.id,s.version,p.version,i.kind,i.company_id,i.new_code_set,
   staged.map(k=>[k.id,digest(k.public_key.toString('base64')),k.backup_eligible]),keys.slice().sort(),p.backup_totp]));
  return {p,staged,keys,fingerprint};
 }
 async maintenanceStatus(token:string){return this.tx(async db=>{
  const s=await this.session(db,token),ctx=await this.context(db,s);
  const bound=ctx.realm==='maintenance'?(await this.active(db,s)).company_id:ctx.realm==='platform'?null:ctx.binding;
  const p=await this.authority(db,s.user_id,bound);
  if(ctx.realm!=='maintenance')return {restricted:true,profile:p.profile,policyVersion:p.version,keys:p.keys,companyId:p.company_id};
  const i=await this.active(db,s),r=await this.restoration(db,s,i);
  return {restricted:true,businessAccess:false,profile:i.profile,policyVersion:i.policy_version,intentId:i.id,kind:i.kind,targetId:i.target_id,reason:i.reason,
   companyId:i.company_id,expiresAt:i.expires_at,candidates:r.staged.map(k=>({id:k.id,backupEligible:k.backup_eligible})),requiredKeys:r.keys,newCodeSet:i.new_code_set,
   codesSaved:i.new_code_set?!!(await db.query('SELECT 1 FROM identity_security.code_set WHERE id=$1 AND session_id=$2 AND version=$3 AND acknowledged_at IS NOT NULL AND revoked_at IS NULL',[i.new_code_set,s.id,s.version])).rowCount:false};
 });}
 async candidateOptions(token:string){return this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i);
  if(r.staged.length>=(i.kind==='repair'?1:2))throw new Denied('replacement_limit');
  const old=(await db.query('SELECT id FROM identity_security.authenticator WHERE user_id=$1 ORDER BY id LIMIT 20',[s.user_id])).rows;
  const options=await generateRegistrationOptions({rpName:'CargoPilot privileged replacement',rpID:this.config.rp,userName:s.email,userID:new Uint8Array(Buffer.from(s.user_id)),attestationType:'none',
   authenticatorSelection:{userVerification:'required',residentKey:'preferred'},excludeCredentials:[...old,...r.staged].map(k=>({id:k.id}))});
  return {options,ceremonyId:await this.prepare(db,s,'passkey.enroll.v1',options.challenge,{maintenanceIntent:i.id})};
 });}
 async candidateConfirm(token:string,id:string,response:RegistrationResponseJSON){
  const snapshot=await this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),c=await this.ceremony(db,s,id,'passkey.enroll.v1');if(c.binding.maintenanceIntent!==i.id)throw new Denied('intent');return c;});
  let verified;try{verified=await this.registrationProof(response,snapshot.challenge);}catch{return this.failed(token,id,'passkey.enroll.v1');}
  if(!verified.verified||!verified.registrationInfo)throw new Denied('passkey_proof');
  const info=verified.registrationInfo,key=info.credential;
  return this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i),c=await this.ceremony(db,s,id,'passkey.enroll.v1');
   if(c.challenge!==snapshot.challenge||c.binding.maintenanceIntent!==i.id||r.staged.length>=(i.kind==='repair'?1:2))throw new Denied('intent');
   if(i.profile==='operator'&&(info.credentialDeviceType!=='singleDevice'||info.credentialBackedUp))throw new Denied('device_bound_operator_key_required');
   if((await db.query('SELECT 1 FROM identity_security.authenticator WHERE id=$1',[key.id])).rowCount)throw new Denied('new_credential_required');
   await this.consume(db,c);await db.query('INSERT INTO company_control.staged_credential(id,intent_id,user_id,public_key,counter,rp,transports,backup_eligible) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [key.id,i.id,s.user_id,Buffer.from(key.publicKey),key.counter,this.config.rp,JSON.stringify(key.transports??[]),info.credentialDeviceType!=='singleDevice']);return {staged:true,credentialId:key.id};
  });
 }
 async maintenanceProofOptions(token:string,purpose:'codes'|'complete'){return this.tx(async db=>{
  const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i);
  if(r.staged.length!==(i.kind==='repair'?1:2))throw new Denied('replacement_set_incomplete');
  const allowed=purpose==='codes'?r.staged.map(k=>k.id):r.keys;
  const options=await generateAuthenticationOptions({rpID:this.config.rp,userVerification:'required',allowCredentials:allowed.map(id=>({id}))});
  return {options,ceremonyId:await this.prepare(db,s,'security.manage.v1',options.challenge,{maintenanceIntent:i.id,purpose,fingerprint:r.fingerprint})};
 });}
 async maintenanceProofVerify(token:string,id:string,response:AuthenticationResponseJSON){
  const snapshot=await this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i),c=await this.ceremony(db,s,id,'security.manage.v1');
   const key=r.staged.find(k=>k.id===response.id)??(await db.query('SELECT * FROM identity_security.authenticator WHERE id=$1 AND user_id=$2 AND enabled',[response.id,s.user_id])).rows[0];
   if(!key||c.binding.maintenanceIntent!==i.id||c.binding.fingerprint!==r.fingerprint||!(c.binding.purpose==='codes'?r.staged.map(k=>k.id):r.keys).includes(response.id))throw new Denied('exact_key_proof');return {s,c,key};});
  let verified;try{verified=await this.authenticationProof(response,snapshot.c.challenge,snapshot.key);if(!verified.verified)throw Error();}catch{return this.failed(token,id,'security.manage.v1');}
  return this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i),c=await this.ceremony(db,s,id,'security.manage.v1');
   if(c.challenge!==snapshot.c.challenge||c.binding.fingerprint!==r.fingerprint)throw new Denied('action_changed');
   const table=r.staged.some(k=>k.id===response.id)?'company_control.staged_credential':'identity_security.authenticator';
   const changed=await db.query('UPDATE '+table+' SET counter=$1 WHERE id=$2 AND user_id=$3 AND counter=$4',[verified.authenticationInfo.newCounter,response.id,s.user_id,snapshot.key.counter]);
   if(changed.rowCount!==1)throw new Denied('credential_changed');await this.consume(db,c);
   const proofId=randomUUID();await db.query(`INSERT INTO company_control.maintenance_proof(id,intent_id,user_id,session_id,version,credential_id,purpose,fingerprint,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '5 minutes')`,[proofId,i.id,s.user_id,s.id,s.version,response.id,c.binding.purpose,r.fingerprint]);return {proofId,credentialId:response.id};
  });
 }
 async maintenanceCodes(token:string,proof:string){return this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i);
  const used=await db.query(`UPDATE company_control.maintenance_proof SET consumed_at=clock_timestamp() WHERE id=$1 AND intent_id=$2 AND user_id=$3 AND session_id=$4 AND version=$5
   AND purpose='codes' AND fingerprint=$6 AND consumed_at IS NULL AND expires_at>clock_timestamp()`,[proof,i.id,s.user_id,s.id,s.version,r.fingerprint]);if(used.rowCount!==1)throw new Denied('approval',409);
  if(i.new_code_set)await db.query('UPDATE identity_security.code_set SET revoked_at=clock_timestamp() WHERE id=$1',[i.new_code_set]);
  const setId=randomUUID(),key=this.config.keys.activeDigest,codes=Array.from({length:10},()=>randomBytes(24).toString('base64url'));
  await db.query("INSERT INTO identity_security.code_set(id,user_id,session_id,version,key_version,acknowledge_by) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '10 minutes')",[setId,s.user_id,s.id,s.version,key]);
  for(const code of codes)await db.query('INSERT INTO identity_security.recovery_code(id,set_id,user_id,digest) VALUES($1,$2,$3,$4)',[randomUUID(),setId,s.user_id,codeDigest(this.config.keys,key,s.user_id,setId,code)]);
  await db.query('UPDATE company_control.maintenance_intent SET new_code_set=$2 WHERE id=$1',[i.id,setId]);return {setId,codes,displayOnce:true};
 });}
 async maintenanceAcknowledge(token:string,setId:string){return this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s);
  if(i.new_code_set!==setId)throw new Denied('code_set');const r=await db.query(`UPDATE identity_security.code_set SET acknowledged_at=COALESCE(acknowledged_at,clock_timestamp())
   WHERE id=$1 AND user_id=$2 AND session_id=$3 AND version=$4 AND acknowledge_by>clock_timestamp() AND revoked_at IS NULL`,[setId,s.user_id,s.id,s.version]);if(r.rowCount!==1)throw new Denied('code_set');return {acknowledged:true};});}
 async reviewIntent(token:string){return this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i);
  return {intentId:i.id,userId:s.user_id,securityVersion:s.version,policyVersion:i.policy_version,profile:i.profile,companyId:i.company_id,
   environment:process.env.CARGOPILOT_CONTROL_ENVIRONMENT,origin:this.config.origin,rp:this.config.rp,fingerprint:r.fingerprint};});}
 async submitMaintenanceReview(token:string,body:MaintenanceReview,signature:string){
  const checked=await verifyMaintenanceReview(this.reviewersPath,body,signature);
  return this.tx(async db=>{const s=await this.session(db,token),expected=await this.reviewIntentIn(db,s);
   if(Object.entries(expected).some(([k,v])=>checked.payload[k as keyof MaintenanceReview]!==v))throw new Denied('review_context');
   const id=randomUUID();await db.query(`INSERT INTO company_control.maintenance_review(id,intent_id,user_id,version,reviewer_id,reviewer_user,public_key_fingerprint,fingerprint,payload,signature,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[id,expected.intentId,s.user_id,s.version,body.reviewerId,checked.reviewerUser,checked.keyFingerprint,expected.fingerprint,body,signature,body.expiresAt]);return {reviewId:id};
  });
 }
 private async reviewIntentIn(db:PoolClient,s:Session){const i=await this.active(db,s),r=await this.restoration(db,s,i);return {intentId:i.id,userId:s.user_id,securityVersion:s.version,policyVersion:i.policy_version,profile:i.profile,companyId:i.company_id,
  environment:process.env.CARGOPILOT_CONTROL_ENVIRONMENT,origin:this.config.origin,rp:this.config.rp,fingerprint:r.fingerprint};}
 async finishMaintenance(token:string,operationId:string,proofs:string[],reviewId:string){uuid.parse(operationId);z.array(uuid).min(1).max(2).parse(proofs);uuid.parse(reviewId);
  const review=await this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s);
   const row=(await db.query('SELECT payload,signature FROM company_control.maintenance_review WHERE id=$1 AND intent_id=$2 AND user_id=$3 AND version=$4',[reviewId,i.id,s.user_id,s.version])).rows[0];
   if(!row)throw new Denied('review_context');return row;});
  await verifyMaintenanceReview(this.reviewersPath,review.payload,review.signature);
  return this.tx(async db=>{const s=await this.session(db,token),i=await this.active(db,s),r=await this.restoration(db,s,i);
   this.config.requireMailReady?.();
   const result={operationId,intentId:i.id,restored:true,loginRequired:true,businessAccess:false};
   await db.query('SELECT company_control.publish_maintenance($1,$2,$3::uuid[],$4,$5)',[i.id,s.id,proofs,reviewId,r.fingerprint]);
   await this.receiptFor(db,s,operationId,'maintenance.complete',r.fingerprint,result);
   await this.queue(db,s.email,'authenticator.restored',{event:'authenticator.restored',operationId});return result;
  });
 }
}
