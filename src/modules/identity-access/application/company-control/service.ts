import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,open,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import bcrypt from 'bcryptjs';
import {z} from 'zod';
import type {Pool,PoolClient} from 'pg';
import {generateAuthenticationOptions} from '@simplewebauthn/server';
import type {AuthenticationResponseJSON} from '@simplewebauthn/server';
import {BackupService} from '../security/backup';
import {Denied,digest,type Session} from '../security/service';
import {encryptSeed,decryptSeed} from '../security/keys';
import {PostgresMailStore} from '../security-mail/store';
import type {Config} from '../security/config';

const id=z.uuid(),email=z.string().trim().toLowerCase().pipe(z.email().max(254));
const text=z.string().trim().min(2).max(120);
export const controlAction=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('bootstrap.complete'),operationId:id}).strict(),
 z.object({kind:z.literal('company.create'),operationId:id,name:text,code:z.string().regex(/^[A-Z][A-Z0-9-]{2,39}$/)}).strict(),
 z.object({kind:z.literal('owner.nominate'),operationId:id,companyId:id,expectedVersion:z.number().int().positive(),email}).strict(),
 z.object({kind:z.literal('owner.cancel'),operationId:id,companyId:id,expectedVersion:z.number().int().positive(),invitationId:id}).strict(),
 z.object({kind:z.literal('owner.reissue'),operationId:id,companyId:id,expectedVersion:z.number().int().positive(),invitationId:id,email}).strict(),
 z.object({kind:z.literal('owner.accept'),operationId:id,companyId:id,expectedVersion:z.number().int().positive(),invitationId:id}).strict(),
]);
export type ControlAction=z.infer<typeof controlAction>;
export const controlFingerprint=(a:ControlAction)=>digest(JSON.stringify(['control.action.v1',a.kind,a.operationId,
 'companyId'in a?a.companyId:null,'expectedVersion'in a?a.expectedVersion:null,'invitationId'in a?a.invitationId:null,
 'email'in a?a.email:null,'name'in a?a.name:null,'code'in a?a.code:null]));
export type ControlContext={realm:'bootstrap'|'invitation'|'platform'|'owner'|'maintenance'|'maintenance_entry'|'manager_invitation'|'manager';binding:string|null};
type Context=ControlContext;

/** Shared identity ceremonies, with a separate, membership-free governance audience.
 * No JWT/refresh issuance; cookies contain only the existing opaque identity proof.
 */
export class CompanyControlService extends BackupService {
 constructor(pool:Pool,config:Config,private readonly liveMail?:{send:(mail:{id:string;to:string;subject:string;text:string})=>Promise<void>}){super(pool,config);}
 protected async lock(db:PoolClient){await db.query("SELECT pg_advisory_xact_lock(hashtextextended('company-control-v1',0))");}
 protected async maintenanceContext(_db:PoolClient,_s:Session,_row:Context){throw new Denied('maintenance_unavailable');}
 protected async managerContext(_db:PoolClient,_s:Session,_row:Context){throw new Denied('manager_unavailable');}
 protected async managerBinding(_db:PoolClient,_realm:string,_user:string,_email:string,_authorization?:string):Promise<string>{throw new Denied('manager_unavailable');}
 override async session(db:PoolClient,token:string):Promise<Session>{
  // Global short control lock precedes identity locks in every control transaction.
  // It bounds the initial small control plane and prevents acceptance/cancellation inversions.
  await this.lock(db);const s=await super.session(db,token);
  const row=(await db.query(`SELECT * FROM company_control.session WHERE id=$1 AND user_id=$2
   AND absolute_until>clock_timestamp() AND idle_until>clock_timestamp() FOR UPDATE`,[s.id,s.user_id])).rows[0];
  if(!row||s.selected_membership!==null)throw new Denied('control_session',401);
  if(row.realm==='manager'||row.realm==='manager_invitation'){if(s.maintenance_state&&s.maintenance_state!=='clear')throw new Denied('privileged_maintenance_required');await this.managerContext(db,s,row);}
  else if(row.realm==='maintenance'||row.realm==='maintenance_entry')await this.maintenanceContext(db,s,row);
  else if(s.maintenance_version!=null&&s.maintenance_state!=='clear')throw new Denied('privileged_maintenance_required');
  else if(row.realm==='bootstrap'){
   const root=await this.installation(db);
   if(root.authorization_id!==row.binding||root.intended_user!==s.user_id||root.intended_email!==s.email)throw new Denied('bootstrap_unavailable');
  }else if(row.realm==='invitation'){
   if(!(await db.query(`SELECT 1 FROM company_control.invitation i JOIN company_control.company c ON c.id=i.company_id
    JOIN company_control.operator o ON o.user_id=i.issuer WHERE i.id=$1 AND i.recipient=$2 AND i.state='pending'
    AND i.expires_at>clock_timestamp() AND c.state='pending_owner' AND c.version=i.company_version AND o.revoked_at IS NULL`,[row.binding,s.email])).rowCount)throw new Denied('invitation');
  }else if(row.realm==='platform'){
   if(!(await db.query('SELECT 1 FROM company_control.operator WHERE user_id=$1 AND revoked_at IS NULL',[s.user_id])).rowCount)throw new Denied('platform_denied');
  }else if(!(await db.query(`SELECT 1 FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id
   JOIN public."Tenant" t ON t.id=o.tenant_id WHERE o.user_id=$1 AND o.company_id=$2 AND c.state='active' AND c.owner_id=o.user_id AND t.status='active' LIMIT 1`,[s.user_id,row.binding])).rowCount)throw new Denied('owner_denied');
  await db.query("UPDATE company_control.session SET idle_until=LEAST(absolute_until,clock_timestamp()+interval '30 minutes') WHERE id=$1",[s.id]);
  return s;
 }
 protected override async publishSuccessor(db:PoolClient,s:Session,next:string){
  await super.publishSuccessor(db,s,next);
  await db.query(`INSERT INTO company_control.session(id,user_id,realm,binding,primary_at,absolute_until,idle_until)
   SELECT $1,user_id,realm,binding,primary_at,absolute_until,idle_until FROM company_control.session WHERE id=$2`,[next,s.id]);
 }
 protected async context(db:PoolClient,s:Session):Promise<Context>{return (await db.query('SELECT realm,binding FROM company_control.session WHERE id=$1',[s.id])).rows[0];}
 protected async bind(db:PoolClient,s:{id:string},user:string,realm:Context['realm'],binding:string|null){
  await db.query('INSERT INTO company_control.session(id,user_id,realm,binding) VALUES($1,$2,$3,$4)',[s.id,user,realm,binding]);
 }
 private async installation(db:PoolClient){
  const r=(await db.query('SELECT * FROM company_control.installation WHERE singleton FOR UPDATE')).rows[0];
  if(!r||r.environment!==process.env.CARGOPILOT_CONTROL_ENVIRONMENT||r.origin!==this.config.origin||r.rp!==this.config.rp
   ||r.completed_at||+r.expires_at<=Date.now())throw new Denied('bootstrap_unavailable');return r;
 }
 private async invite(db:PoolClient,raw:string){
  if(!/^[A-Za-z0-9_-]{43}$/.test(raw))throw new Denied('invitation');
  const r=(await db.query(`SELECT i.*,c.name,c.version,c.state AS company_state FROM company_control.invitation i
   JOIN company_control.company c ON c.id=i.company_id JOIN company_control.operator o ON o.user_id=i.issuer
   WHERE i.digest=$1 AND i.state='pending' AND i.expires_at>clock_timestamp() AND c.state='pending_owner'
   AND c.version=i.company_version AND o.revoked_at IS NULL FOR UPDATE OF i,c`,[digest(raw)])).rows[0];
  if(!r)throw new Denied('invitation');return r;
 }
 async signIn(input:{email:string;password:string;realm:'bootstrap'|'invitation'|'platform'|'owner'|'manager'|'manager_invitation';authorization?:string}){
  const address=email.parse(input.email),password=z.string().min(1).max(256).parse(input.password);
  const found=(await this.pool.query('SELECT id,password FROM public."User" WHERE lower(email)=$1 LIMIT 2',[address])).rows;
  // Same expensive failure path; never reveal whether a nominated identity exists.
  const hash=found.length===1?found[0].password:'$2b$12$zU8Hs2aPWlBo9cfdyzq/eOmNv3lAjy8UiNu.LNi1oMJj8kc4HIKpC';
  if(!await bcrypt.compare(password,hash)||found.length!==1)throw new Denied('credentials',401);
  return this.tx(async db=>{
   await this.lock(db);const user=found[0];let binding:string|null=null;
   if(input.realm==='bootstrap'){
    if(process.env.CARGOPILOT_CONTROL_BOOTSTRAP_ENABLED!=='true')throw new Denied('bootstrap_unavailable');
    const root=await this.installation(db);
    if(root.intended_user!==user.id||root.intended_email!==address||digest(input.authorization??'')!==root.authorization_digest)throw new Denied('bootstrap_unavailable');
    binding=root.authorization_id;
   }else if(input.realm==='invitation'){
    const i=await this.invite(db,input.authorization??'');if(i.recipient!==address)throw new Denied('invitation');binding=i.id;
   }else if(input.realm==='platform'){
    if(!(await db.query('SELECT 1 FROM company_control.operator WHERE user_id=$1 AND revoked_at IS NULL',[user.id])).rowCount)throw new Denied('platform_denied');
   }else if(input.realm==='manager'||input.realm==='manager_invitation'){
    binding=await this.managerBinding(db,input.realm,user.id,address,input.authorization);
   }else{
    const owners=(await db.query('SELECT company_id FROM company_control.owner WHERE user_id=$1 ORDER BY company_id LIMIT 2',[user.id])).rows;
    if(owners.length!==1)throw new Denied(owners.length?'owner_company_selection_required':'owner_denied',owners.length?409:403);
    binding=owners[0].company_id;
   }
   const state=(await db.query('SELECT * FROM identity_security.user_state WHERE user_id=$1 FOR UPDATE',[user.id])).rows[0];
   const current=(await db.query('SELECT password FROM public."User" WHERE id=$1',[user.id])).rows[0];
   if(!state||current.password!==hash||state.email!==address)throw new Denied('credentials',401);
   if(state.maintenance_version!=null&&state.maintenance_state!=='clear')throw new Denied('privileged_maintenance_required');
   const factors=(await db.query(`SELECT id::text FROM identity_security.authenticator WHERE user_id=$1 AND enabled
    UNION ALL SELECT id::text FROM identity_security.totp_factor WHERE user_id=$1 AND state='active' LIMIT 1`,[user.id])).rowCount;
   const s=await this.createSession(db,user.id,state.security_version,factors?'primary':'enrollment',digest(hash));
   await this.bind(db,s,user.id,input.realm,binding);return s;
  });
 }
 async beginNew(raw:string){const proof=randomBytes(32).toString('base64url');return this.tx(async db=>{
  await this.lock(db);const i=await this.invite(db,raw),enrollment=randomUUID();
  await db.query('UPDATE company_control.enrollment SET consumed_at=clock_timestamp() WHERE invitation_id=$1 AND consumed_at IS NULL',[i.id]);
  await db.query("INSERT INTO company_control.enrollment(id,invitation_id,proof_digest,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '15 minutes')",[enrollment,i.id,digest(proof)]);
  // Separate purpose and mailbox proof. Invitation possession cannot select a password.
  const mailId=await this.queue(db,i.recipient,'owner.email.verify',{purpose:'owner.email.verify.v1',enrollment,proof});
  return {enrollment,mailId,delivery:'queued',businessAccess:false};
 });}
 async completeNew(raw:string,enrollment:string,proof:string,name:string,password:string){
  id.parse(enrollment);text.parse(name);
  if(Buffer.byteLength(password)<12||Buffer.byteLength(password)>72||/[\x00-\x1f]/.test(password))throw new Denied('password_policy',400);
  const hash=await bcrypt.hash(password,12);
  const result=await this.tx(async db=>{
   await this.lock(db);const i=await this.invite(db,raw);
   // Same canonical lock as controlled initial onboarding; fail on any existing/case-equivalent identity.
   await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['tenant-onboarding-email:'+i.recipient]);
   const c=(await db.query(`SELECT * FROM company_control.enrollment WHERE id=$1 AND invitation_id=$2 AND consumed_at IS NULL
    AND expires_at>clock_timestamp() AND attempts<5 FOR UPDATE`,[enrollment,i.id])).rows[0];
   if(!c)throw new Denied('email_proof');
   if(c.proof_digest!==digest(proof)){await db.query('UPDATE company_control.enrollment SET attempts=attempts+1 WHERE id=$1',[c.id]);return null;}
   if((await db.query('SELECT 1 FROM public."User" WHERE lower(email)=$1 LIMIT 1',[i.recipient])).rowCount)throw new Denied('existing_identity_sign_in_required',409);
   const user=randomUUID();await db.query('INSERT INTO public."User"(id,name,email,password) VALUES($1,$2,$3,$4)',[user,name.trim(),i.recipient,hash]);
   await db.query('UPDATE identity_security.user_state SET verified_at=clock_timestamp() WHERE user_id=$1',[user]);
   await db.query('UPDATE company_control.enrollment SET consumed_at=clock_timestamp() WHERE id=$1',[c.id]);
   const state=(await db.query('SELECT security_version FROM identity_security.user_state WHERE user_id=$1',[user])).rows[0];
   const s=await this.createSession(db,user,state.security_version,'enrollment',digest(hash));await this.bind(db,s,user,'invitation',i.id);
   await db.query(`INSERT INTO company_control.receipt(operation_id,user_id,session_id,kind,fingerprint,result)
    VALUES($1,$2,$3,'identity.created',$4,$5)`,[c.id,user,s.id,digest(JSON.stringify(['recipient.created.v1',c.id,i.id])),{created:true,loginRequired:true,businessAccess:false}]);return s;
  });if(!result)throw new Denied('email_proof');return result;
 }
 override async emailBegin(token:string){
  const raw=randomBytes(32).toString('base64url');
  const mail=await this.tx(async db=>{const s=await this.session(db,token);
   if(!['primary','enrollment'].includes(s.stage)||+s.primary_at+300000<=Date.now())throw new Denied('fresh_primary_required');
   const ceremonyId=await this.prepare(db,s,'email.verify.v1',digest(raw),{email:s.email});
   await this.event(db,s,'email.prepared',ceremonyId);return {id:ceremonyId,to:s.email,code:raw};});
  // Same configured identity transport. The batch runtime enforces private sink mode.
  if(this.config.deliverVerification)await this.config.deliverVerification(mail);
  else{if(!mail.to.endsWith('@example.invalid'))throw new Denied('isolated_recipient');
   await this.sink(mail.id,JSON.stringify({...mail,purpose:'email.verify.v1'}));}
  return {ceremonyId:mail.id,delivery:this.config.deliverVerification?'accepted-by-mail-server':'delivered-to-test-sink'};
 }
 async status(token:string){return this.tx(async db=>{
  const s=await this.session(db,token),c=await this.context(db,s);
  const passkeys=(await db.query('SELECT id,rp FROM identity_security.authenticator WHERE user_id=$1 AND enabled ORDER BY id LIMIT 10',[s.user_id])).rows;
  const backup=(await db.query("SELECT count(*)::int AS n FROM identity_security.totp_factor WHERE user_id=$1 AND state='active'",[s.user_id])).rows[0].n;
  const codes=!!(await db.query(`SELECT 1 FROM identity_security.code_set c WHERE user_id=$1 AND acknowledged_at IS NOT NULL AND revoked_at IS NULL
   AND EXISTS(SELECT 1 FROM identity_security.recovery_code r WHERE r.set_id=c.id AND consumed_at IS NULL) LIMIT 1`,[s.user_id])).rowCount;
  return {realm:c.realm,companyId:c.realm==='owner'?c.binding:undefined,stage:s.stage,email:s.email,verified:!!s.verified_at,securityVersion:s.version,
   passkeys:passkeys.length,backup:backup>0||passkeys.length>1,recoveryCodesSaved:codes,businessAccess:false};
 });}
 protected async currentPolicy(db:PoolClient,s:Session){
  if(!(await db.query("SELECT to_regclass('company_control.credential_policy') AS policy")).rows[0].policy)return null;
  return (await db.query('SELECT * FROM company_control.credential_policy WHERE user_id=$1',[s.user_id])).rows[0]??null;
 }
 private async ready(db:PoolClient,s:Session,operator=false){
  this.requireIdentity(s);if(!s.methods.includes('webauthn')&&!s.methods.includes('totp'))throw new Denied('mfa_required');
  const p=(await db.query('SELECT id,public_key FROM identity_security.authenticator WHERE user_id=$1 AND enabled AND rp=$2 ORDER BY id LIMIT 10',[s.user_id,this.config.rp])).rows;
  const t=!!(await db.query("SELECT 1 FROM identity_security.totp_factor WHERE user_id=$1 AND state='active' LIMIT 1",[s.user_id])).rowCount;
  const codes=!!(await db.query(`SELECT 1 FROM identity_security.code_set c WHERE user_id=$1 AND acknowledged_at IS NOT NULL AND revoked_at IS NULL
   AND EXISTS(SELECT 1 FROM identity_security.recovery_code r WHERE r.set_id=c.id AND consumed_at IS NULL) LIMIT 1`,[s.user_id])).rowCount;
  if(!p.length||!(p.length>1||t)||!codes)throw new Denied('backup_and_saved_codes_required');
  if(operator){const policy=await this.currentPolicy(db,s);
   if(policy){const installation=(await db.query('SELECT environment,origin,rp FROM company_control.installation WHERE singleton AND completed_at IS NOT NULL')).rows[0];
    if(!installation||installation.environment!==process.env.CARGOPILOT_CONTROL_ENVIRONMENT||installation.origin!==this.config.origin||installation.rp!==this.config.rp)throw new Denied('authority_context');
    if(policy.profile!=='operator'||policy.keys.length!==2||!policy.keys.every((key:string)=>p.some(k=>k.id===key)))throw new Denied('privileged_policy');return;}
   const root=(await db.query('SELECT * FROM company_control.installation WHERE singleton')).rows[0],hashes=p.map(k=>digest(k.public_key.toString('base64')));
   if(!root||root.environment!==process.env.CARGOPILOT_CONTROL_ENVIRONMENT||root.origin!==this.config.origin||root.rp!==this.config.rp)throw new Denied('independent_hardware_review_required');
   if(root.hardware_keys.length!==2||new Set(root.hardware_keys).size!==2||!root.hardware_keys.every((h:string)=>hashes.includes(h))
    ||!(await db.query('SELECT 1 FROM company_control.hardware_review WHERE authorization_id=$1 AND credential_digests=$2::jsonb',[root.authorization_id,JSON.stringify(root.hardware_keys)])).rowCount)throw new Denied('independent_hardware_review_required');}
 }
 private async actor(db:PoolClient,s:Session){
  const c=await this.context(db,s);this.requireIdentity(s);
  if(c.realm!=='platform'||!(await db.query('SELECT 1 FROM company_control.operator WHERE user_id=$1 AND revoked_at IS NULL',[s.user_id])).rowCount)throw new Denied('platform_denied');
  const policy=(await db.query('SELECT required_mfa FROM identity_security.user_state WHERE user_id=$1',[s.user_id])).rows[0];
  if(!policy.required_mfa)throw new Denied('policy_required');
  await this.ready(db,s,true);
 }
 async actionOptions(token:string,input:unknown){const a=controlAction.parse(input);return this.tx(async db=>{
  const s=await this.session(db,token);this.requireIdentity(s);const ctx=await this.context(db,s);
  if(a.kind==='bootstrap.complete'){if(ctx.realm!=='bootstrap')throw new Denied('realm');await this.ready(db,s,true);}
  else if(a.kind==='owner.accept'){if(ctx.realm!=='invitation'||ctx.binding!==a.invitationId)throw new Denied('realm');await this.ready(db,s);}
  else await this.actor(db,s);
  const keys=(await db.query('SELECT id,transports FROM identity_security.authenticator WHERE user_id=$1 AND enabled AND rp=$2 LIMIT 10',[s.user_id,this.config.rp])).rows;
  const options=await generateAuthenticationOptions({rpID:this.config.rp,userVerification:'required',allowCredentials:keys.map(k=>({id:k.id,transports:k.transports}))});
  const ceremonyId=await this.prepare(db,s,'security.manage.v1',options.challenge,{fingerprint:controlFingerprint(a)});
  return {ceremonyId,options};
 });}
 async actionVerify(token:string,ceremonyId:string,response:AuthenticationResponseJSON){
  const r=await super.verify(token,ceremonyId,'security.manage.v1',response);
  if(!('approvalId'in r))throw new Denied('approval');
  return this.tx(async db=>{const s=await this.session(db,token);
   const p=(await db.query(`UPDATE identity_security.approval SET consumed_at=clock_timestamp() WHERE id=$1 AND user_id=$2
    AND session_id=$3 AND version=$4 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING *`,[r.approvalId,s.user_id,s.id,s.version])).rows[0];
   if(!p)throw new Denied('approval');
   await db.query(`INSERT INTO company_control.approval(id,user_id,session_id,version,fingerprint,credential_id,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[p.id,s.user_id,s.id,s.version,p.fingerprint,response.id,p.expires_at]);return {approvalId:p.id};
  });
 }
 private async consumeAction(db:PoolClient,s:Session,a:ControlAction,approval:string){
  const ctx=await this.context(db,s);
  if(ctx.realm==='bootstrap'||ctx.realm==='platform'){
   const policy=await this.currentPolicy(db,s);
   if(policy){const key=(await db.query('SELECT credential_id FROM company_control.approval WHERE id=$1',[approval])).rows[0];
    if(!key||!policy.keys.includes(key.credential_id))throw new Denied('reviewed_hardware_approval_required');
   }else{
   const root=(await db.query('SELECT hardware_keys FROM company_control.installation WHERE singleton')).rows[0];
   const key=(await db.query(`SELECT k.public_key FROM company_control.approval p JOIN identity_security.authenticator k ON k.id=p.credential_id AND k.user_id=p.user_id WHERE p.id=$1`,[approval])).rows[0];
   if(!root||!key||!root.hardware_keys.includes(digest(key.public_key.toString('base64'))))throw new Denied('reviewed_hardware_approval_required');
   }
  }
  const r=await db.query(`UPDATE company_control.approval SET consumed_at=clock_timestamp() WHERE id=$1 AND user_id=$2
   AND session_id=$3 AND version=$4 AND fingerprint=$5 AND consumed_at IS NULL AND expires_at>clock_timestamp()
   AND EXISTS(SELECT 1 FROM identity_security.authenticator k WHERE k.id=credential_id AND k.user_id=$2 AND k.enabled AND k.rp=$6)`,
   [approval,s.user_id,s.id,s.version,controlFingerprint(a),this.config.rp]);if(r.rowCount!==1)throw new Denied('approval',409);
 }
 private async receipt(db:PoolClient,s:Session,a:ControlAction,result:object){
  await db.query('INSERT INTO company_control.receipt(operation_id,user_id,session_id,kind,fingerprint,result) VALUES($1,$2,$3,$4,$5,$6)',
   [a.operationId,s.user_id,s.id,a.kind,controlFingerprint(a),result]);return {operationId:a.operationId,...result};
 }
 async result(token:string,operation:string){
  if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new Denied('session',401);
  id.parse(operation);
  // Freshly authenticated same-person receipt recovery survives loss/expiry of the
  // original response. This never returns a token or resurrects its old session.
  try{return await this.tx(async db=>{const s=await this.session(db,token);
   const r=(await db.query('SELECT result,kind FROM company_control.receipt WHERE operation_id=$1 AND user_id=$2',[operation,s.user_id])).rows[0];
   if(!r)throw new Denied('receipt',404);return {operationId:operation,kind:r.kind,...r.result,secretUnavailable:true};
  });}catch(e){if(!(e instanceof Denied)||e.code!=='session'&&e.code!=='control_session')throw e;}
  const r=(await this.pool.query(`SELECT r.result,r.kind FROM company_control.receipt r JOIN identity_security.session s ON s.id=r.session_id AND s.user_id=r.user_id
   WHERE s.digest=$1 AND r.operation_id=$2 AND s.expires_at>clock_timestamp()`,[digest(token),id.parse(operation)])).rows[0];
  if(!r)throw new Denied('receipt',404);return {operationId:operation,kind:r.kind,...r.result,secretUnavailable:true};
 }
 protected async queue(db:PoolClient,to:string,purpose:string,payload:object,invitation:string|null=null,requireReady=true){
  if(requireReady)this.config.requireMailReady?.();
  const mailId=randomUUID(),cipher=encryptSeed(this.config.keys,to,mailId,JSON.stringify(payload),'control.mail.v1');
  await db.query(`INSERT INTO company_control.mail(id,recipient,purpose,key_version,encrypted_payload,invitation_id) VALUES($1,$2,$3,$4,$5,$6)`,
   [mailId,to,purpose,cipher.keyVersion,cipher.encrypted,invitation]);return mailId;
 }
 async command(token:string,input:unknown,approval:string){const a=controlAction.parse(input);return this.tx(async db=>{
  const s=await this.session(db,token),ctx=await this.context(db,s);
  const prior=(await db.query('SELECT * FROM company_control.receipt WHERE operation_id=$1',[a.operationId])).rows[0];
  if(prior){if(prior.user_id!==s.user_id||prior.fingerprint!==controlFingerprint(a))throw new Denied('operation_conflict',409);return {operationId:a.operationId,...prior.result,replayed:true};}
  await this.consumeAction(db,s,a,approval);
  if(a.kind==='bootstrap.complete'){
   if(ctx.realm!=='bootstrap'||process.env.CARGOPILOT_CONTROL_BOOTSTRAP_ENABLED!=='true')throw new Denied('bootstrap_unavailable');
   const root=await this.installation(db);if(root.intended_user!==s.user_id||root.intended_email!==s.email||ctx.binding!==root.authorization_id)throw new Denied('bootstrap_unavailable');
   await this.ready(db,s,true);
   await db.query('INSERT INTO company_control.operator(user_id) VALUES($1)',[s.user_id]);
   await db.query('UPDATE company_control.installation SET completed_at=clock_timestamp() WHERE singleton');
   const result=await this.receipt(db,s,a,{accepted:true,loginRequired:true,businessAccess:false});
   await db.query('SELECT company_control.require_mfa($1)',[s.user_id]);await this.invalidateUser(db,s);
   await this.queue(db,s.email,'operator.accepted',{event:'operator.accepted',operationId:a.operationId});return result;
  }
  if(a.kind==='owner.accept'){
   if(ctx.realm!=='invitation'||ctx.binding!==a.invitationId)throw new Denied('realm');await this.ready(db,s);
   const i=(await db.query(`SELECT i.*,c.tenant_id,c.version,c.state AS company_state,o.revoked_at FROM company_control.invitation i
    JOIN company_control.company c ON c.id=i.company_id JOIN company_control.operator o ON o.user_id=i.issuer WHERE i.id=$1 FOR UPDATE OF i,c,o`,[a.invitationId])).rows[0];
   if(!i||i.company_id!==a.companyId||i.version!==a.expectedVersion||i.company_version!==i.version||i.company_state!=='pending_owner'
    ||i.state!=='pending'||i.recipient!==s.email||i.revoked_at||+i.expires_at<=Date.now())throw new Denied('invitation',409);
   const tm=randomUUID(),cm=randomUUID();
   await db.query(`INSERT INTO public."TenantMembership"(id,"tenantId","userId",status,"updatedAt") VALUES($1,$2,$3,'active',clock_timestamp())`,[tm,i.tenant_id,s.user_id]);
   await db.query(`INSERT INTO public."CompanyMembership"(id,"tenantId","tenantMembershipId","companyId","userId",status,"updatedAt") VALUES($1,$2,$3,$4,$5,'active',clock_timestamp())`,[cm,i.tenant_id,tm,i.company_id,s.user_id]);
   await db.query('INSERT INTO company_control.owner(company_id,tenant_id,user_id,tenant_membership_id,company_membership_id,invitation_id) VALUES($1,$2,$3,$4,$5,$6)',[i.company_id,i.tenant_id,s.user_id,tm,cm,i.id]);
   await db.query("UPDATE company_control.invitation SET state='accepted',accepted_by=$2 WHERE id=$1",[i.id,s.user_id]);
   await db.query("UPDATE company_control.company SET state='active',owner_id=$2,version=version+1 WHERE id=$1",[i.company_id,s.user_id]);
   await db.query('UPDATE public."Tenant" SET status=\'active\',"updatedAt"=clock_timestamp() WHERE id=$1',[i.tenant_id]);
   await db.query('UPDATE public."Organization" SET "isActive"=true,"updatedAt"=clock_timestamp() WHERE id=$1 AND "tenantId"=$2',[i.company_id,i.tenant_id]);
   const result=await this.receipt(db,s,a,{accepted:true,companyId:i.company_id,loginRequired:true,businessAccess:false});
   await db.query('SELECT company_control.require_mfa($1)',[s.user_id]);await this.invalidateUser(db,s);
   await this.queue(db,s.email,'owner.accepted',{event:'owner.accepted',operationId:a.operationId});return result;
  }
  await this.actor(db,s);
  if(a.kind==='company.create'){
   const tenant=randomUUID(),company=randomUUID();
   await db.query('INSERT INTO public."Tenant"(id,code,name,status,"updatedAt") VALUES($1,$2,$3,\'suspended\',clock_timestamp())',[tenant,a.code,a.name]);
   await db.query('INSERT INTO public."Organization"(id,"tenantId",name,type,code,"isActive","updatedAt") VALUES($1,$2,$3,\'company\',$4,false,clock_timestamp())',[company,tenant,a.name,a.code]);
   await db.query('INSERT INTO company_control.company(id,tenant_id,name,code,created_by) VALUES($1,$2,$3,$4,$5)',[company,tenant,a.name,a.code,s.user_id]);
   return this.receipt(db,s,a,{companyId:company,status:'pending_owner',version:1});
  }
  const company=(await db.query('SELECT * FROM company_control.company WHERE id=$1 FOR UPDATE',[a.companyId])).rows[0];
  if(!company||company.state!=='pending_owner'||company.version!==a.expectedVersion)throw new Denied('company_version',409);
  if(a.kind==='owner.nominate'&&(await db.query("SELECT 1 FROM company_control.invitation WHERE company_id=$1 AND state='pending'",[company.id])).rowCount)throw new Denied('pending_invitation_exists',409);
  if(a.kind==='owner.cancel'||a.kind==='owner.reissue'){
   const changed=await db.query(`UPDATE company_control.invitation SET state=$3 WHERE id=$1 AND company_id=$2 AND state='pending'`,[a.invitationId,a.companyId,a.kind==='owner.cancel'?'cancelled':'superseded']);
   if(changed.rowCount!==1)throw new Denied('invitation',409);
   await db.query("UPDATE company_control.mail SET state='cancelled' WHERE invitation_id=$1 AND state IN('queued','failed')",[a.invitationId]);
  }
  const version=company.version+1;await db.query('UPDATE company_control.company SET version=$2 WHERE id=$1',[company.id,version]);
  if(a.kind==='owner.cancel')return this.receipt(db,s,a,{cancelled:true,companyId:company.id,version});
  const invitation=randomUUID(),raw=randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO company_control.invitation(id,company_id,recipient,digest,issuer,company_version,expires_at)
   VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '72 hours')`,[invitation,company.id,a.email,digest(raw),s.user_id,version]);
  const mailId=await this.queue(db,a.email,'owner.invitation',{purpose:'owner.invite.v1',token:raw,company:company.name},invitation);
  return this.receipt(db,s,a,{invitationId:invitation,companyId:company.id,version,mailId,delivery:'queued'});
 });}
 async companies(token:string,cursor?:string){return this.tx(async db=>{
  const s=await this.session(db,token);await this.actor(db,s);
  if(cursor)id.parse(cursor);
  const rows=(await db.query(`SELECT c.id,c.name,c.code,c.state,c.version,i.id AS invitation_id,i.recipient,i.state AS invitation_status,i.expires_at,
   m.state AS delivery_status,f.kind AS feedback_status FROM company_control.company c LEFT JOIN company_control.invitation i ON i.company_id=c.id AND i.state='pending'
   LEFT JOIN company_control.mail m ON m.invitation_id=i.id AND m.purpose='owner.invitation'
   LEFT JOIN LATERAL(SELECT kind FROM security_mail.feedback WHERE attempt_id=m.id ORDER BY recorded_at DESC,id DESC LIMIT 1) f ON true
   WHERE ($1::uuid IS NULL OR c.id>$1) ORDER BY c.id LIMIT 21`,[cursor??null])).rows;
  return {companies:rows.slice(0,20),nextCursor:rows.length>20?rows[19].id:null};
 });}
 async review(token:string){return this.tx(async db=>{
  const s=await this.session(db,token),ctx=await this.context(db,s);if(ctx.realm!=='invitation')throw new Denied('realm');
  const i=(await db.query(`SELECT i.id,i.recipient,i.expires_at,i.company_id,c.name,c.version FROM company_control.invitation i JOIN company_control.company c ON c.id=i.company_id
   JOIN company_control.operator o ON o.user_id=i.issuer WHERE i.id=$1 AND i.recipient=$2 AND i.state='pending' AND c.state='pending_owner'
   AND c.version=i.company_version AND i.expires_at>clock_timestamp() AND o.revoked_at IS NULL`,[ctx.binding,s.email])).rows[0];
  if(!i||!s.verified_at)throw new Denied('invitation');return {...i,businessAccess:false};
 });}
 private async sink(name:string,body:string){await mkdir(this.config.sink,{recursive:true,mode:0o700});const path=join(this.config.sink,name+'.json');
  try{const file=await open(path,'wx',0o600);try{await file.writeFile(body);await file.sync();}finally{await file.close();}}
  catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||await readFile(path,'utf8')!==body)throw e;}}
 /** Explicit fixture-only dispatch; never automatically enabled by server startup. */
 async deliverInvitations(){
  const live=!!this.liveMail;
  if(live){if(process.env.CARGOPILOT_CONTROL_ALLOW_LIVE_DELIVERY!=='true'||process.env.CARGOPILOT_CONTROL_DELIVERY!=='smtp')throw new Denied('live_delivery_unavailable');this.config.requireMailReady?.();}
  else if(process.env.CARGOPILOT_CONTROL_DELIVERY!=='isolated-sink')throw new Denied('sink_required');
  const store=new PostgresMailStore(this.pool);
  const jobs=await this.tx(async db=>{
   // Reconcile a committed transport receipt after response/worker loss, without sending again.
   await db.query(`UPDATE company_control.mail m SET state=CASE WHEN a.ses_id='fixture_sink_'||m.id::text THEN 'delivered-to-test-sink' ELSE 'accepted-by-mail-server' END,lease_until=NULL FROM security_mail.attempt a
    WHERE a.id=m.id AND a.state='accepted' AND m.state IN('sending','unconfirmed')`);
   await db.query("UPDATE company_control.mail SET state='unconfirmed' WHERE state='sending' AND lease_until<clock_timestamp()");
   const rows=(await db.query(`SELECT * FROM company_control.mail WHERE state IN('queued','failed') AND attempts<5 ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED`)).rows;
   for(const r of rows)await db.query("UPDATE company_control.mail SET state='sending',attempts=attempts+1,lease_until=clock_timestamp()+interval '30 seconds' WHERE id=$1",[r.id]);return rows;
  });
  for(const job of jobs){let reserved=false;try{
   if(!live&&!job.recipient.endsWith('@example.invalid'))throw Error('Isolated recipient');
   const payload=JSON.parse(decryptSeed(this.config.keys,job.recipient,job.id,job.key_version,job.encrypted_payload,'control.mail.v1'));
   if(live){
    // Shared SMTP adapter owns reservation/suppression/SES correlation. Never reserve twice.
    const destination=new URL('/platform',this.config.origin);
    if(payload.token)destination.hash=new URLSearchParams({invitation:payload.token}).toString();
    const text=job.purpose==='owner.invitation'?`You were nominated as the first owner of ${payload.company}.\nReview in CargoPilot: ${destination}\nThis does not grant business access. The invitation expires after 72 hours.`:
     job.purpose==='owner.email.verify'?`Use this separate email proof only in CargoPilot. It expires after 15 minutes.\n\n${payload.proof}`:
      `CargoPilot security event: ${payload.event}. Reference ${payload.operationId}. No business access was granted.`;
    reserved=true;await this.liveMail!.send({id:job.id,to:job.recipient,subject:job.purpose==='owner.invitation'?'CargoPilot company-owner invitation':'CargoPilot security notification',text});
    await this.pool.query("UPDATE company_control.mail SET state='accepted-by-mail-server',lease_until=NULL WHERE id=$1 AND state='sending'",[job.id]);continue;
   }
   const prior=await store.reserve(job.id,job.recipient);
   if(prior==='suppressed'||prior==='uncertain'){
    await this.pool.query('UPDATE company_control.mail SET state=$2,lease_until=NULL WHERE id=$1',[job.id,prior==='suppressed'?'suppressed':'unconfirmed']);continue;
   }
   if(prior==='accepted'){await this.pool.query("UPDATE company_control.mail SET state='delivered-to-test-sink',lease_until=NULL WHERE id=$1",[job.id]);continue;}
   reserved=true;
   await this.sink(job.id,JSON.stringify({id:job.id,to:job.recipient,purpose:job.purpose,...payload}));
   // Fixture namespace only. This is sink acceptance, never SES/recipient delivery.
   await store.accept(job.id,'fixture_sink_'+job.id);
   await this.pool.query("UPDATE company_control.mail SET state='delivered-to-test-sink',lease_until=NULL WHERE id=$1 AND state='sending'",[job.id]);
  }catch{
   const attempt=(await this.pool.query('SELECT state FROM security_mail.attempt WHERE id=$1',[job.id])).rows[0];
   await this.pool.query("UPDATE company_control.mail SET state=$2,lease_until=NULL WHERE id=$1 AND state='sending'",[job.id,attempt?.state==='suppressed'?'suppressed':reserved?'unconfirmed':'failed']);}}
 }
}
