/* Real disposable PostgreSQL/runtime-role and application integration. Shared WebAuthn
 * verification alone is stubbed for transaction tests; genuine virtual-device UI is separate. */
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),{randomUUID,randomBytes}=require('node:crypto');
module.exports=({test,get})=>{
 let g,m,ownerSession,manager,foreign,managerSetup,accepted,appointment,warehouse,otherWarehouse,outsideWarehouse,employee,db,prisma,business,otherBusiness,app,proofService,authority,streams;
 async function ownerLogin(){const s=await m.signIn({email:g.owner.email,password:g.owner.password,realm:'owner'});await g.admin.query("UPDATE identity_security.session SET stage='identity',methods=ARRAY['pwd','webauthn'],mfa_at=clock_timestamp() WHERE id=$1",[s.id]);return s;}
 async function controlProof(s,a){const p=await m.managerOptions(s.token,a),key=p.options.allowCredentials[0].id;return (await m.actionVerify(s.token,p.ceremonyId,{id:key})).approvalId;}
 async function command(s,a){return m.managerCommand(s.token,a,await controlProof(s,a));}
 async function nominate(person,patch={}){const a={kind:'manager.appoint',operationId:randomUUID(),companyId:g.owner.action.companyId,email:person.email,profiles:['operational-clerk.v1','operational-warehouse.v1'],warehouseIds:[warehouse],reason:'Synthetic exact owner appointment',...patch};const r=await command(ownerSession,a);await m.deliverInvitations();const mail=JSON.parse(await fs.readFile(path.join(g.config.sink,r.mailId+'.json'),'utf8'));return {a,r,token:mail.token};}
 async function managerMfa(person,realm,authorization){let s=await m.signIn({email:person.email,password:person.password,realm,authorization});
  await g.admin.query('UPDATE identity_security.user_state SET verified_at=clock_timestamp() WHERE user_id=$1',[person.user]);
  if(s.stage==='enrollment'){const p=await m.options(s.token,'passkey.enroll.v1');s=(await m.verify(s.token,p.ceremonyId,'passkey.enroll.v1',{id:randomBytes(32).toString('base64url')})).session;}
  else{const p=await m.options(s.token,'passkey.login.v1');s=(await m.verify(s.token,p.ceremonyId,'passkey.login.v1',{id:p.options.allowCredentials[0].id})).session;}
  return s;}
 async function businessLogin(person){const auth=require(g.compiled+'/modules/identity-access/application/auth.service'),r=await auth.loginUser({email:person.email,password:person.password,allowMfa:true});
  if(r.code!=='MFA_REQUIRED')return {...r,user:{...r.user,id:r.user.userId}};
  assert.equal(Object.hasOwn(r,'token'),false);assert.equal(Object.hasOwn(r,'refreshToken'),false);
  await g.admin.query("UPDATE identity_security.session SET stage='identity',methods=ARRAY['pwd','webauthn'],mfa_at=clock_timestamp() WHERE digest=$1",[require(g.compiled+'/modules/identity-access/application/security/service').digest(r.continuation.token)]);
  const complete=await auth.completeMfaSession(r.continuation.token);return {...complete,user:{...complete.user,id:complete.user.userId}};}
 async function step(kind,body){const {employeeCommandFingerprint}=require(g.compiled+'/modules/identity-access/application/manager-access'),{actionFingerprint,digest}=require(g.compiled+'/modules/identity-access/application/security/service');
  const u=(await g.admin.query('SELECT password FROM public."User" WHERE id=$1',[manager.user])).rows[0],state=(await g.admin.query('SELECT security_version FROM identity_security.user_state WHERE user_id=$1',[manager.user])).rows[0];
  const jwt=require('jsonwebtoken').verify(business.token,process.env.JWT_SECRET);
  const s=await proofService.tx(async tx=>{const created=await proofService.createSession(tx,manager.user,state.security_version,'identity',digest(u.password),new Date(),['pwd','webauthn'],authority.membershipId);
   await tx.query('UPDATE identity_security.session SET business_session_id=$2,business_claimed_at=clock_timestamp() WHERE id=$1',[created.id,jwt.sid]);return created;});
  const action={kind:'business.delegate',operationId:body.operationId,expectedVersion:state.security_version,targetId:employeeCommandFingerprint(kind,body)},prepared=await proofService.options(s.token,'security.manage.v1',action),response={id:prepared.options.allowCredentials[0].id};
  const approved=await proofService.verify(s.token,prepared.ceremonyId,'security.manage.v1',response);return {approvalId:approved.approvalId,approvalContext:s.id};
 }
 async function invite(email,patch={}){const v={operationId:randomUUID(),email,profileRevision:'operational-warehouse.v1',warehouseIds:[warehouse],reason:'Synthetic bounded employee invitation',...patch};return {v,r:await db.createCompanyInvitation(prisma,business.user,{...v,...await step('invite',v)})};}
 const headers=session=>({authorization:'Bearer '+session.token});
 const warehousesPath='/api/auth/company-operational-delegation/warehouses';
 const warehouseList=session=>app.inject({url:warehousesPath,headers:headers(session)});
 async function counts(){const r={};for(const table of ['company_control.manager_appointment','company_control.receipt','public."CompanyDelegationAction"','public."CompanyInvitation"','public."CompanyOperationalGrant"','public."MembershipRole"','public."MembershipScope"'])r[table]=(await g.admin.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n;return r;}
 test('manager schema upgrade and exact least-privilege roles preserve prior data',async()=>{
  g=get();process.env.CARGOPILOT_MANAGER_DELEGATION_ENABLED='true';process.env.CARGOPILOT_CONTROL_DELIVERY='isolated-sink';
  const {ManagerDelegationService}=require(g.compiled+'/modules/identity-access/application/company-control/managers');
  class Fixture extends ManagerDelegationService{async registrationProof(r){return {verified:true,registrationInfo:{credential:{id:r.id,publicKey:new Uint8Array(randomBytes(65)),counter:0,transports:['usb']},credentialDeviceType:'singleDevice',credentialBackedUp:false}};}
   async authenticationProof(_r,_c,key){return {verified:true,authenticationInfo:{newCounter:Number(key.counter)+1}};}}
  m=new Fixture(g.pool,g.config,'');ownerSession=await ownerLogin();manager=await g.person('manager');foreign=await g.person('foreign-manager');
  warehouse=randomUUID();otherWarehouse=randomUUID();outsideWarehouse=randomUUID();const tenant=g.owner.invitation.companyId;
  const ownerTenant=(await g.admin.query('SELECT tenant_id FROM company_control.owner WHERE company_id=$1',[tenant])).rows[0].tenant_id;
  for(const [id,t] of [[warehouse,ownerTenant],[outsideWarehouse,ownerTenant],[otherWarehouse,g.config.fixtureTenant]])await g.admin.query('INSERT INTO public."Warehouse"(id,name,location,"tenantId") VALUES($1,\'Synthetic warehouse\',\'No coordinates\',$2)',[id,t]);
  const all=require(g.compiled+'/modules/identity-access/permission-registry').SYSTEM_PERMISSIONS;
  for(const p of all)await g.admin.query('INSERT INTO public."Permission"(id,key,resource,action,"updatedAt") VALUES($1,$2,$3,$4,clock_timestamp()) ON CONFLICT(key) DO NOTHING',[randomUUID(),p.key,p.resource,p.action]);
  await assert.rejects(()=>g.pool.query("UPDATE company_control.manager_appointment SET state='accepted'"),/permission denied/);
  await assert.rejects(()=>g.pool.query('DELETE FROM company_control.manager_history'),/permission denied/);
 });
 test('owner appointment rejects self, foreign scopes, other company, unsupported profiles and changed action',async()=>{
  const baseline=await counts(),base={kind:'manager.appoint',operationId:randomUUID(),companyId:g.owner.action.companyId,email:manager.email,profiles:['operational-warehouse.v1'],warehouseIds:[warehouse],reason:'Synthetic precise ceiling'};
  for(const change of [{email:g.owner.email},{companyId:g.config.fixtureCompany},{warehouseIds:[otherWarehouse]},{profiles:['finance-manager.v1']},{profiles:['linehaul-member.v1']}])await assert.rejects(()=>command(ownerSession,{...base,...change}));
  const proof=await controlProof(ownerSession,base);await assert.rejects(()=>m.managerCommand(ownerSession.token,{...base,reason:'Changed approved action'},proof));assert.deepEqual(await counts(),baseline);
  await g.admin.query("UPDATE company_control.approval SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[proof]);await assert.rejects(()=>m.managerCommand(ownerSession.token,base,proof),/manager_action_proof/);assert.deepEqual(await counts(),baseline);
  const actor=await m.signIn({email:g.operator.email,password:g.operator.password,realm:'platform'});await assert.rejects(()=>m.managerOptions(actor.token,base));
  appointment=await nominate(manager);await assert.rejects(()=>nominate(manager));assert.equal((await m.result(ownerSession.token,appointment.a.operationId)).state,'pending');
 });
 test('manager must authenticate and complete MFA; explicit acceptance is atomic, retry-safe and revokes older sessions',async()=>{
  await assert.rejects(()=>m.signIn({email:foreign.email,password:foreign.password,realm:'manager_invitation',authorization:appointment.token}));
  let before=await m.signIn({email:manager.email,password:manager.password,realm:'manager_invitation',authorization:appointment.token});
  const action={kind:'manager.accept',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:1};await assert.rejects(()=>m.managerOptions(before.token,action));
  managerSetup=await managerMfa(manager,'manager_invitation',appointment.token);const approval=await controlProof(managerSetup,action);
  await g.admin.query("CREATE FUNCTION company_control.reject_manager_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='manager.accept' THEN RAISE EXCEPTION 'fixture manager audit outage';END IF;RETURN NEW;END $$; CREATE TRIGGER reject_manager_audit BEFORE INSERT ON company_control.receipt FOR EACH ROW EXECUTE FUNCTION company_control.reject_manager_audit()");
  await assert.rejects(()=>m.managerCommand(managerSetup.token,action,approval),/audit outage/);assert.equal((await m.managerInventory(managerSetup.token)).appointment.state,'pending');await g.admin.query('DROP TRIGGER reject_manager_audit ON company_control.receipt');
  const attempts=await Promise.allSettled([m.managerCommand(managerSetup.token,action,approval),m.managerCommand(managerSetup.token,action,approval)]);if(!attempts.some(x=>x.status==='fulfilled'))throw attempts[0].reason;assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);accepted=attempts.find(x=>x.status==='fulfilled').value;
  assert.equal(accepted.accepted,true);await assert.rejects(()=>m.info(managerSetup.token));assert.equal((await m.result(managerSetup.token,action.operationId)).accepted,true);
  assert.equal((await g.admin.query('SELECT required_mfa FROM identity_security.user_state WHERE user_id=$1',[manager.user])).rows[0].required_mfa,true);
  const s=await managerMfa(manager,'manager');assert.equal((await m.managerInventory(s.token)).appointment.state,'accepted');
 });
 test('actual business runtime requires MFA and discovers only accepted manager profiles/scopes',async()=>{
  const adminURL=JSON.parse(await fs.readFile(path.join(g.task,'fixture-context.private.json'),'utf8')).adminUrl;
  if(!(await g.admin.query("SELECT 1 FROM pg_roles WHERE rolname='cp_manager_app'")).rowCount)await g.admin.query('CREATE ROLE cp_manager_app LOGIN NOINHERIT');
  await g.admin.query('GRANT USAGE ON SCHEMA public TO cp_manager_app');
  for(const name of ['WarehouseIncidentDelegationCeiling','DeliveryZoneDelegationCeiling','WarehouseConnectionDelegationCeiling']){
   const exists=(await g.admin.query('SELECT to_regclass($1) IS NOT NULL AS installed',['public."'+name+'"'])).rows[0].installed;
   if(exists)await g.admin.query('GRANT SELECT ON public."'+name+'" TO cp_manager_app');
  }
  for(const table of ['User','Tenant','Organization','TenantMembership','CompanyMembership','Permission','Role','RolePermission','MembershipRole','MembershipScope','Warehouse','CompanyDelegationAuthority','CompanyInvitation','CompanyOperationalGrant','CompanyDelegationAction','UserRefreshSession','CompanyDriverEligibility','CredentialSecurityEvent'])await g.admin.query('GRANT SELECT ON public."'+table+'" TO cp_manager_app');
  for(const table of ['User','TenantMembership','CompanyMembership','Role','RolePermission','MembershipRole','MembershipScope','CompanyInvitation','CompanyOperationalGrant','CompanyDelegationAction','UserRefreshSession','CredentialSecurityEvent'])await g.admin.query('GRANT INSERT ON public."'+table+'" TO cp_manager_app');
  for(const table of ['CompanyMembership','Role','CompanyInvitation','CompanyOperationalGrant','UserRefreshSession'])await g.admin.query('GRANT UPDATE ON public."'+table+'" TO cp_manager_app');
  await g.admin.query('GRANT UPDATE(enabled) ON public."CompanyDelegationAuthority" TO cp_manager_app');await g.admin.query('GRANT DELETE ON public."MembershipRole",public."MembershipScope" TO cp_manager_app');
  await g.admin.query('GRANT UPDATE(password) ON public."User" TO cp_manager_app');
  await g.admin.query((await fs.readFile(path.join(__dirname,'../../db/proposals/20261125-identity-security/004-runtime-grants.sql'),'utf8')).replaceAll(':"runtime_role"','cp_manager_app'));
  await g.admin.query((await fs.readFile(path.join(__dirname,'../../db/proposals/20261201-manager-delegation/005-business-runtime.sql'),'utf8')).replaceAll('cp_native_app','cp_manager_app'));
  const u=new URL(adminURL);u.username='cp_manager_app';const keys=path.join(g.task,'manager-business-keys.private.json');await fs.writeFile(keys,JSON.stringify(g.config.keys),{mode:0o600});
  Object.assign(process.env,{NODE_ENV:'test',DATABASE_URL:u.toString(),DIRECT_URL:u.toString(),JWT_SECRET:randomBytes(32).toString('hex'),REFRESH_TOKEN_SECRET:randomBytes(32).toString('hex'),REDIS_ENABLED:'false',CARGOPILOT_IDENTITY_SECURITY_ENABLED:'true',CARGOPILOT_IDENTITY_DELIVERY_MODE:'private-sink',CARGOPILOT_IDENTITY_KEYRING:keys,CARGOPILOT_IDENTITY_ORIGIN:g.config.origin,CARGOPILOT_IDENTITY_RP_ID:g.config.rp,CARGOPILOT_IDENTITY_MAIL_SINK:g.config.sink});delete process.env.PRISMA_ACCELERATE_URL;
  prisma=require(g.compiled+'/config/prismaClient').default;db=require(g.compiled+'/modules/identity-access/application/company-delegation');business=await businessLogin(manager);
  authority=(await g.admin.query('SELECT * FROM public."CompanyDelegationAuthority" WHERE "userId"=$1',[manager.user])).rows[0];assert.equal(business.user.companyMembershipId,authority.membershipId);
  const view=await db.readOperationalDelegation(prisma,business.user);assert.deepEqual(view.profiles.map(x=>x.revision).sort(),appointment.a.profiles.sort());assert.equal(view.stepUpRequired,true);
  const {BackupService}=require(g.compiled+'/modules/identity-access/application/security/backup');class ProofFixture extends BackupService{async authenticationProof(_r,_c,k){return {verified:true,authenticationInfo:{newCounter:Number(k.counter)+1}};}}proofService=new ProofFixture(g.pool,g.config);
  await assert.rejects(()=>prisma.$executeRawUnsafe("UPDATE company_control.manager_appointment SET state='accepted'"));await assert.rejects(()=>prisma.$queryRawUnsafe('SELECT company_control.accept_manager($1::uuid,$2::uuid)',appointment.r.appointmentId,managerSetup.id));
 });
 test('existing operational employee workflow enforces parent scope, step-up replay and exact target',async()=>{
  const before=await counts(),v={operationId:randomUUID(),email:'bounded-'+randomUUID()+'@example.invalid',profileRevision:'operational-warehouse.v1',warehouseIds:[warehouse],reason:'Synthetic employee invitation'};
  await assert.rejects(()=>db.createCompanyInvitation(prisma,business.user,v),/STEP_UP_REQUIRED/);
  const proof=await step('invite',v);await assert.rejects(()=>db.createCompanyInvitation(prisma,business.user,{...v,warehouseIds:[otherWarehouse],...proof}));
  await assert.rejects(()=>db.createCompanyInvitation(prisma,business.user,{...v,warehouseIds:[outsideWarehouse],...proof}),/SCOPE_CEILING/);
  await assert.rejects(()=>db.createCompanyInvitation(prisma,business.user,{...v,profileRevision:'operational-dispatcher.v1',warehouseIds:[],...proof}),/PROFILE_CEILING/);assert.deepEqual(await counts(),before);
  const result=await db.createCompanyInvitation(prisma,business.user,{...v,...proof});assert.equal(result.delivery,'token-returned-once');
  assert.equal((await db.createCompanyInvitation(prisma,business.user,{...v,...proof})).token,undefined,'retry never rediscloses invitation');
  await assert.rejects(()=>db.createCompanyInvitation(prisma,business.user,{...v,operationId:randomUUID(),email:'another-'+randomUUID()+'@example.invalid',...proof}),/STEP_UP_REJECTED/);
  employee={email:v.email,password:randomUUID()+'-fixture-only',name:'Synthetic bounded employee'};
  const accepted=await db.acceptCompanyInvitation(prisma,{token:result.token,operationId:randomUUID(),name:employee.name,password:employee.password});employee.member=accepted.companyMembershipId;employee.user=accepted.userId;
  assert.equal((await g.admin.query('SELECT appointment_id FROM company_control.manager_grant WHERE membership_id=$1',[employee.member])).rows[0].appointment_id,appointment.r.appointmentId);
  employee.business=await businessLogin(employee);
  const membership=(await g.admin.query('SELECT "authorizationVersion" FROM public."CompanyMembership" WHERE id=$1',[employee.member])).rows[0];
  const change={operationId:randomUUID(),membershipId:employee.member,action:'grant',profileRevision:'operational-clerk.v1',warehouseIds:[],reason:'Synthetic exact access change',expectedAuthorizationVersion:membership.authorizationVersion};
  const approval=await step('grant',change);await assert.rejects(()=>db.mutateCompanyOperationalGrant(prisma,business.user,{...change,reason:'Changed context after proof',...approval}),/STEP_UP_REJECTED/);
  await db.mutateCompanyOperationalGrant(prisma,business.user,{...change,...approval});assert.equal((await g.admin.query('SELECT "revokedAt" IS NOT NULL revoked FROM public."UserRefreshSession" WHERE "userId"=$1',[employee.user])).rows.every(x=>x.revoked),true);
  employee.business=await businessLogin(employee);
  await assert.rejects(()=>db.mutateCompanyOperationalGrant(prisma,business.user,{...change,operationId:randomUUID(),membershipId:authority.membershipId,...approval}),/TARGET_REJECTED/);
 });
 test('HTTP admission and sensitive workflows deny manager escalation; discovery is bounded and truthful',async()=>{
  const Fastify=require('fastify'),authRoutes=require(g.compiled+'/modules/identity-access/transport/fastify-routes').default,{fastifyAuth}=require(g.compiled+'/modules/identity-access/transport/fastify-auth');
  const {createAbuseRateLimiter}=require(g.compiled+'/shared/http/abuseRateLimit');
  app=Fastify({logger:false});await app.register(authRoutes,{prefix:'/api/auth',startMailWorker:false,recoveryConfig:null,
   rateLimiter:createAbuseRateLimiter({environment:'test',localFallbackEnabled:true})});app.get('/probe',{preHandler:fastifyAuth()},async()=>({ok:true}));
  const probe=async token=>(await app.inject({url:'/probe',headers:token?{authorization:'Bearer '+token}:{}})).statusCode;assert.equal(await probe(business.token),200);assert.equal(await probe(employee.business.token),200);assert.equal(await probe(),401);
  for(const permission of ['membership.proposeFinancial','membership.approveCashCapability','drivers.location.view','linehaul.trip.publish']){const denied=Fastify({logger:false});denied.get('/sensitive',{preHandler:fastifyAuth({permission})},async()=>({ok:true}));assert.equal((await denied.inject({url:'/sensitive',headers:{authorization:'Bearer '+business.token}})).statusCode,403);await denied.close();}
  for(const endpoint of ['/api/auth/company-financial-grants/proposals','/api/auth/company-cash-capabilities/proposals','/api/auth/company-cash-capabilities/accept'])assert.equal((await app.inject({method:'POST',url:endpoint,headers:{authorization:'Bearer '+business.token},payload:{}})).statusCode,403);
  const people=require(g.compiled+'/modules/identity-access/application/people-access'),page=await people.listPeopleAccess(prisma,business.user,{q:employee.email,page:1,limit:1});assert.equal(page.items.length,1);assert.equal(page.profiles.every(p=>appointment.a.profiles.includes(p.revision)),true);
  assert.equal((await people.readPersonAccess(prisma,business.user,employee.member)).grants[0].canChange,true);
  const other=await g.person('independent-session'),tm=randomUUID(),cm=randomUUID();await g.admin.query('INSERT INTO public."TenantMembership"(id,"tenantId","userId") VALUES($1,$2,$3)',[tm,g.config.fixtureTenant,other.user]);await g.admin.query('INSERT INTO public."CompanyMembership"(id,"tenantId","tenantMembershipId","companyId","userId","updatedAt") VALUES($1,$2,$3,$4,$5,clock_timestamp())',[cm,g.config.fixtureTenant,tm,g.config.fixtureCompany,other.user]);
  const role=randomUUID();
  await g.admin.query(`INSERT INTO public."Role"(id,code,name,"companyId","updatedAt")
    VALUES($1,'synthetic-other-delegator','Synthetic separate company delegator',$2,clock_timestamp())`,[role,g.config.fixtureCompany]);
  await g.admin.query(`INSERT INTO public."RolePermission"("roleId","permissionId")
    SELECT $1,id FROM public."Permission" WHERE key='membership.delegateOperational'`,[role]);
  await g.admin.query('INSERT INTO public."MembershipRole"("membershipId","roleId") VALUES($1,$2)',[cm,role]);
  await g.admin.query(`INSERT INTO public."MembershipScope"("membershipId","scopeType","scopeRefId","updatedAt")
    VALUES($1,'company',$2,clock_timestamp())`,[cm,g.config.fixtureCompany]);
  await g.admin.query(`INSERT INTO public."CompanyDelegationAuthority"
    ("membershipId","userId","tenantId","companyId","tenantMembershipId","ceilingRevision","warehouseIds")
    VALUES($1,$2,$3,$4,$5,'operational-delegation.v1',$6)`,[cm,other.user,g.config.fixtureTenant,g.config.fixtureCompany,tm,[otherWarehouse]]);
  otherBusiness=await businessLogin(other);assert.equal(await probe(otherBusiness.token),200);

  for(const [session,allowed,forbiddenPerson] of [[business,warehouse,cm],[otherBusiness,otherWarehouse,employee.member]]){
   const list=await warehouseList(session);
   assert.equal(list.statusCode,200);
   assert.deepEqual(list.json().items.map(item=>item.id),[allowed]);
   const denied=await app.inject({url:'/api/auth/people-access/'+forbiddenPerson,headers:headers(session)});
   assert.equal(denied.statusCode,404);
  }
  const own=await app.inject({url:'/api/auth/people-access/'+employee.member,headers:headers(business)});
  assert.equal(own.statusCode,200);
  await assert.rejects(()=>people.readPersonAccess(prisma,business.user,cm));
 });
 test('missing or unavailable manager admission denies login, refresh and protected reads under the actual runtime role',async()=>{
  const privileges=(await prisma.$queryRaw`
    SELECT current_user AS role, has_schema_privilege('company_control','USAGE') AS usage,
      has_function_privilege('company_control.manager_context(uuid)','EXECUTE') AS context,
      has_function_privilege('company_control.manager_admits(uuid)','EXECUTE') AS admission,
      has_function_privilege('company_control.manager_target(uuid,uuid)','EXECUTE') AS target,
      has_function_privilege('company_control.lock_manager(uuid)','EXECUTE') AS lock,
      has_function_privilege('company_control.revoke_manager(uuid,uuid,uuid)','EXECUTE') AS revoke
  `)[0];
  assert.deepEqual(privileges,{role:'cp_manager_app',usage:true,context:true,admission:true,target:true,lock:true,revoke:false});

  const faults=[
   ['ALTER FUNCTION company_control.manager_admits(uuid) RENAME TO manager_admits_unavailable',
    'ALTER FUNCTION company_control.manager_admits_unavailable(uuid) RENAME TO manager_admits'],
   ['REVOKE EXECUTE ON FUNCTION company_control.manager_admits(uuid) FROM cp_manager_app',
    'GRANT EXECUTE ON FUNCTION company_control.manager_admits(uuid) TO cp_manager_app'],
  ];
  const login=()=>app.inject({method:'POST',url:'/api/auth/login',payload:{email:manager.email,password:manager.password}});
  const refresh=()=>app.inject({method:'POST',url:'/api/auth/refresh',payload:{refreshToken:business.refreshToken}});
  const admitted=await login();
  assert.equal(admitted.statusCode,200,'Policy check must be reached through HTTP');
  assert.equal(admitted.json().code,'MFA_REQUIRED');
  const rotated=await refresh();
  assert.equal(rotated.statusCode,200,'Refresh must work before injecting a database fault');
  const next=rotated.json();
  business={...business,token:next.token,refreshToken:next.refreshToken};

  const sessions=async()=>(await g.admin.query('SELECT count(*)::int AS n FROM public."UserRefreshSession" WHERE "userId"=$1',[manager.user])).rows[0].n;
  const before=await sessions();
  for(const [breakProof,restoreProof] of faults){
   await g.admin.query(breakProof);
   try {
    assert.equal((await warehouseList(business)).statusCode,401);
    for(const result of [await login(),await refresh()]){
     assert.equal(result.statusCode,500);
     assert.match(result.json().error,/^(Authentication failed|Session refresh failed)$/);
     assert.equal(Object.hasOwn(result.json(),'token'),false);
     assert.equal(Object.hasOwn(result.json(),'refreshToken'),false);
    }
    assert.equal(await sessions(),before);
   } finally {await g.admin.query(restoreProof);}
   assert.equal((await warehouseList(business)).statusCode,200);
  }
  const Fastify=require('fastify');
  streams=await require('./manager-stream.fixture.cjs')({app:Fastify({logger:false}),compiled:g.compiled,sessions:[business,employee.business,otherBusiness]});
 });
 test('owner revocation atomically cancels pending work, removes dependent access and invalidates sessions only in that chain',async()=>{
  const pending=await invite('pending-'+randomUUID()+'@example.invalid');const version=(await m.managerInventory(await ownerLogin().then(s=>s.token))).items.find(x=>x.id===appointment.r.appointmentId).version;
  ownerSession=await ownerLogin();const a={kind:'manager.revoke',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:version,reason:'Synthetic owner dependent revocation'},proof=await controlProof(ownerSession,a);
  const change={operationId:randomUUID(),membershipId:employee.member,action:'grant',profileRevision:'operational-warehouse.v1',warehouseIds:[warehouse],reason:'Synthetic grant racing parent revocation',expectedAuthorizationVersion:(await g.admin.query('SELECT "authorizationVersion" FROM public."CompanyMembership" WHERE id=$1',[employee.member])).rows[0].authorizationVersion},changeProof=await step('grant',change);
  const race=await Promise.allSettled([db.mutateCompanyOperationalGrant(prisma,business.user,{...change,...changeProof}),m.managerCommand(ownerSession.token,a,proof)]);if(race[1].status!=='fulfilled')throw race[1].reason;const r=race[1].value;
  if(race[0].status==='rejected')assert.match(String(race[0].reason.message),/DELEGATION_(AUTHORITY_REQUIRED|MANAGER_AUTHORITY_REVOKED|MEMBERSHIP_UNAVAILABLE)/);
  assert.equal(r.dependentMemberships,1);assert.equal((await m.managerCommand(ownerSession.token,a,proof)).replayed,true);
  assert.equal((await g.admin.query('SELECT enabled FROM public."CompanyOperationalGrant" WHERE "membershipId"=$1',[employee.member])).rows[0].enabled,false);
  assert.equal((await g.admin.query('SELECT state FROM public."CompanyInvitation" WHERE id=$1',[pending.r.invitationId])).rows[0].state,'cancelled');
  for(const s of [business,employee.business])assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+s.token}})).statusCode,401);
  assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+otherBusiness.token}})).statusCode,200);
  assert.equal((await warehouseList(business)).statusCode,401);
  assert.deepEqual((await warehouseList(otherBusiness)).json().items.map(item=>item.id),[otherWarehouse]);
  await streams.revoked();
  const auth=require(g.compiled+'/modules/identity-access/application/auth.service');await assert.rejects(()=>auth.refreshUserSession({refreshToken:business.refreshToken}));await assert.rejects(()=>auth.refreshUserSession({refreshToken:employee.business.refreshToken}));
  await assert.rejects(()=>businessLogin(manager));await assert.rejects(()=>businessLogin(employee));
  assert.equal((await m.result(ownerSession.token,a.operationId)).dependentMemberships,1);
 });
 test('fresh replacement appointment reuses only a fully retired manager bridge and never revives old employee lineage',async()=>{
  ownerSession=await ownerLogin();const old=appointment,oldMember=authority.membershipId;
  appointment=await nominate(manager,{profiles:['operational-clerk.v1'],warehouseIds:[]});
  const consent=await managerMfa(manager,'manager_invitation',appointment.token);
  await command(consent,{kind:'manager.accept',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:1});
  business=await businessLogin(manager);authority=(await g.admin.query('SELECT * FROM public."CompanyDelegationAuthority" WHERE "userId"=$1',[manager.user])).rows[0];
  assert.equal(authority.membershipId,oldMember);assert.notEqual(appointment.r.appointmentId,old.r.appointmentId);
  assert.deepEqual((await db.readOperationalDelegation(prisma,business.user)).profiles.map(p=>p.revision),['operational-clerk.v1']);
  assert.equal((await g.admin.query('SELECT state FROM company_control.manager_appointment WHERE id=$1',[old.r.appointmentId])).rows[0].state,'revoked');
  assert.equal(await require(g.compiled+'/modules/identity-access/application/manager-access').managerAdmits(prisma,employee.member),false);
  await assert.rejects(()=>businessLogin(employee));
  await assert.rejects(()=>db.mutateCompanyOperationalGrant(prisma,business.user,{operationId:randomUUID(),membershipId:employee.member,action:'grant',profileRevision:'operational-clerk.v1',warehouseIds:[],reason:'Synthetic forbidden adoption after replacement'}),/OTHER_MANAGER_TARGET/);
  await command(ownerSession,{kind:'manager.revoke',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:2,reason:'Synthetic replacement appointment retirement'});
 });
 test('revocation preserves separately granted roles and permits fresh unrelated access without restoring the dependent grant',async()=>{
  ownerSession=await ownerLogin();appointment=await nominate(foreign,{profiles:['operational-clerk.v1'],warehouseIds:[]});manager=foreign;
  managerSetup=await managerMfa(manager,'manager_invitation',appointment.token);await command(managerSetup,{kind:'manager.accept',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:1});
  business=await businessLogin(manager);authority=(await g.admin.query('SELECT * FROM public."CompanyDelegationAuthority" WHERE "userId"=$1',[manager.user])).rows[0];
  const invitation=await invite('independent-grant-'+randomUUID()+'@example.invalid',{profileRevision:'operational-clerk.v1',warehouseIds:[]});
  const person={email:invitation.v.email,password:randomUUID()+'-fixture-only',name:'Synthetic mixed-access employee'};
  const emp=await db.acceptCompanyInvitation(prisma,{token:invitation.r.token,operationId:randomUUID(),name:person.name,password:person.password});person.member=emp.companyMembershipId;
  const retire={operationId:randomUUID(),membershipId:person.member,action:'revoke',profileRevision:'operational-clerk.v1',warehouseIds:[],reason:'Synthetic independent prior operational revocation',expectedAuthorizationVersion:(await g.admin.query('SELECT "authorizationVersion" FROM public."CompanyMembership" WHERE id=$1',[person.member])).rows[0].authorizationVersion};
  await db.mutateCompanyOperationalGrant(prisma,business.user,{...retire,...await step('grant',retire)});
  const role=randomUUID();await g.admin.query('INSERT INTO public."Role"(id,code,name,"companyId","updatedAt") VALUES($1,$2,\'Independent notifications fixture\',$3,clock_timestamp())',[role,'independent-'+randomUUID(),appointment.a.companyId]);
  await g.admin.query('INSERT INTO public."RolePermission"(id,"roleId","permissionId") SELECT $1,$2,id FROM public."Permission" WHERE key=\'notifications.read\'',[randomUUID(),role]);
  await g.admin.query('INSERT INTO public."MembershipRole"(id,"membershipId","roleId") VALUES($1,$2,$3)',[randomUUID(),person.member,role]);
  await g.admin.query('INSERT INTO public."MembershipScope"(id,"membershipId","scopeType","scopeRefId","updatedAt") VALUES($1,$2,\'company\',$3,clock_timestamp())',[randomUUID(),person.member,appointment.a.companyId]);
  const old=await businessLogin(person);await command(ownerSession,{kind:'manager.revoke',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:2,reason:'Synthetic unrelated authority preservation'});
  assert.equal((await g.admin.query('SELECT count(*)::int n FROM public."MembershipRole" WHERE "membershipId"=$1 AND "roleId"=$2',[person.member,role])).rows[0].n,1);
  assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+old.token}})).statusCode,401);
  const fresh=await businessLogin(person);assert.deepEqual(fresh.user.permissionCodes,['notifications.read']);assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+fresh.token}})).statusCode,200);
  assert.equal((await g.admin.query('SELECT enabled FROM public."CompanyOperationalGrant" WHERE "membershipId"=$1',[person.member])).rows[0].enabled,false);
 });
 test('security-generation change invalidates accepted parent and stale proofs; recovery does not silently re-enable delegation',async()=>{
  manager=await g.person('security-fenced-manager');ownerSession=await ownerLogin();appointment=await nominate(manager,{profiles:['operational-clerk.v1'],warehouseIds:[]});const s=await managerMfa(manager,'manager_invitation',appointment.token);
  await command(s,{kind:'manager.accept',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:1});
  business=await businessLogin(manager);authority=(await g.admin.query('SELECT * FROM public."CompanyDelegationAuthority" WHERE "userId"=$1',[manager.user])).rows[0];
  const v={operationId:randomUUID(),email:'no-write-'+randomUUID()+'@example.invalid',profileRevision:'operational-clerk.v1',warehouseIds:[],reason:'Synthetic stale security generation'},proof=await step('invite',v),before=await counts();
  await g.admin.query('UPDATE identity_security.user_state SET security_version=security_version+1 WHERE user_id=$1',[g.owner.user]);
  assert.equal(await require(g.compiled+'/modules/identity-access/application/manager-access').managerAdmits(prisma,authority.membershipId),false,'Dependency denial must be an authoritative result, not a swallowed SQL failure');
  assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+business.token}})).statusCode,401);
  await assert.rejects(()=>db.createCompanyInvitation(prisma,business.user,{...v,...proof}),/MANAGER_AUTHORITY_REVOKED/);assert.deepEqual(await counts(),before);
  const refreshedOwner=await ownerLogin();assert.equal((await g.admin.query("SELECT (company_control.manager_context($1)->>'live')::boolean live",[authority.membershipId])).rows[0].live,false);
  const env={};for(const key of ['NODE_ENV','DATABASE_URL','DIRECT_URL','JWT_SECRET','REFRESH_TOKEN_SECRET','REDIS_ENABLED','CARGOPILOT_IDENTITY_SECURITY_ENABLED'])env[key]=process.env[key];
  const file=path.join(g.task,'manager-rollback.private.json');await fs.writeFile(file,JSON.stringify({env,blocked:business,independent:otherBusiness,person:manager}),{mode:0o600});
  const child=require('node:child_process').spawnSync(process.execPath,[path.join(__dirname,'manager-rollback.fixture.cjs'),file],{encoding:'utf8',timeout:20000});assert.equal(child.status,0,'Compiled rollback must retain dependency admission: '+String(child.stderr).split('\n')[0]);await fs.writeFile(path.join(g.task,'manager-rollback-proof.txt'),child.stdout,{mode:0o600});
  await command(refreshedOwner,{kind:'manager.revoke',operationId:randomUUID(),companyId:appointment.a.companyId,appointmentId:appointment.r.appointmentId,expectedVersion:2,reason:'Synthetic explicit cleanup after security change'});
 });
 require('node:test').after(async()=>{await streams?.close();await app?.close();await prisma?.$disconnect();});
};
