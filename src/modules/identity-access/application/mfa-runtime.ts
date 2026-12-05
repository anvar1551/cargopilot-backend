import {Prisma} from '@prisma/client';
import {createHash,randomBytes} from 'node:crypto';
import type {BackupService} from './security/backup';
import type {Session} from './security/service';
type DB=Prisma.TransactionClient;
export const identitySecurityEnabled=()=>process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED==='true';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
let runtime:Promise<BackupService>|undefined;
export async function securityRuntime():Promise<BackupService>{
 if(!identitySecurityEnabled())throw Error('Identity security disabled');
 if(process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE==='disabled')throw Error('IDENTITY_SECURITY_MANAGEMENT_UNAVAILABLE');
 if(!runtime)runtime=(async()=>{
  const {Pool}=await import('pg'),{BackupService}=await import('./security/backup'),{loadKeys}=await import('./security/keys');
  const origin=new URL(process.env.CARGOPILOT_IDENTITY_ORIGIN??'');
  if(origin.origin!==process.env.CARGOPILOT_IDENTITY_ORIGIN||origin.protocol!=='https:'&&origin.hostname!=='localhost')throw Error('Identity origin unavailable');
  const rp=process.env.CARGOPILOT_IDENTITY_RP_ID??'';
  if(!rp||origin.hostname!==rp&&!origin.hostname.endsWith('.'+rp))throw Error('Identity RP unavailable');
  const pool=new Pool({connectionString:process.env.DATABASE_URL,max:6,connectionTimeoutMillis:2000,
   options:'-c statement_timeout=5000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=7000'});
  try{const version=await pool.query('SELECT version FROM identity_security.schema_version');if(version.rows[0]?.version!==3)throw Error('Identity schema unavailable');
   const {identityDelivery}=await import('./security/delivery'),sink=process.env.CARGOPILOT_IDENTITY_MAIL_SINK??'';
   return new BackupService(pool,{url:process.env.DATABASE_URL!,run:'application',origin:origin.origin,rp,sink,
    ...identityDelivery(origin.origin,sink),csrfKey:randomBytes(32),keys:await loadKeys(process.env.CARGOPILOT_IDENTITY_KEYRING??'')});
  }catch(error){await pool.end();throw error;}
 })().catch(error=>{runtime=undefined;throw error;});
 return runtime;
}
export type Assurance={authTime:Date;methods:string[];version:number;stamp:string;absolute:Date;idle:Date};
export function assertBusinessIdentityState(state:{maintenance_state?:string|null;maintenance_version?:string|null}){
 if(state.maintenance_version!=null&&(state.maintenance_state!=='clear'||! /^[1-9][0-9]*$/.test(String(state.maintenance_version))))throw Error('Identity maintenance required');
}
export async function lockedIdentityState(tx:DB,userId:string){
 const rows=await tx.$queryRaw<Array<{security_version:number;required_mfa:boolean;maintenance_state:string|null;maintenance_version:string|null}>>(Prisma.sql`
 SELECT security_version,required_mfa,to_jsonb(u)->>'maintenance_state' AS maintenance_state,to_jsonb(u)->>'maintenance_version' AS maintenance_version FROM identity_security.user_state u WHERE user_id=${userId}::uuid FOR UPDATE`);
 if(rows.length!==1)throw Error('Identity state unavailable');assertBusinessIdentityState(rows[0]);return rows[0];
}
export async function passwordAssurance(tx:DB,userId:string,passwordHash:string):Promise<Assurance>{
 const state=await lockedIdentityState(tx,userId);if(state.required_mfa)throw Error('MFA continuation required');
 const now=new Date();return {authTime:now,methods:['pwd'],version:state.security_version,stamp:hash(passwordHash),absolute:new Date(+now+30*86400000),idle:new Date(+now+30*86400000)};
}
export async function startMfa(userId:string,passwordHash:string,membershipId:string){
 const service=await securityRuntime();
 const session=await service.tx(async db=>{
  const state=(await db.query("SELECT security_version,required_mfa,to_jsonb(u)->>'maintenance_state' AS maintenance_state,to_jsonb(u)->>'maintenance_version' AS maintenance_version FROM identity_security.user_state u WHERE user_id=$1 FOR UPDATE",[userId])).rows[0];
  const current=(await db.query('SELECT password FROM public."User" WHERE id=$1',[userId])).rows[0];
  if(!state||!state.required_mfa||current?.password!==passwordHash)throw Error('Identity state changed');
  assertBusinessIdentityState(state);
  const factors=await db.query(`SELECT id::text FROM identity_security.authenticator WHERE user_id=$1 AND enabled=true
    UNION ALL SELECT id::text FROM identity_security.totp_factor WHERE user_id=$1 AND state='active' LIMIT 1`,[userId]);
  return service.createSession(db,userId,state.security_version,factors.rowCount?'primary':'enrollment',hash(passwordHash),new Date(),['pwd'],membershipId);
 });
 const info=await service.info(session.token);
 return {code:'MFA_REQUIRED' as const,continuation:{contract:'identity.v1' as const,token:session.token,context:session.id,stage:session.stage,methods:[...new Set(info.factors.map(f=>f.type))],expiresInSeconds:300}};
}
export async function claimMfa(tx:DB,token:string,userId:string,membershipId:string,passwordHash:string):Promise<Assurance>{
 const state=await lockedIdentityState(tx,userId);
 const rows=await tx.$queryRaw<Session[]>(Prisma.sql`SELECT * FROM identity_security.session WHERE digest=${hash(token)} AND user_id=${userId}::uuid FOR UPDATE`);
 const s=rows[0],now=Date.now();if(!s)throw Error('MFA continuation invalid');
 const lifecycle=s as Session&{expires_at:Date;revoked_at:Date|null};
 if(s.stage!=='identity'||s.selected_membership!==membershipId||s.version!==state.security_version||s.credential_stamp!==hash(passwordHash)
  ||!s.mfa_at||!s.methods.some(m=>['totp','webauthn'].includes(m))||s.methods.includes('recovery-code')
  ||s.business_claimed_at||+lifecycle.expires_at<=now||lifecycle.revoked_at!==null
  ||+s.primary_at+300000<=now)throw Error('MFA continuation invalid or consumed');
 await tx.$executeRaw`UPDATE identity_security.session SET business_claimed_at=clock_timestamp() WHERE id=${s.id}::uuid`;
 return {authTime:s.primary_at,methods:s.methods,version:s.version,stamp:s.credential_stamp,absolute:new Date(+s.primary_at+8*3600000),idle:new Date(now+1800000)};
}
export async function persistAssurance(tx:DB,sessionId:string,a:Assurance){
 const end=new Date(Math.min(+a.absolute,+a.idle));
 await tx.$executeRaw`UPDATE "UserRefreshSession" SET "authenticationTime"=${a.authTime},"authenticationMethods"=${a.methods}::text[],
 "identitySecurityVersion"=${a.version},"credentialStamp"=${a.stamp},"absoluteExpiresAt"=${a.absolute},"idleExpiresAt"=${a.idle},
 "expiresAt"=LEAST("expiresAt",${end}) WHERE id=${sessionId}::uuid`;
}
export async function readAssurance(tx:DB,userId:string,sessionId:string,passwordHash:string):Promise<Assurance>{
 const state=await lockedIdentityState(tx,userId);
 const rows=await tx.$queryRaw<Array<{authenticationTime:Date;authenticationMethods:string[];identitySecurityVersion:number;credentialStamp:string;absoluteExpiresAt:Date;idleExpiresAt:Date}>>(Prisma.sql`
 SELECT "authenticationTime","authenticationMethods","identitySecurityVersion","credentialStamp","absoluteExpiresAt","idleExpiresAt"
 FROM "UserRefreshSession" WHERE id=${sessionId}::uuid AND "userId"=${userId}::uuid`);
 const r=rows[0],now=Date.now();
 if(!r?.authenticationTime||!r.authenticationMethods?.includes('pwd')||r.authenticationMethods.includes('recovery-code')||r.identitySecurityVersion!==state.security_version
  ||r.credentialStamp!==hash(passwordHash)||+r.absoluteExpiresAt<=now||+r.idleExpiresAt<=now
  ||state.required_mfa&&!r.authenticationMethods.some(m=>['webauthn','totp'].includes(m)))throw Error('Refresh session requires fresh login');
 return {authTime:r.authenticationTime,methods:r.authenticationMethods,version:r.identitySecurityVersion,stamp:r.credentialStamp,absolute:r.absoluteExpiresAt,
  idle:new Date(Math.min(+r.absoluteExpiresAt,now+(state.required_mfa?1800000:30*86400000)))};
}
export async function identityHint(token:string){
 if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error('Invalid continuation');const service=await securityRuntime();
 const row=(await service.pool.query('SELECT user_id,selected_membership FROM identity_security.session WHERE digest=$1',[hash(token)])).rows[0];
 if(!row?.selected_membership)throw Error('Invalid continuation');return row as {user_id:string;selected_membership:string};
}
