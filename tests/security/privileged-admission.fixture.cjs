/* Real login/continuation/refresh/HTTP/session validation and production SSE gateway.
 * Business presentation is an explicit zero-driver fixture, not a live-map scope test.
 * PostgreSQL and Redis must be the labelled disposable services. No SMTP/AWS. */
const assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http');
module.exports=async g=>{
 const {admin,config,compiled,task,operator}=g;
 const adminUrl=(await fs.readFile(path.join(task,'fixture-context.private.json'),'utf8'));
 const url=JSON.parse(adminUrl).adminUrl;const target=new URL(url),redis=new URL(process.env.CP_CONTROL_TEST_REDIS_URL??'');
 if(target.hostname!=='127.0.0.1'||!target.pathname.startsWith('/cp_control_')||redis.hostname!=='127.0.0.1'||['6379','6380'].includes(redis.port))throw Error('Disposable admission services required');
 const keyFile=path.join(task,'admission-keys.private.json');await fs.writeFile(keyFile,JSON.stringify(config.keys),{mode:0o600});
 Object.assign(process.env,{NODE_ENV:'test',DATABASE_URL:url,DIRECT_URL:url,JWT_SECRET:randomBytes(32).toString('hex'),REFRESH_TOKEN_SECRET:randomBytes(32).toString('hex'),
 REDIS_ENABLED:'false',CARGOPILOT_IDENTITY_SECURITY_ENABLED:'true',CARGOPILOT_IDENTITY_DELIVERY_MODE:'private-sink',CARGOPILOT_IDENTITY_ORIGIN:config.origin,CARGOPILOT_IDENTITY_RP_ID:config.rp,
 CARGOPILOT_IDENTITY_KEYRING:keyFile,CARGOPILOT_IDENTITY_MAIL_SINK:config.sink,CARGOPILOT_CONTROL_ENABLED:'false',LOCATION_TRANSPORT_V2_ENABLED:'true',LOCATION_REDIS_URL:redis.toString(),LOCATION_REDIS_PREFIX:'cp-maintenance-admission',
 LOCATION_GATEWAY_TICK_MS:'100',DIRECTIONS_ENABLED:'false'});delete process.env.PRISMA_ACCELERATE_URL;
 const prisma=require(compiled+'/config/prismaClient').default;
 const {loginUser,completeMfaSession,refreshUserSession}=require(compiled+'/modules/identity-access/application/auth.service');
 const independent=await g.person('business-independent');
 async function membership(person){const tm=randomUUID(),cm=randomUUID();await admin.query('INSERT INTO public."TenantMembership"(id,"tenantId","userId") VALUES($1,$2,$3)',[tm,config.fixtureTenant,person.user]);
  await admin.query('INSERT INTO public."CompanyMembership"(id,"userId","companyId","tenantId","tenantMembershipId","updatedAt") VALUES($1,$2,$3,$4,$5,clock_timestamp())',[cm,person.user,config.fixtureCompany,config.fixtureTenant,tm]);return cm;}
 const member=await membership(operator);await membership(independent);
 const first=await loginUser({email:operator.email,password:operator.password,allowMfa:true});assert.equal(first.code,'MFA_REQUIRED');
 // Fixture substitutes a successful shared WebAuthn ceremony only. Normal continuation
 // claiming, membership recheck, assurance persistence and JWT issuance are all real.
 await admin.query("UPDATE identity_security.session SET stage='identity',methods=ARRAY['pwd','webauthn'],mfa_at=clock_timestamp() WHERE digest=$1",[require(compiled+'/modules/identity-access/application/security/service').digest(first.continuation.token)]);
 const business=await completeMfaSession(first.continuation.token),other=await loginUser({email:independent.email,password:independent.password});
 const Fastify=require('fastify'),app=Fastify({logger:false}),{fastifyAuth}=require(compiled+'/modules/identity-access/transport/fastify-auth');
 const authRoutes=require(compiled+'/modules/identity-access/transport/fastify-routes').default;
 await app.register(authRoutes,{prefix:'/api/auth',startMailWorker:false,recoveryConfig:null});
 app.get('/probe',{preHandler:fastifyAuth()},async()=>({ok:true}));
 // Existing action/tenant/company authorization remains independently exercised by the
 // original tests; this scope fixture isolates the new maintenance admission boundary.
 const managerPath=require.resolve(compiled+'/modules/live-map-core/application/manager-live-read');require(managerPath);
 require.cache[managerPath].exports={managerAdmission:async()=>({stamp:'synthetic-scope',rows:[]}),managerPresentation:async()=>({at:Date.now()}),managerWorkCurrent:async()=>true,managerLive:async()=>new Map(),confirmLiveShifts:async()=>new Set(),managerView:()=>({drivers:[],fixture:true})};
 const gateway=require(compiled+'/modules/live-map-core/realtime-v2/gateway');app.get('/stream',{preHandler:fastifyAuth()},gateway.locationStream);
 await app.listen({host:'127.0.0.1',port:0});const port=app.server.address().port;
 async function probe(s){return (await app.inject({url:'/probe',headers:{authorization:'Bearer '+s.token}})).statusCode;}
 async function stream(s){return new Promise((resolve,reject)=>{const req=http.get({host:'127.0.0.1',port,path:'/stream',headers:{Authorization:'Bearer '+s.token}},res=>{
  const result={req,res,status:res.statusCode,ended:false,snapshot:false};res.on('end',()=>result.ended=true);res.on('close',()=>result.ended=true);res.on('error',()=>result.ended=true);
  res.on('data',data=>{if(data.toString().includes('event: snapshot')){result.snapshot=true;resolve(result);}});if(res.statusCode!==200){res.resume();resolve(result);}
 });req.on('error',reject);req.setTimeout(8000,()=>{req.destroy();reject(Error('Disposable stream timeout'));});});}
 assert.equal(await probe(business),200);assert.equal(await probe(other),200);const open=await stream(business),otherOpen=await stream(other);assert.equal(open.snapshot,true);
 return {async quarantined(){assert.equal(await probe(business),401);assert.equal(await probe(other),200);
   await assert.rejects(()=>loginUser({email:operator.email,password:operator.password,allowMfa:true}),/maintenance/i);
   await assert.rejects(()=>refreshUserSession({refreshToken:business.refreshToken}));
   const deadline=Date.now()+5000;while(!open.ended&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));assert.equal(open.ended,true,'Actual SSE gateway stops after maintenance');assert.equal(otherOpen.ended,false);
   assert.equal((await stream(business)).status,401);assert.equal((await admin.query('SELECT "revokedAt" IS NOT NULL revoked FROM public."UserRefreshSession" WHERE "userId"=$1',[operator.user])).rows.every(x=>x.revoked),true);
  },async rollback(){
   const env={};for(const k of ['NODE_ENV','DATABASE_URL','DIRECT_URL','JWT_SECRET','REFRESH_TOKEN_SECRET','REDIS_ENABLED','CARGOPILOT_IDENTITY_ORIGIN','CARGOPILOT_IDENTITY_RP_ID','CARGOPILOT_IDENTITY_KEYRING','CARGOPILOT_IDENTITY_MAIL_SINK'])env[k]=process.env[k];
   const file=path.join(task,'rollback-context.private.json');await fs.writeFile(file,JSON.stringify({env,revoked:business,independent:other,person:operator,otherPerson:independent}),{mode:0o600});
   const child=require('node:child_process').spawnSync(process.execPath,[path.join(__dirname,'privileged-rollback.fixture.cjs'),file],{encoding:'utf8',timeout:20000});
   assert.equal(child.status,0,'Compiled compatible rollback child must pass');await fs.writeFile(path.join(task,'rollback-proof.txt'),child.stdout,{mode:0o600});
   process.env.CARGOPILOT_CONTROL_ENABLED='false';process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE='disabled';
   assert.equal(await probe(business),401);assert.equal(await probe(other),200);
   await assert.rejects(()=>loginUser({email:operator.email,password:operator.password,allowMfa:true}));
   const rotated=await refreshUserSession({refreshToken:other.refreshToken});assert.equal(await probe(rotated),200);
   // A stale pre-v2 writer cannot resurrect a business session even with the MFA flag off.
   process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED='false';try{await assert.rejects(()=>admin.query('UPDATE public."UserRefreshSession" SET "revokedAt"=NULL WHERE "userId"=$1',[operator.user]),/maintenance|cannot be reactivated/i);
    assert.equal(await probe(business),401);
   }finally{process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED='true';process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE='private-sink';}
  },async restored(){assert.equal(await probe(business),401);assert.equal(await probe(other),200);const r=await loginUser({email:operator.email,password:operator.password,companyMembershipId:member,allowMfa:true});assert.equal(r.code,'MFA_REQUIRED');
  },async close(){gateway.closeLocationStreams();open.req.destroy();otherOpen.req.destroy();await app.close();require(compiled+'/modules/live-map-core/realtime-v2/runtime').disposeLocationStore();await prisma.$disconnect();}};
};
