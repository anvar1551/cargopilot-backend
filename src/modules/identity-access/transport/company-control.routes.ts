import type {FastifyPluginAsync} from 'fastify';
import {z} from 'zod';
import {CompanyControlService} from '../application/company-control/service';
import {PrivilegedMaintenanceService} from '../application/company-control/maintenance';
import {ManagerDelegationService} from '../application/company-control/managers';
import {Denied,securityActionSchema} from '../application/security/service';
import {createAbuseRateLimitPreHandler,type AbuseRateLimiter} from '../../../shared/http/abuseRateLimit';
const COOKIE='__Host-cargopilot-control';
const cookie=(token:string,seconds=900)=>`${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
export const companyControlRoutes:FastifyPluginAsync<{rateLimiter:AbuseRateLimiter;service?:CompanyControlService}>=async(app,options)=>{
 // Disabled is an explicit deny, with no pool/key/outbox initialization.
 if(process.env.CARGOPILOT_CONTROL_ENABLED!=='true'){
  app.all('/control/*',async(_req,reply)=>reply.code(404).send({error:'Control plane unavailable'}));return;
 }
 let instance=options.service;
 async function service(){
  if(instance)return instance;
  // Separate least-privilege pool; shared identity/security and delivery implementation.
  // This candidate intentionally has no live-mail mode or inherited SMTP fallback.
  instance=await (await import('../application/company-control/runtime')).controlRuntime();return instance;
 }
 app.addHook('onRequest',createAbuseRateLimitPreHandler({purpose:'company-control',limit:120,windowMs:60000,limiter:options.rateLimiter,identities:req=>['ip:'+req.ip]}));
 app.addHook('onSend',async(_req,reply)=>{reply.header('Cache-Control','no-store').header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff');});
 app.setErrorHandler((error,req,reply)=>reply.code(error instanceof Denied?error.status:error instanceof z.ZodError?400:503)
  .send({error:error instanceof Denied?error.code:'Control operation unavailable',correlationId:req.id}));
 const extract=(req:{headers:{cookie?:string}})=>{
  const token=req.headers.cookie?.split(';').map(v=>v.trim()).find(v=>v.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);
  if(!token||!/^[A-Za-z0-9_-]{43}$/.test(token))throw new Denied('session',401);return token;
 };
 app.addHook('preHandler',async(req)=>{
  if(req.method==='GET')return;
  const s=await service();if(req.headers.origin!==s.config.origin)throw new Denied('origin');
  if(!req.headers['content-type']?.startsWith('application/json'))throw new Denied('content_type',415);
  const unauth=['/control/login','/control/new/begin','/control/new/complete','/control/maintenance/login','/control/maintenance/recover'].some(p=>req.url.split('?')[0].endsWith(p));
  if(!unauth)s.checkCsrf(extract(req),req.headers['x-csrf-token']);
 });
 async function respond(reply:import('fastify').FastifyReply,result:any){
  const session=result?.session??(result?.token?result:null);
  if(session){reply.header('Set-Cookie',cookie(session.token));return {stage:session.stage,businessAccess:false};}
  return result;
 }
 app.post('/control/login',{bodyLimit:4096,preHandler:createAbuseRateLimitPreHandler({purpose:'control-login',limit:10,windowMs:60000,limiter:options.rateLimiter,
  identities:req=>['ip:'+req.ip,'email:'+String((req.body as {email?:string}|null)?.email??'').trim().toLowerCase()]})},async(req,reply)=>{
  const body=z.object({email:z.string().max(254),password:z.string().max(256),realm:z.enum(['bootstrap','invitation','platform','owner','manager','manager_invitation']),authorization:z.string().max(100).optional()}).strict().parse(req.body);
  return respond(reply,await (await service()).signIn(body));
 });
 app.post('/control/new/begin',{bodyLimit:4096},async req=>(await service()).beginNew(z.object({authorization:z.string().max(100)}).strict().parse(req.body).authorization));
 app.post('/control/new/complete',{bodyLimit:4096},async(req,reply)=>{
  const b=z.object({authorization:z.string().max(100),enrollment:z.uuid(),proof:z.string().max(100),name:z.string().max(120),password:z.string().max(256)}).strict().parse(req.body);
  return respond(reply,await (await service()).completeNew(b.authorization,b.enrollment,b.proof,b.name,b.password));
 });
 app.get('/control/info',async req=>{const token=extract(req),s=await service();return {...await s.info(token),...await s.status(token)};});
 app.get('/control/companies',async req=>{const q=z.object({cursor:z.uuid().optional()}).strict().parse(req.query);return (await service()).companies(extract(req),q.cursor);});
 app.get('/control/review',async req=>(await service()).review(extract(req)));
 app.post('/control/logout',async(req,reply)=>{const r=await (await service()).logout(extract(req));reply.header('Set-Cookie',cookie('',0));return r;});
 app.post('/control/action/options',async req=>(await service()).actionOptions(extract(req),req.body));
 app.post('/control/action/verify',{bodyLimit:32768},async req=>{const b=z.object({ceremonyId:z.uuid(),response:z.record(z.string(),z.unknown())}).strict().parse(req.body);
  return (await service()).actionVerify(extract(req),b.ceremonyId,b.response as never);});
 app.post('/control/command',{bodyLimit:8192},async req=>{const b=z.object({action:z.unknown(),approvalId:z.uuid()}).strict().parse(req.body);return (await service()).command(extract(req),b.action,b.approvalId);});
 app.post('/control/result',async req=>(await service()).result(extract(req),z.object({operationId:z.uuid()}).strict().parse(req.body).operationId));
 const managers=async()=>{const s=await service();if(!(s instanceof ManagerDelegationService))throw new Denied('manager_delegation_unavailable',503);return s;};
 app.get('/control/managers',async req=>{const q=z.object({cursor:z.uuid().optional()}).strict().parse(req.query);return (await managers()).managerInventory(extract(req),q.cursor);});
 app.post('/control/managers/options',async req=>(await managers()).managerOptions(extract(req),req.body));
 app.post('/control/managers/verify',{bodyLimit:32768},async req=>{const b=z.object({ceremonyId:z.uuid(),response:z.record(z.string(),z.unknown())}).strict().parse(req.body);return (await managers()).actionVerify(extract(req),b.ceremonyId,b.response as never);});
 app.post('/control/managers/command',async req=>{const b=z.object({action:z.unknown(),approvalId:z.uuid()}).strict().parse(req.body);return (await managers()).managerCommand(extract(req),b.action,b.approvalId);});
 const v2=async()=>{const s=await service();if(!(s instanceof PrivilegedMaintenanceService))throw new Denied('maintenance_unavailable',503);return s;};
 const entryLimit=createAbuseRateLimitPreHandler({purpose:'privileged-primary',limit:10,windowMs:60000,limiter:options.rateLimiter,
  identities:req=>['ip:'+req.ip,'email:'+String((req.body as {email?:string}|null)?.email??'').trim().toLowerCase()]});
 app.post('/control/maintenance/login',{bodyLimit:4096,preHandler:entryLimit},async(req,reply)=>{
  const b=z.object({email:z.string().max(254),password:z.string().max(256),companyId:z.uuid().optional()}).strict().parse(req.body);
  return respond(reply,await (await v2()).maintenanceLogin(b.email,b.password,b.companyId));});
 app.post('/control/maintenance/recover',{bodyLimit:4096,preHandler:entryLimit},async(req,reply)=>{
  const b=z.object({email:z.string().max(254),password:z.string().max(256),code:z.string().max(100),operationId:z.uuid(),companyId:z.uuid().optional()}).strict().parse(req.body);
  return respond(reply,await (await v2()).recoverPrivileged(b));});
 app.get('/control/maintenance/status',async req=>(await v2()).maintenanceStatus(extract(req)));
 app.post('/control/maintenance/repair/options',async req=>(await v2()).repairOptions(extract(req),req.body));
 app.post('/control/maintenance/repair/verify',{bodyLimit:32768},async req=>{const b=z.object({ceremonyId:z.uuid(),response:z.record(z.string(),z.unknown())}).strict().parse(req.body);return (await v2()).actionVerify(extract(req),b.ceremonyId,b.response as never);});
 app.post('/control/maintenance/repair/begin',async(req,reply)=>{const b=z.object({action:z.unknown(),approvalId:z.uuid()}).strict().parse(req.body);return respond(reply,await (await v2()).beginRepair(extract(req),b.action,b.approvalId));});
 app.post('/control/maintenance/candidate/options',async req=>(await v2()).candidateOptions(extract(req)));
 app.post('/control/maintenance/candidate/confirm',{bodyLimit:32768},async req=>{const b=z.object({ceremonyId:z.uuid(),response:z.record(z.string(),z.unknown())}).strict().parse(req.body);return (await v2()).candidateConfirm(extract(req),b.ceremonyId,b.response as never);});
 app.post('/control/maintenance/proof/options',async req=>{const b=z.object({purpose:z.enum(['codes','complete'])}).strict().parse(req.body);return (await v2()).maintenanceProofOptions(extract(req),b.purpose);});
 app.post('/control/maintenance/proof/verify',{bodyLimit:32768},async req=>{const b=z.object({ceremonyId:z.uuid(),response:z.record(z.string(),z.unknown())}).strict().parse(req.body);return (await v2()).maintenanceProofVerify(extract(req),b.ceremonyId,b.response as never);});
 app.post('/control/maintenance/codes/generate',async req=>{const b=z.object({proofId:z.uuid()}).strict().parse(req.body);return (await v2()).maintenanceCodes(extract(req),b.proofId);});
 app.post('/control/maintenance/codes/acknowledge',async req=>{const b=z.object({setId:z.uuid(),saved:z.literal(true)}).strict().parse(req.body);return (await v2()).maintenanceAcknowledge(extract(req),b.setId);});
 app.get('/control/maintenance/review-intent',async req=>(await v2()).reviewIntent(extract(req)));
 app.post('/control/maintenance/review',async req=>{const b=z.object({payload:z.unknown(),signature:z.string().max(100)}).strict().parse(req.body);return (await v2()).submitMaintenanceReview(extract(req),b.payload as never,b.signature);});
 app.post('/control/maintenance/complete',async req=>{const b=z.object({operationId:z.uuid(),proofIds:z.array(z.uuid()).max(2),reviewId:z.uuid()}).strict().parse(req.body);return (await v2()).finishMaintenance(extract(req),b.operationId,b.proofIds,b.reviewId);});
 // Reuse the exact shared factor implementations, never a control-plane variant of crypto.
 app.post('/control/security/:method',{bodyLimit:32768},async(req,reply)=>{
  const method=z.object({method:z.enum(['email-begin','email-complete','options','verify','totp-options','totp-verify','passkey-prepare','passkey-confirm','totp-add','totp-confirm','codes-generate','codes-acknowledge'])}).parse(req.params).method;
  const token=extract(req),s=await service(),b=req.body as any;let r:unknown;
  const context=await s.status(token);
  if(context.realm==='maintenance'||context.realm==='maintenance_entry'&&!['options','verify'].includes(method))throw new Denied('maintenance_entry_only');
  const action=()=>securityActionSchema.parse(b.action);
  switch(method){
   case 'email-begin':r=await s.emailBegin(token);break;
   case 'email-complete':r=await s.emailComplete(token,z.uuid().parse(b.ceremonyId),z.string().max(100).parse(b.code));break;
   case 'options':r=await s.options(token,z.enum(['passkey.enroll.v1','passkey.login.v1','security.manage.v1']).parse(b.purpose),b.action? action():undefined);break;
   case 'verify':r=await s.verify(token,z.uuid().parse(b.ceremonyId),z.enum(['passkey.enroll.v1','passkey.login.v1','security.manage.v1']).parse(b.purpose),b.response);break;
   case 'totp-options':r=await s.totpOptions(token,b.action?action():undefined);break;
   case 'totp-verify':r=await s.totpVerify(token,z.uuid().parse(b.ceremonyId),z.uuid().parse(b.factorId),z.string().regex(/^\d{6}$/).parse(b.code),!!b.stepUp);break;
   case 'passkey-prepare':r=await s.passkeyPrepare(token,z.uuid().parse(b.approvalId),action());break;
   case 'passkey-confirm':r=await s.passkeyConfirm(token,z.uuid().parse(b.ceremonyId),b.response);break;
   case 'totp-add':r=await s.addTotp(token,z.uuid().parse(b.operationId),z.uuid().parse(b.approvalId),action());break;
   case 'totp-confirm':r=await s.confirmTotp(token,z.uuid().parse(b.operationId),z.uuid().parse(b.factorId),z.string().regex(/^\d{6}$/).parse(b.code));break;
   case 'codes-generate':r=await s.generateCodes(token,z.uuid().parse(b.approvalId),action());break;
   case 'codes-acknowledge':r=await s.acknowledgeCodes(token,z.uuid().parse(b.setId),z.literal(true).parse(b.saved));break;
  }
  return respond(reply,r);
 });
};
