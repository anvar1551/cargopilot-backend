import type {FastifyPluginAsync} from 'fastify';
import {z} from 'zod';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import {securityRuntime,identitySecurityEnabled} from '../application/mfa-runtime';
import {completeMfaSession} from '../application/auth.service';
import {fastifyAuth} from './fastify-auth';
import type {Purpose,SecurityAction} from '../application/security/service';
import {createAbuseRateLimitPreHandler,type AbuseRateLimiter} from '../../../shared/http/abuseRateLimit';

// No cookie credentials here: BFF keeps this proof server-side; native holds it only in memory.
const continuation=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const op=z.object({operationId:z.uuid()}).strict();
const purpose=z.enum(['passkey.enroll.v1','passkey.login.v1','security.manage.v1']);
const securityRoutes:FastifyPluginAsync<{rateLimiter:AbuseRateLimiter;startMailWorker?:boolean}>=async(app,options)=>{
 if(!identitySecurityEnabled())return;
 // Admission/version/session assurance remains enabled independently of management availability.
 // No private-sink fallback, unusable notification queue or enrollment without verified delivery.
 if(process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE==='disabled'){
  const unavailable:import('fastify').RouteHandlerMethod=async(req,reply)=>reply.code(503).send({
   code:'IDENTITY_SECURITY_UNAVAILABLE',error:'Identity security management and MFA continuation are unavailable until verified delivery is configured.',correlationId:req.id});
  app.all('/identity/*',{bodyLimit:32768},unavailable);
  app.all('/mfa/*',{bodyLimit:32768},unavailable);
  return;
 }
 // Enabled application runtime owns only this bounded security outbox dispatcher.
 // Fixtures disable it and drive the same method explicitly; no unrelated worker is enabled.
 if(options.startMailWorker!==false){
  let busy=false;const timer=setInterval(()=>{if(busy)return;busy=true;
   void securityRuntime().then(s=>s.deliverNotifications()).catch(()=>app.log.warn('Identity notification delivery unconfirmed')).finally(()=>{busy=false;});
  },5000);timer.unref();app.addHook('onClose',async()=>{clearInterval(timer);});
 }
 app.addHook('onRequest',createAbuseRateLimitPreHandler({purpose:'identity-security-ip',limit:120,windowMs:60000,limiter:options.rateLimiter,identities:req=>['ip:'+req.ip]}));
 app.addHook('preHandler',createAbuseRateLimitPreHandler({purpose:'identity-security-session',limit:60,windowMs:60000,limiter:options.rateLimiter,
  identities:req=>['proof:'+String((req.body as {continuation?:string}|null)?.continuation??req.ip)]}));
 const {securityActionSchema,Denied}=await import('../application/security/service');
 app.setErrorHandler((error,req,reply)=>{const known=error instanceof Denied;
  if(process.env.NODE_ENV==='test'&&process.env.CARGOPILOT_IDENTITY_SECURITY_DIAGNOSTICS==='true'&&!known){
    const diagnostic=error instanceof Error?error:new Error('Unavailable');
    const message=diagnostic.message;console.warn(JSON.stringify({event:'identity_operation_unavailable',correlationId:req.id,
      errorType:diagnostic.name,code:'code' in diagnostic?String(diagnostic.code):undefined,reason:message.match(/permission denied for (?:table|schema) [A-Za-z_]+/)?.[0]??
        ['MFA_ASSURANCE_REQUIRED','IDENTITY_ASSURANCE_REQUIRED','MFA membership changed','MFA membership no longer eligible','MFA continuation invalid or consumed'].find(m=>message.includes(m))??'unavailable',
      source:String(diagnostic.stack).match(/(?:mfa-runtime|auth\.service|backup|service)\.ts:\d+:\d+/)?.[0]}));
  }
  reply.code(known?error.status:error instanceof z.ZodError?400:503)
  .send({error:known?error.code:'Identity operation unavailable',correlationId:req.id});});
 const proof=(value:unknown)=>z.object({continuation}).passthrough().parse(value).continuation;
 app.post('/mfa/complete',{bodyLimit:32768},async req=>completeMfaSession(z.object({continuation}).strict().parse(req.body).continuation));
 app.post('/mfa/totp',{bodyLimit:16384},async req=>{
  const b=z.object({continuation,context:z.uuid(),code:z.string().regex(/^\d{6}$/)}).strict().parse(req.body),s=await securityRuntime();
  const info=await s.info(b.continuation);if(info.sessionId!==b.context||info.stage!=='primary')throw new Denied('context',409);
  const factor=info.factors.find(f=>f.type==='totp');if(!factor)throw new Denied('MFA_METHOD_UNSUPPORTED');
  const options=await s.totpOptions(b.continuation),result=await s.totpVerify(b.continuation,options.ceremonyId,factor.id,b.code);
  if(!result.session)throw new Denied('totp_proof');return completeMfaSession(result.session.token);
 });
 app.post('/identity/open',{preHandler:fastifyAuth(),bodyLimit:16384},async req=>{
  const b=z.object({password:z.string().max(256).optional()}).strict().parse(req.body??{}),s=await securityRuntime();
  const actor=req.user!,claims=jwt.verify(String(req.headers.authorization).slice(7),process.env.JWT_SECRET!) as {sid:string};
  let verifiedHash:string|undefined;
  if(b.password){const r=(await s.pool.query('SELECT password FROM public."User" WHERE id=$1',[actor.id])).rows[0];if(!r||!await bcrypt.compare(b.password,r.password))throw new Denied('credentials',401);verifiedHash=r.password;}
  const opened=await s.tx(async db=>{
    const state=(await db.query('SELECT * FROM identity_security.user_state WHERE user_id=$1 FOR UPDATE',[actor.id])).rows[0];
    const r=(await db.query(`SELECT r.*,p.password FROM public."UserRefreshSession" r JOIN public."User" p ON p.id=r."userId"
      WHERE r.id=$1 AND r."userId"=$2 AND r."companyMembershipId"=$3 AND r."revokedAt" IS NULL AND r."expiresAt">clock_timestamp()`,[claims.sid,actor.id,actor.companyMembershipId])).rows[0];
    if(!state||!r||verifiedHash&&verifiedHash!==r.password)throw new Denied('session',401);
    const methods:string[]=r.authenticationMethods??[],mfa=methods.some(m=>['webauthn','totp'].includes(m));
    const keys=(await db.query(`SELECT id::text FROM identity_security.authenticator WHERE user_id=$1 AND enabled=true
      UNION ALL SELECT id::text FROM identity_security.totp_factor WHERE user_id=$1 AND state='active' LIMIT 1`,[actor.id])).rowCount;
    const authTime=verifiedHash?new Date():r.authenticationTime as Date;
    if(!mfa&&(!authTime||+authTime+300000<=Date.now()))throw new Denied('PRIMARY_REAUTHENTICATION_REQUIRED',401);
    const stage=keys?mfa&&!verifiedHash?'identity':'primary':state.required_mfa?'primary':'enrollment';
    const created=await s.createSession(db,actor.id,state.security_version,stage,r.credentialStamp,authTime,
      stage==='identity'?methods:['pwd'],actor.companyMembershipId,stage==='identity'?r.authenticationTime:null);
    // A business-cookie bridge is not another login proof and cannot reset absolute limits.
    await db.query('UPDATE identity_security.session SET business_claimed_at=clock_timestamp(),business_session_id=$2 WHERE id=$1',[created.id,claims.sid]);
    return created;
  });return {continuation:{contract:'identity.v1',token:opened.token,context:opened.id,stage:opened.stage},businessAccess:false};
 });
 app.post('/identity/info',async req=>{const s=await securityRuntime();return s.info(proof(req.body));});
 app.post('/identity/logout',async req=>{const s=await securityRuntime();return s.logout(proof(req.body));});
 app.post('/identity/options',async req=>{const b=z.object({continuation,purpose,action:securityActionSchema.optional()}).strict().parse(req.body);
  return (await securityRuntime()).options(b.continuation,b.purpose as Purpose,b.action);});
 app.post('/identity/verify',async req=>{const b=z.object({continuation,purpose,ceremonyId:z.uuid(),response:z.record(z.string(),z.unknown())}).strict().parse(req.body);
  const r=await (await securityRuntime()).verify(b.continuation,b.ceremonyId,b.purpose,b.response as never);
  return r.session?{authenticated:true,continuation:{contract:'identity.v1',token:r.session.token,context:r.session.id,stage:r.session.stage}}:r;});
 app.post('/identity/email/begin',async req=>(await securityRuntime()).emailBegin(proof(req.body)));
 app.post('/identity/email/complete',async req=>{const b=z.object({continuation,ceremonyId:z.uuid(),code:z.string().max(100)}).strict().parse(req.body);return (await securityRuntime()).emailComplete(b.continuation,b.ceremonyId,b.code);});
 app.post('/identity/totp/options',async req=>{const b=z.object({continuation,action:securityActionSchema.optional()}).strict().parse(req.body);return (await securityRuntime()).totpOptions(b.continuation,b.action);});
 app.post('/identity/totp/verify',async req=>{const b=z.object({continuation,ceremonyId:z.uuid(),factorId:z.uuid(),code:z.string().regex(/^\d{6}$/),stepUp:z.boolean().default(false)}).strict().parse(req.body);
  const r=await (await securityRuntime()).totpVerify(b.continuation,b.ceremonyId,b.factorId,b.code,b.stepUp);
  return r.session?{authenticated:true,continuation:{contract:'identity.v1',token:r.session.token,context:r.session.id,stage:r.session.stage}}:r;});
 const actionBody=z.object({continuation,approvalId:z.uuid(),action:securityActionSchema}).strict();
 app.post('/identity/totp/add',async req=>{const b=actionBody.parse(req.body);return (await securityRuntime()).addTotp(b.continuation,b.action.operationId,b.approvalId,b.action);});
 app.post('/identity/enrollment/totp',async req=>{const b=op.extend({continuation,context:z.uuid()}).strict().parse(req.body),s=await securityRuntime();
  const info=await s.info(b.continuation);if(info.sessionId!==b.context||info.stage!=='enrollment')throw new Denied('context',409);
  return s.addTotp(b.continuation,b.operationId);});
 app.post('/identity/totp/confirm',async req=>{const b=op.extend({continuation,factorId:z.uuid(),code:z.string().regex(/^\d{6}$/)}).parse(req.body);return (await securityRuntime()).confirmTotp(b.continuation,b.operationId,b.factorId,b.code);});
 app.post('/identity/passkeys/prepare',async req=>{const b=actionBody.parse(req.body);return (await securityRuntime()).passkeyPrepare(b.continuation,b.approvalId,b.action);});
 app.post('/identity/passkeys/confirm',async req=>{const b=z.object({continuation,ceremonyId:z.uuid(),response:z.record(z.string(),z.unknown())}).strict().parse(req.body);return (await securityRuntime()).passkeyConfirm(b.continuation,b.ceremonyId,b.response as never);});
 app.post('/identity/factor/remove',async req=>{const b=actionBody.parse(req.body);return (await securityRuntime()).removeFactor(b.continuation,b.approvalId,b.action);});
 app.post('/identity/codes/generate',async req=>{const b=actionBody.parse(req.body);return (await securityRuntime()).generateCodes(b.continuation,b.approvalId,b.action);});
 app.post('/identity/codes/acknowledge',async req=>{const b=z.object({continuation,setId:z.uuid(),saved:z.literal(true)}).strict().parse(req.body);return (await securityRuntime()).acknowledgeCodes(b.continuation,b.setId,b.saved);});
 app.post('/identity/recovery/begin',async req=>{const b=op.extend({continuation,code:z.string().regex(/^[A-Za-z0-9_-]{32}$/)}).parse(req.body);
  const r=await (await securityRuntime()).recover(b.continuation,b.operationId,b.code);return {continuation:{contract:'identity.v1',token:r.session.token,context:r.session.id,stage:'recovery'},businessAccess:false};});
 app.post('/identity/recovery/replace',async req=>{const b=op.extend({continuation}).parse(req.body),s=await securityRuntime();
  if((await s.info(b.continuation)).stage!=='recovery')throw new Denied('recovery_required');return s.addTotp(b.continuation,b.operationId);});
 app.post('/identity/result',async req=>{const b=op.extend({continuation}).parse(req.body);return (await securityRuntime()).result(b.continuation,b.operationId);});
 app.post('/identity/sessions',async req=>(await securityRuntime()).sessions(proof(req.body)));
 app.post('/identity/sessions/revoke',async req=>{const b=z.object({continuation,sessionId:z.uuid()}).strict().parse(req.body);return (await securityRuntime()).revokeSession(b.continuation,b.sessionId);});
 app.post('/identity/notifications',async req=>(await securityRuntime()).notifications(proof(req.body)));
 // Use existing route admission limits plus per-identity ceremony attempts; bound all new bodies.
 app.addHook('onRequest',async(req,reply)=>{if(Number(req.headers['content-length']??0)>32768)return reply.code(413).send({error:'Input too large'});});
};
export default securityRoutes;
