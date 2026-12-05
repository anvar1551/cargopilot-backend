import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { randomUUID, randomBytes } from 'crypto';
import bcrypt from 'bcryptjs';
import Fastify from 'fastify';
import { createTenantDemoFixture } from '../../src/modules/tenancy/demo-fixtures';
import { persistTenantDemoFixture } from '../tenancy/postgres-fixture.persistence';
import authRoutes from '../../src/modules/identity-access/transport/fastify-routes';
import { passwordRecoveryRoutes } from '../../src/modules/identity-access/transport/password-recovery.routes';
import { processSecurityMail } from '../../src/modules/identity-access/application/password-recovery/service';
import { RecoveryConfig, validateRecoveryConfig } from '../../src/modules/identity-access/application/password-recovery/config';
import { createAbuseRateLimiter, BoundedLocalRateLimitStore } from '../../src/shared/http/abuseRateLimit';
import * as locks from '../../src/modules/identity-access/application/credential-lock';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { deliverSecurityMail } from '../../src/modules/identity-access/application/password-recovery/mail';
import { initRealtimeHub, emitDriverUnreadCount } from '../../src/modules/realtime-core/realtimeHub';
import { io as socketClient } from 'socket.io-client';

jest.mock('../../src/config/prismaClient', () => ({ __esModule:true, default:new Proxy({}, { get:(_t,k)=>{const v=(db as any)[k];return typeof v==='function'?v.bind(db):v;} }) }));
jest.mock('../../src/config/redis', () => ({getRedisClient:async()=>null,getRedisPrefix:()=> 'recovery-disposable'}));
jest.setTimeout(60000);
const url=process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL!,run=process.env.CARGOPILOT_WORKER_RUN_ID!;
if(!url || !/^[a-f0-9]{12}$/.test(run) || new URL(url).hostname!=='127.0.0.1' || new URL(url).pathname!=='/cp_worker_'+run) throw Error('Owned disposable database required');
const fixture=createTenantDemoFixture(),base=fixture.companyMemberships[0];
let db:PrismaClient;
const original='Disposable original credential only!', replacement='Disposable replacement credential only!';
const directory=mkdtempSync(join(tmpdir(),'cp-standard-recovery-'));
beforeAll(async()=>{
  const pool=new Pool({connectionString:url}),c=await pool.connect();
  try{if(!(await c.query('SELECT id FROM "Tenant" WHERE id=$1',[fixture.tenants[0].id])).rowCount)await persistTenantDemoFixture(c,{...fixture,invoices:[]});}finally{c.release();await pool.end();}
  db=new PrismaClient({adapter:new PrismaPg({connectionString:url,max:8})});
  process.env.JWT_SECRET=randomUUID()+randomUUID();process.env.REFRESH_TOKEN_SECRET=randomUUID()+randomUUID();
});
afterAll(async()=>{await db?.$disconnect();});
async function subject(){
  const user=await db.user.create({data:{name:'Disposable recovery subject',email:randomUUID()+'@example.invalid',password:await bcrypt.hash(original,12)}});
  const tm=await db.tenantMembership.create({data:{tenantId:base.tenantId,userId:user.id,status:'active'}});
  const m=await db.companyMembership.create({data:{tenantId:base.tenantId,companyId:base.companyId,userId:user.id,tenantMembershipId:tm.id,authorizationVersion:6}});
  await db.membershipScope.create({data:{membershipId:m.id,scopeType:'company',scopeRefId:base.companyId}});
  const config:RecoveryConfig={mode:'local-private',appUrl:'http://localhost:3000',localCompanyId:base.companyId,localEmails:[user.email],localDirectory:directory};
  return {user,m,config};
}
async function server(s:Awaited<ReturnType<typeof subject>>, config:RecoveryConfig|null=s.config){
  const app=Fastify({logger:false}); const limiter=createAbuseRateLimiter({environment:'test',sharedStore:new BoundedLocalRateLimitStore(1000),localFallbackEnabled:false});
  await app.register(authRoutes,{prefix:'/api/auth',rateLimiter:limiter});
  await app.register(passwordRecoveryRoutes,{prefix:'/recovery',rateLimiter:limiter,recoveryConfig:config,startMailWorker:false});
  const address=await app.listen({host:'127.0.0.1',port:0});
  const request=(path:string,body?:unknown,token?:string)=>fetch(address+path,{method:body===undefined?'GET':'POST',headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  const login=async(password=original)=>{const r=await request('/api/auth/login',{email:s.user.email,password,companyMembershipId:s.m.id});expect(r.status).toBe(200);return await r.json() as {token:string;refreshToken:string};};
  return {app,request,login,address};
}
async function link(s:Awaited<ReturnType<typeof subject>>,h:Awaited<ReturnType<typeof server>>){
  expect((await h.request('/recovery/password-recovery/request',{email:s.user.email})).status).toBe(202);
  let value='';await processSecurityMail(db,s.config,async(_cfg,mail)=>{if(mail.email===s.user.email && mail.link)value=mail.link;});
  expect(value.startsWith('http://localhost:3000/reset-password#token=')).toBe(true);
  return new URLSearchParams(new URL(value).hash.slice(1)).get('token')!;
}
async function rejected(h:Awaited<ReturnType<typeof server>>,t:{token:string;refreshToken:string}){
  expect((await h.request('/api/auth/me',undefined,t.token)).status).toBe(401);
  expect((await h.request('/api/auth/refresh',{refreshToken:t.refreshToken})).status).toBe(401);
}
test('generic HTTP response; request leaves credentials and sessions unchanged; no unverified production mail',async()=>{
  const s=await subject(),h=await server(s);try{
    const live=await h.login();
    const a=await h.request('/recovery/password-recovery/request',{email:s.user.email});
    const b=await h.request('/recovery/password-recovery/request',{email:randomUUID()+'@example.invalid'});
    expect(a.status).toBe(b.status);expect(await a.json()).toEqual(await b.json());
    expect((await h.request('/api/auth/me',undefined,live.token)).status).toBe(200);
    expect((await db.user.findUniqueOrThrow({where:{id:s.user.id}})).password===s.user.password).toBe(true);
    const smtp:RecoveryConfig={mode:'smtp',appUrl:'https://app.example.test',smtp:{host:'smtp.example.test',port:587,user:'fixture',pass:'fixture',from:'security@example.test'}};
    const other=await server(s,smtp);try{await other.request('/recovery/password-recovery/request',{email:s.user.email});expect(await db.securityMailOutbox.count({where:{userId:s.user.id,deliveryMode:'smtp'}})).toBe(0);}finally{await other.app.close();}
  }finally{await h.app.close();}
});
test('single-use reset revokes real HTTP sessions, all links and preserves membership authority; notification contains no secrets',async()=>{
  const s=await subject(),h=await server(s);try{
    const tokens=await h.login(),before=await db.companyMembership.findUnique({where:{id:s.m.id},include:{scopes:true,roles:true}});
    const token=await link(s,h), second=await link(s,h);
    expect((await h.request('/recovery/password-recovery/reset',{token,newPassword:replacement})).status).toBe(200);
    await rejected(h,tokens);await h.login(replacement);
    for(const t of [token,second])expect((await h.request('/recovery/password-recovery/reset',{token:t,newPassword:original})).status).toBe(400);
    expect(await db.companyMembership.findUnique({where:{id:s.m.id},include:{scopes:true,roles:true}})).toEqual(before);
    const metadata=JSON.stringify({audit:await db.passwordRecoveryAudit.findMany({where:{userId:s.user.id}}),mail:await db.securityMailOutbox.findMany({where:{userId:s.user.id}})});
    expect([token,second,original,replacement,'$2b$'].some(v=>metadata.includes(v))).toBe(false);
    expect(await db.securityMailOutbox.count({where:{userId:s.user.id,purpose:'password-changed'}})).toBe(1);
  }finally{await h.app.close();}
});
test('invalid, expired, purpose-invalid, consumed and simultaneous use cannot reset twice; policy enforced',async()=>{
  const s=await subject(),h=await server(s);try{
    const token=await link(s,h);
    await expect(db.passwordRecoveryToken.updateMany({where:{userId:s.user.id},data:{purpose:'invitation'}})).rejects.toThrow();
    expect((await h.request('/recovery/password-recovery/reset',{token,newPassword:'short'})).status).toBe(400);
    expect((await h.request('/recovery/password-recovery/reset',{token:randomBytes(32).toString('base64url'),newPassword:replacement})).status).toBe(400);
    await db.passwordRecoveryToken.updateMany({where:{userId:s.user.id},data:{expiresAt:new Date(Date.now()-1),createdAt:new Date(Date.now()-1000000)}});
    expect((await h.request('/recovery/password-recovery/reset',{token,newPassword:replacement})).status).toBe(400);
    const fresh=await link(s,h);
    const results=await Promise.all([1,2].map(()=>h.request('/recovery/password-recovery/reset',{token:fresh,newPassword:replacement})));
    expect(results.map(r=>r.status).sort()).toEqual([200,400]);
    expect(await db.passwordRecoveryAudit.count({where:{userId:s.user.id,action:'PASSWORD_RESET'}})).toBe(1);
  }finally{await h.app.close();}
});
test('IP/address limits are generic and do not lock login; trusted origin ignores request Host',async()=>{
  const s=await subject(),h=await server(s);try{
    for(let i=0;i<16;i++){const r=await h.request('/recovery/password-recovery/request',{email:s.user.email});expect(r.status).toBe(i===15?429:202);}
    expect(await db.securityMailOutbox.count({where:{userId:s.user.id}})).toBe(3);
    await h.login();
    await processSecurityMail(db,s.config,async(_c,m)=>{if(m.link)expect(new URL(m.link).origin).toBe('http://localhost:3000');});
  }finally{await h.app.close();}
});
test('forged Host/forwarding headers cannot determine the delivered reset origin',async()=>{
  const s=await subject(),h=await server(s);try{
    const response=await fetch(h.address+'/recovery/password-recovery/request',{method:'POST',headers:{'Content-Type':'application/json',Host:'attacker.example.test','X-Forwarded-Host':'attacker.example.test','X-Forwarded-Proto':'https'},body:JSON.stringify({email:s.user.email})});
    expect(response.status).toBe(202);
    let delivered=false;await processSecurityMail(db,s.config,async(_c,m)=>{if(m.email===s.user.email){expect(new URL(m.link!).origin).toBe('http://localhost:3000');delivered=true;}});expect(delivered).toBe(true);
  }finally{await h.app.close();}
});
test.each(['reset-first','refresh-first','login-first'])('real HTTP %s race leaves no session from old credentials',async mode=>{
  const s=await subject(),h=await server(s);let release!:()=>void,hit!:()=>void,nextHit!:()=>void;
  const resumed=new Promise<void>(r=>release=r),reached=new Promise<void>(r=>hit=r),next=new Promise<void>(r=>nextHit=r);let spy:jest.SpyInstance|undefined;
  try{
    const tokens=await h.login(),token=await link(s,h),lock=locks.lockCredentialUser;let calls=0;
    spy=jest.spyOn(locks,'lockCredentialUser').mockImplementation(async(tx,id)=>{
      if(id!==s.user.id)return lock(tx,id);const turn=++calls;
      if(turn===1){if(mode==='reset-first'){hit();await resumed;return lock(tx,id);}const row=await lock(tx,id);hit();await resumed;return row;}
      nextHit();return lock(tx,id);
    });
    const oldRequest=mode==='login-first'?h.request('/api/auth/login',{email:s.user.email,password:original,companyMembershipId:s.m.id}):h.request('/api/auth/refresh',{refreshToken:tokens.refreshToken});
    await Promise.race([reached,new Promise((_,reject)=>setTimeout(()=>reject(Error('Race barrier timeout')),6000))]);
    const reset=h.request('/recovery/password-recovery/reset',{token,newPassword:replacement});
    if(mode==='reset-first'){expect((await reset).status).toBe(200);release();}
    else{await next;release();expect((await reset).status).toBe(200);}
    const result=await oldRequest;
    if(result.status===200)await rejected(h,await result.json() as any);else expect(result.status).toBe(401);
    spy.mockRestore();spy=undefined;await rejected(h,tokens);await h.login(replacement);
  }finally{release?.();spy?.mockRestore();await h.app.close();}
});
test('local sink is private file-only delivery; production rejects it and unsafe origin',async()=>{
  const s=await subject(),h=await server(s);try{
    expect(()=>validateRecoveryConfig(s.config,'production')).toThrow();
    expect(()=>validateRecoveryConfig({...s.config,appUrl:'http://attacker.test'},'test')).toThrow();
    expect(()=>validateRecoveryConfig({...s.config,appUrl:'http://localhost:3000/?next=evil'},'test')).toThrow();
    await h.request('/recovery/password-recovery/request',{email:s.user.email});
    // Windows ACL intentionally protected by fixture runner before actual file delivery.
    await processSecurityMail(db,s.config,async(_config,mail)=>{
      expect(mail.link?.includes('#token=')).toBe(true);expect(mail.link?.includes('?')).toBe(false);
    });
    expect((await h.request('/recovery/mailbox')).status).toBe(404);
    expect(await db.userSecurityEmail.count({where:{userId:s.user.id}})).toBe(0);
    expect(readdirSync(directory)).toEqual([]);
  }finally{await h.app.close();}
});
test('actual private sink stores the necessary link outside DB; notification is delivered separately',async()=>{
  const s=await subject(),h=await server(s);
  if(process.platform==='win32')execFileSync('icacls.exe',[directory,'/inheritance:r','/grant:r',`${process.env.USERDOMAIN}\\${process.env.USERNAME}:(OI)(CI)F`],{stdio:'pipe',windowsHide:true});
  try{
    await h.request('/recovery/password-recovery/request',{email:s.user.email});
    await processSecurityMail(db,s.config,deliverSecurityMail);
    const messages=readdirSync(directory).filter(f=>f.endsWith('.mail.json')).map(f=>JSON.parse(readFileSync(join(directory,f),'utf8')));
    const own=messages.find(m=>m.to===s.user.email);expect(!!own).toBe(true);
    const privateLink=own.text.match(/http:\/\/localhost:3000\/reset-password#token=[A-Za-z0-9_-]{43}/)?.[0];expect(!!privateLink).toBe(true);
    const token=new URLSearchParams(new URL(privateLink).hash.slice(1)).get('token');
    expect((await h.request('/recovery/password-recovery/reset',{token,newPassword:replacement})).status).toBe(200);
    await processSecurityMail(db,s.config,deliverSecurityMail);
    const sent=await db.securityMailOutbox.count({where:{userId:s.user.id,state:'sent'}});expect(sent).toBe(2);
  }finally{await h.app.close();}
});
test('protected realtime delivery and a new socket connection reject after HTTP reset',async()=>{
  const s=await subject(),h=await server(s),hub=initRealtimeHub(h.app.server,['http://localhost:3000']);
  let socket:ReturnType<typeof socketClient>|undefined,denied:ReturnType<typeof socketClient>|undefined;
  try{
    const session=await h.login(),token=await link(s,h);
    socket=socketClient(h.address,{auth:{token:session.token},transports:['websocket'],reconnection:false,extraHeaders:{Origin:'http://localhost:3000'}});
    await new Promise<void>((resolve,reject)=>{socket!.once('connect',resolve);socket!.once('connect_error',()=>reject(Error('Fixture socket admission failed')));});
    const context={id:s.user.id,tenantId:base.tenantId,tenantMembershipId:s.m.tenantMembershipId!,membershipId:s.m.id,companyMembershipId:s.m.id,companyId:base.companyId};
    const live=new Promise<void>(resolve=>socket!.once('driver:notifications:unread-count',()=>resolve()));await emitDriverUnreadCount(context);await live;
    expect((await h.request('/recovery/password-recovery/reset',{token,newPassword:replacement})).status).toBe(200);
    let delivered=false;socket.on('driver:notifications:unread-count',()=>{delivered=true;});
    const disconnected=new Promise<void>(resolve=>socket!.once('disconnect',()=>resolve()));await emitDriverUnreadCount(context);await disconnected;expect(delivered).toBe(false);
    denied=socketClient(h.address,{auth:{token:session.token},transports:['websocket'],reconnection:false});
    await new Promise<void>((resolve,reject)=>{denied!.once('connect_error',()=>resolve());denied!.once('connect',()=>reject(Error('Revoked session admitted')));});
  }finally{socket?.close();denied?.close();await new Promise<void>(resolve=>hub.close(()=>resolve()));await h.app.close();}
});
test('matching verified address enables SMTP contract; delivery failure is bounded and token never appears in outbox',async()=>{
  const s=await subject(),config:RecoveryConfig={mode:'smtp',appUrl:'https://app.example.test',smtp:{host:'smtp.example.test',port:587,user:'fixture',pass:'fixture',from:'security@example.test'}},h=await server(s,config);
  try{
    await db.userSecurityEmail.create({data:{userId:s.user.id,email:s.user.email,verifiedAt:new Date()}});
    await h.request('/recovery/password-recovery/request',{email:s.user.email});
    let token='';await processSecurityMail(db,config,async(_c,m)=>{expect(new URL(m.link!).origin).toBe('https://app.example.test');token=new URLSearchParams(new URL(m.link!).hash.slice(1)).get('token')!;throw Error('Private SMTP fixture failure must not leak');});
    const row=await db.securityMailOutbox.findFirstOrThrow({where:{userId:s.user.id}});expect(row.state).toBe('pending');expect(row.lastErrorCode).toBe('DELIVERY_UNCONFIRMED');expect(JSON.stringify(row).includes(token)).toBe(false);
    expect((await h.request('/recovery/password-recovery/reset',{token,newPassword:replacement})).status).toBe(200);
    // A provider may have delivered despite losing confirmation. Possession still uses the same single-use validation.
  }finally{await h.app.close();}
});
