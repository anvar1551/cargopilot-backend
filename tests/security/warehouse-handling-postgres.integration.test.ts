import {writeFileSync} from 'node:fs';
import Fastify from "fastify";
import bcrypt from "bcryptjs";
import authRoutes from "../../src/modules/identity-access/transport/fastify-routes";
import handlingRoutes from "../../src/modules/warehouse-handling/routes";
import {createAbuseRateLimiter,BoundedLocalRateLimitStore} from "../../src/shared/http/abuseRateLimit";
import {randomUUID} from "node:crypto";
import {Pool} from "pg";
import {PrismaClient} from "@prisma/client";
import {PrismaPg} from "@prisma/adapter-pg";
import {createTenantDemoFixture,TENANT_DEMO_IDS as ids} from "../../src/modules/tenancy/demo-fixtures";
import {persistTenantDemoFixture} from "../tenancy/postgres-fixture.persistence";
import {mutateHandlingAccess} from "../../src/modules/warehouse-handling/provisioning";
import {requireHandlingActor,HANDLING_PROFILES} from "../../src/modules/warehouse-handling/access";
import {handlingAccess,handlingLoadDetail} from '../../src/modules/warehouse-handling/read';
import {mutatePackedLoad} from "../../src/modules/warehouse-handling/packing";
import {handlingReceipt} from "../../src/modules/warehouse-handling/operations";
import {canonicalHash} from "../../src/modules/orders-core/receiving/policy";
jest.mock('../../src/config/redis',()=>({getRedisClient:async()=>null,getRedisPrefix:()=> 'handling-disposable'}));
const url=process.env.CARGOPILOT_HANDLING_TEST_URL,run=process.env.CARGOPILOT_HANDLING_RUN_ID;
if(!url||!run||new URL(url).hostname!=='127.0.0.1'||new URL(url).port==='62137'||new URL(url).pathname!=='/cp_handling_'+run)throw Error('Owned disposable handling database required');
jest.setTimeout(45000);
const pool=new Pool({connectionString:url,max:6}),db=new PrismaClient({adapter:new PrismaPg({connectionString:url,max:6})}),fixture=createTenantDemoFixture();
const target=fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.multiTransAsiaUz)!,maker=fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.makerTransAsiaUz)!,checker=fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.checkerTransAsiaUz)!;
const actor=(m=target):any=>({...m,id:m.userId,membershipId:m.id,companyMembershipId:m.id});
const one=ids.warehouses.transAsiaUz,two=randomUUID(),parcelId=randomUUID();
const tx=<T>(fn:(t:any)=>Promise<T>)=>db.$transaction(fn,{maxWait:10000,timeout:20000});
let version=1,proposalId:string,approvalId:string,baseline:unknown;
const access=(action:string,extra:Record<string,unknown>={})=>({operationId:randomUUID(),action,targetMembershipId:target.id,proposalId:null,approvalId:null,profile:'handling-packer.v1',warehouseIds:[one,two].sort(),expectedVersion:version,reason:'Disposable handling access test',...extra});
const createInput=()=>({operationId:randomUUID(),loadId:randomUUID(),expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:one,nextUnloadWarehouseId:two});
const businessTables=['Order','OrderLeg','Tracking','WarehouseParcelState','WarehouseIncident','CashCollection','IntegrationOutbox'];
async function digest(){const values=[];for(const table of businessTables)values.push((await pool.query('SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text COLLATE "C")::text,\'[]\')) h FROM "'+table+'" t')).rows[0].h);return values;}
beforeAll(async()=>{
 const c=await pool.connect();try{await c.query('BEGIN');await persistTenantDemoFixture(c,fixture);await c.query('COMMIT');}finally{await c.query('ROLLBACK');c.release();}
 expect((await pool.query('SELECT "runId" FROM "_CPHandlingDisposableRun"')).rows).toEqual([{runId:run}]);
 await db.warehouse.create({data:{id:two,tenantId:target.tenantId,name:'Synthetic second handling warehouse',location:'Disposable'}});
 await db.parcel.create({data:{id:parcelId,orderId:ids.orders.transAsiaUz,pieceNo:1,pieceTotal:1,parcelCode:'SYNTHETIC-HANDLING-1/1'}});
 const role=await db.role.create({data:{companyId:target.companyId,code:randomUUID(),name:'Disposable warehouse reader'}});
 const p=await db.permission.upsert({where:{key:'shipment.view'},create:{key:'shipment.view',resource:'shipment',action:'view'},update:{}});
 await db.rolePermission.create({data:{roleId:role.id,permissionId:p.id}});await db.membershipRole.create({data:{membershipId:target.id,roleId:role.id}});
 for(const id of [one,two])await db.membershipScope.upsert({where:{membershipId_scopeType_scopeRefId:{membershipId:target.id,scopeType:'warehouse',scopeRefId:id}},create:{membershipId:target.id,scopeType:'warehouse',scopeRefId:id},update:{}});
 for(const key of new Set(Object.values(HANDLING_PROFILES).flat()))await db.permission.upsert({where:{key},create:{key,resource:'warehouseContainers',action:key.split('.').slice(2).join('.')},update:{}});
 version=(await db.companyMembership.findUniqueOrThrow({where:{id:target.id}})).authorizationVersion;
 // Synthetic authority records belong only to this disposable fixture. Runtime
 // grants below are issued through the actual proposal/approval/acceptance service.
 for(const [member,roleName] of [[maker,'maker'],[checker,'checker']] as const){const v=(await db.companyMembership.findUniqueOrThrow({where:{id:member.id}})).authorizationVersion;await pool.query('INSERT INTO "HandlingDelegationCeiling"(id,"tenantId","companyId","membershipId",revision,profiles,"warehouseIds","permitFingerprint","acceptedAt","baseAuthorizationVersion",enabled,"delegationRole",intent,"operatorId","keyFingerprint") VALUES($1,$2,$3,$4,1,$5,$6,$7,clock_timestamp(),$8,true,$9,\'{}\',\'disposable-owner-fixture\',$7)',[randomUUID(),member.tenantId,member.companyId,member.id,Object.keys(HANDLING_PROFILES),[one,two].sort(),'a'.repeat(64),v,roleName]);}
 baseline=await digest();
});
afterAll(async()=>{expect(await digest()).toEqual(baseline);await db.$disconnect();await pool.end();await (require("../../src/config/prismaClient").default as PrismaClient).$disconnect();});
test('existing employee personally accepts independent handling supplement, without base-version changes',async()=>{
 await expect(tx(t=>requireHandlingActor(t,actor(),'warehouse.container.read'))).rejects.toMatchObject({statusCode:403});
 const p=access('propose');proposalId=p.operationId;await mutateHandlingAccess(db,actor(maker),p);
 await expect(mutateHandlingAccess(db,actor(maker),access('approve',{proposalId}))).rejects.toMatchObject({statusCode:403});
 const c=access('approve',{proposalId});approvalId=c.operationId;await mutateHandlingAccess(db,actor(checker),c);
 await expect(mutateHandlingAccess(db,actor(checker),access('accept',{proposalId,approvalId}))).rejects.toMatchObject({statusCode:403});
 await mutateHandlingAccess(db,actor(),access('accept',{proposalId,approvalId}));
 expect((await tx(t=>requireHandlingActor(t,actor(),'warehouse.container.close'))).profile).toBe('handling-packer.v1');
 expect((await db.companyMembership.findUniqueOrThrow({where:{id:target.id}})).authorizationVersion).toBe(version);
 await expect(tx(t=>requireHandlingActor(t,actor(),'warehouse.container.inspect'))).rejects.toMatchObject({statusCode:403});
});
test('create/replay is exact actor/content bound; cross-scope access causes no writes',async()=>{
 const v=createInput(),first=await tx(t=>mutatePackedLoad(t,actor(),'create',v));expect(await tx(t=>mutatePackedLoad(t,actor(),'create',v))).toEqual(first);
 await expect(tx(t=>mutatePackedLoad(t,actor(),'create',{...v,kind:'pallet'}))).rejects.toMatchObject({statusCode:409});
 const count=(await pool.query('SELECT count(*)::int n FROM "PackedLoad"')).rows[0].n;
 await expect(tx(t=>mutatePackedLoad(t,actor(),'create',{...createInput(),nextUnloadWarehouseId:ids.warehouses.unrelated}))).rejects.toMatchObject({statusCode:403});
 const foreign=fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.multiUnrelated)!;
 await expect(tx(t=>mutatePackedLoad(t,actor(foreign),'create',createInput()))).rejects.toMatchObject({statusCode:403});
 expect((await pool.query('SELECT count(*)::int n FROM "PackedLoad"')).rows[0].n).toBe(count);
});
async function insertMember(loadId:string){return tx(async t=>{const operationId=randomUUID();await t.$executeRaw`INSERT INTO "PackedLoadMember"(id,"tenantId","companyId","loadId","orderId","parcelId","routeBasis","addedOperationId") VALUES(${randomUUID()}::uuid,${target.tenantId}::uuid,${target.companyId}::uuid,${loadId}::uuid,${ids.orders.transAsiaUz}::uuid,${parcelId}::uuid,'{}'::jsonb,${operationId}::uuid)`;return handlingReceipt(t,actor(),'fixture-member',{operationId},canonicalHash({operationId}),{loadId},loadId);});}
test('database arbitrates concurrent active memberships; no second active container',async()=>{
 const a=createInput(),b=createInput();await tx(t=>mutatePackedLoad(t,actor(),'create',a));await tx(t=>mutatePackedLoad(t,actor(),'create',b));
 const results=await Promise.allSettled([insertMember(a.loadId),insertMember(b.loadId)]);
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
 expect((await pool.query('SELECT count(*)::int n FROM "PackedLoadMember" WHERE "parcelId"=$1 AND "removedAt" IS NULL',[parcelId])).rows[0].n).toBe(1);
});
test('compound owner identity rejects same-tenant cross-company parcel references',async()=>{
 const v=createInput();await tx(t=>mutatePackedLoad(t,actor(),'create',v));
 const otherParcel=await db.parcel.create({data:{orderId:ids.orders.transAsiaDe,pieceNo:1,pieceTotal:1,parcelCode:'SYNTHETIC-FOREIGN-1/1'}});
 await expect(tx(async t=>{const op=randomUUID();await t.$executeRaw`INSERT INTO "PackedLoadMember"(id,"tenantId","companyId","loadId","orderId","parcelId","routeBasis","addedOperationId") VALUES(${randomUUID()}::uuid,${target.tenantId}::uuid,${target.companyId}::uuid,${v.loadId}::uuid,${ids.orders.transAsiaDe}::uuid,${otherParcel.id}::uuid,'{}'::jsonb,${op}::uuid)`;})).rejects.toBeTruthy();
});
test('operation and event history cannot be overwritten or deleted',async()=>{
 const id=(await pool.query('SELECT id FROM "HandlingOperation" LIMIT 1')).rows[0].id;
 await expect(pool.query('UPDATE "HandlingOperation" SET result=\'{}\' WHERE id=$1',[id])).rejects.toMatchObject({code:'23514'});
 await expect(pool.query('DELETE FROM "HandlingEvent" WHERE "operationId"=$1',[id])).rejects.toMatchObject({code:'23514'});
});
test('frozen closed revision is exact, cannot be edited, and cannot gain members later',async()=>{
 const member=(await pool.query('SELECT * FROM "PackedLoadMember" WHERE "parcelId"=$1 AND "removedAt" IS NULL',[parcelId])).rows[0],revisionId=randomUUID(),operationId=randomUUID();
 await tx(async t=>{
  await t.$executeRaw`INSERT INTO "PackedLoadRevision"(id,"tenantId","companyId","loadId","loadVersion","manifestHash","parcelCount","originWarehouseId","nextUnloadWarehouseId","closureMethod","sealNumber",declaration,"actorMembershipId","operationId") VALUES(${revisionId}::uuid,${target.tenantId}::uuid,${target.companyId}::uuid,${member.loadId}::uuid,1,${'b'.repeat(64)},1,${one}::uuid,${two}::uuid,'serialized-tamper-evident','SYN-SEAL-001','Synthetic exact closure verified',${target.id}::uuid,${operationId}::uuid)`;
  await t.$executeRaw`INSERT INTO "PackedLoadRevisionParcel"("revisionId","loadId","tenantId","companyId","memberId","orderId","parcelId","routeBasis") SELECT ${revisionId}::uuid,"loadId","tenantId","companyId",id,"orderId","parcelId","routeBasis" FROM "PackedLoadMember" WHERE id=${member.id}::uuid`;
  await t.$executeRaw`UPDATE "PackedLoad" SET status='closed',version=1,"revisionId"=${revisionId}::uuid WHERE id=${member.loadId}::uuid`;
  await handlingReceipt(t,actor(),'fixture-close',{operationId},canonicalHash({operationId}),{loadId:member.loadId},member.loadId);
 });
 await expect(pool.query('UPDATE "PackedLoadRevision" SET "sealNumber"=\'OTHER\' WHERE id=$1',[revisionId])).rejects.toMatchObject({code:'23514'});
 await expect(pool.query('INSERT INTO "PackedLoadRevisionParcel"("revisionId","loadId","tenantId","companyId","memberId","orderId","parcelId","routeBasis") SELECT "revisionId","loadId","tenantId","companyId","memberId","orderId","parcelId","routeBasis" FROM "PackedLoadRevisionParcel" WHERE "revisionId"=$1',[revisionId])).rejects.toMatchObject({code:'23514'});
 const before=(await pool.query('SELECT count(*)::int n FROM "PackedLoadMember" WHERE "loadId"=$1 AND "removedAt" IS NULL',[member.loadId])).rows;
 await expect(pool.query('UPDATE "PackedLoadMember" SET "removedAt"=clock_timestamp(),"removedOperationId"=$2 WHERE id=$1',[member.id,operationId])).rejects.toMatchObject({code:'23514'});
 expect((await pool.query('SELECT count(*)::int n FROM "PackedLoadMember" WHERE "loadId"=$1 AND "removedAt" IS NULL',[member.loadId])).rows).toEqual(before);
});
test('snapshot count is verified once at commit; later inserts cannot silently add arrivals',async()=>{
 const snapshotId=randomUUID();
 await pool.query('INSERT INTO "BulkPlanningSelection"(id,"tenantId","companyId","actorMembershipId","originWarehouseId",filters,"basisHash","parcelCount") VALUES($1,$2,$3,$4,$5,\'{}\',$6,0)',[snapshotId,target.tenantId,target.companyId,target.id,one,'a'.repeat(64)]);
 await expect(pool.query('INSERT INTO "BulkPlanningSelectionParcel"("selectionId","tenantId","companyId","orderId","parcelId","nextUnloadWarehouseId","finalWarehouseId",included) VALUES($1,$2,$3,$4,$5,$6,$6,true)',[snapshotId,target.tenantId,target.companyId,ids.orders.transAsiaUz,parcelId,two])).rejects.toMatchObject({code:'23514'});
 await expect(pool.query('UPDATE "BulkPlanningSelection" SET "parcelCount"=1 WHERE id=$1',[snapshotId])).rejects.toMatchObject({code:'23514'});
 await expect(pool.query('INSERT INTO "BulkPlanningSelection"(id,"tenantId","companyId","actorMembershipId","originWarehouseId",filters,"basisHash","parcelCount") VALUES($1,$2,$3,$4,$5,\'{}\',$6,1)',[randomUUID(),target.tenantId,target.companyId,target.id,one,'a'.repeat(64)])).rejects.toMatchObject({code:'23514'});
});


test('actual authenticated HTTP creates/reopens exact loads; anonymous, missing-supplement and cross-scope actions fail without cargo writes',async()=>{
 process.env.JWT_SECRET=randomUUID()+randomUUID();process.env.REFRESH_TOKEN_SECRET=randomUUID()+randomUUID();
 const password=randomUUID()+'-FixtureOnly!';
 for(const m of [target,checker])await db.user.update({where:{id:m.userId},data:{password:await bcrypt.hash(password,10)}});
 const app=Fastify({logger:false}),limiter=createAbuseRateLimiter({environment:'test',sharedStore:new BoundedLocalRateLimitStore(1000),localFallbackEnabled:false});
 await app.register(authRoutes,{prefix:'/api/auth',rateLimiter:limiter,recoveryConfig:null,startMailWorker:false});
 await app.register(handlingRoutes,{prefix:'/api/warehouse-handling',rateLimiter:limiter});
 const origin=await app.listen({host:'127.0.0.1',port:0});
 const request=(path:string,body?:unknown,token?:string)=>fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
 const login=async(m=target)=>{const user=await db.user.findUniqueOrThrow({where:{id:m.userId},select:{email:true}});const r=await request('/api/auth/login',{email:user.email,password,companyMembershipId:m.id});expect(r.status).toBe(200);return (await r.json() as {token:string}).token;};
 try{
  expect((await request('/api/warehouse-handling/access')).status).toBe(401);
  const token=await login(),denied=await login(checker);
  const accessResponse=await request('/api/warehouse-handling/access',undefined,token);expect(accessResponse.status).toBe(200);
  const a=await accessResponse.json() as {capabilities:string[];capabilityWarehouses:Record<string,string[]>};expect(a.capabilities).toContain('warehouse.container.pack');expect(a.capabilityWarehouses['warehouse.container.pack'].sort()).toEqual([one,two].sort());
  expect((await request('/api/warehouse-handling/access',undefined,denied)).status).toBe(403);
  const v=createInput(),r=await request('/api/warehouse-handling/loads/create',v,token);expect(r.status).toBe(200);const receipt=await r.json();
  expect(await (await request('/api/warehouse-handling/loads/create',v,token)).json()).toEqual(receipt);
  const detail=await request('/api/warehouse-handling/load?loadId='+v.loadId,undefined,token);expect(detail.status).toBe(200);expect((await detail.json() as {load:{id:string}}).load.id).toBe(v.loadId);
  const label=await request('/api/warehouse-handling/load-label?loadId='+v.loadId,undefined,token);expect(label.status).toBe(200);const printed=await label.json() as {barcode:string;svg:string};expect(printed.barcode).toBe('CPLOAD-'+v.loadId.toUpperCase());expect(printed.svg).toContain('<svg');expect(printed.svg).not.toContain('<script');
  const count=(await pool.query('SELECT count(*)::int n FROM "PackedLoad"')).rows[0].n;
  expect((await request('/api/warehouse-handling/loads/create',{...createInput(),nextUnloadWarehouseId:ids.warehouses.unrelated},token)).status).toBe(403);
  expect((await request('/api/warehouse-handling/load?loadId='+v.loadId,undefined,denied)).status).toBe(403);
  expect((await pool.query('SELECT count(*)::int n FROM "PackedLoad"')).rows[0].n).toBe(count);
  const locker=await pool.connect(),blockedOperation=randomUUID();try{await locker.query('BEGIN');await locker.query('SELECT id FROM "PackedLoad" WHERE id=$1 FOR UPDATE',[v.loadId]);const start=performance.now();const blocked=await request('/api/warehouse-handling/loads/close',{operationId:blockedOperation,loadId:v.loadId,expectedVersion:0,physicallyVerified:true,declaration:'Disposable exact lock timeout validation',closure:{closureMethod:'unsealed',sealNumber:null}},token),waitMs=performance.now()-start;expect(blocked.status).toBe(503);expect(waitMs).toBeGreaterThanOrEqual(2900);expect(waitMs).toBeLessThan(12000);expect((await pool.query('SELECT 1 FROM "HandlingOperation" WHERE id=$1',[blockedOperation])).rowCount).toBe(0);writeFileSync('node_modules/.cache/warehouse-handling/lock-timeout-result.json',JSON.stringify({fixtureOnly:true,realAuthenticatedHttp:true,configuredLockTimeoutMs:3000,observedRequestMs:waitMs,responseStatus:blocked.status,committedOperation:false},null,2));}finally{await locker.query('ROLLBACK');locker.release();}
 }finally{await app.close();}
});


test('deferred batch completion rejects a child receipt for different exact parcels; incomplete scan units roll back',async()=>{
 // Database-integrity fixture only: no claimed handover or custody execution.
 const tripId=randomUUID(),stopId=randomUUID(),preparationId=randomUUID(),reviewId=randomUUID(),operationId=randomUUID();
 await db.linehaulTrip.create({data:{id:tripId,tenantId:target.tenantId,companyId:target.companyId,reference:'SYN-GUARD-'+randomUUID(),routeMode:'direct',departureTimezone:'UTC',limits:{stops:20,orders:25,parcels:250}}});
 await db.linehaulTripStop.create({data:{id:stopId,tenantId:target.tenantId,companyId:target.companyId,tripId,sequence:1,warehouseId:one}});
 await pool.query('INSERT INTO "HandlingPreparation"(id,"tenantId","companyId","actorMembershipId","tripId","stopId",kind) VALUES($1,$2,$3,$4,$5,$6,\'offer-load\')',[preparationId,target.tenantId,target.companyId,target.id,tripId,stopId]);
 await tx(async t=>{
  await t.$executeRaw`INSERT INTO "HandlingBatchReview"(id,"tenantId","companyId","preparationId","preparationVersion","actorMembershipId","basisHash",basis,"operationId") VALUES(${reviewId}::uuid,${target.tenantId}::uuid,${target.companyId}::uuid,${preparationId}::uuid,0,${target.id}::uuid,${'a'.repeat(64)},'{}',${operationId}::uuid)`;
  await handlingReceipt(t,actor(),'fixture-review',{operationId},canonicalHash({operationId}),{preparationId});
 });
 const intent={tripId,stopId,children:[{operationId:randomUUID(),orderId:ids.orders.transAsiaUz,kind:'offer-load',parcelIds:[parcelId],expectedVersion:0}]};
 await expect(tx(async t=>{
  const c=intent.children[0];
  const wrong={tripId,stopId,kind:c.kind,v:{parcelIds:[randomUUID()],expectedVersion:0}};
  await t.$executeRaw`INSERT INTO "WarehouseOperation"("operationId","tenantId","companyId","orderId","actorMembershipId","intentHash",intent,kind,result) VALUES(${c.operationId}::uuid,${target.tenantId}::uuid,${target.companyId}::uuid,${c.orderId}::uuid,${target.id}::uuid,${'c'.repeat(64)},${JSON.stringify(wrong)}::jsonb,${c.kind},'{}')`;
  await t.$executeRaw`INSERT INTO "HandlingExecutionUnit"(id,"tenantId","companyId","reviewId",ordinal,"actorMembershipId","confirmationOperationId","intentHash",intent,result) VALUES(${randomUUID()}::uuid,${target.tenantId}::uuid,${target.companyId}::uuid,${reviewId}::uuid,0,${target.id}::uuid,${randomUUID()}::uuid,${'a'.repeat(64)},${JSON.stringify(intent)}::jsonb,'{}')`;
 })).rejects.toMatchObject({message:expect.stringContaining('Canonical child receipt does not match')});
 expect((await pool.query('SELECT count(*)::int n FROM "WarehouseOperation" WHERE "operationId"=$1',[intent.children[0].operationId])).rows[0].n).toBe(0);
 const scanId=randomUUID(),scanOperation=randomUUID();
 await expect(tx(async t=>{
  await t.$executeRaw`INSERT INTO "HandlingPreparationScan"(id,"tenantId","companyId","preparationId","looseParcelId","looseOrderId","addedOperationId") VALUES(${scanId}::uuid,${target.tenantId}::uuid,${target.companyId}::uuid,${preparationId}::uuid,${parcelId}::uuid,${ids.orders.transAsiaUz}::uuid,${scanOperation}::uuid)`;
  await handlingReceipt(t,actor(),'fixture-scan',{operationId:scanOperation},canonicalHash({operationId:scanOperation}),{preparationId});
 })).rejects.toMatchObject({message:expect.stringContaining('Exact loose scan membership required')});
 expect((await pool.query('SELECT count(*)::int n FROM "HandlingPreparationScan" WHERE id=$1',[scanId])).rows[0].n).toBe(0);
});


test('separate inspector acceptance preserves packer access and exposes its exact narrower capability scope',async()=>{
 const before=await db.companyMembership.findUniqueOrThrow({where:{id:target.id}});
 const proposal=access('propose',{profile:'handling-inspector.v1',warehouseIds:[one]});await mutateHandlingAccess(db,actor(maker),proposal);
 const approval=access('approve',{profile:'handling-inspector.v1',warehouseIds:[one],proposalId:proposal.operationId});await mutateHandlingAccess(db,actor(checker),approval);
 await mutateHandlingAccess(db,actor(),access('accept',{profile:'handling-inspector.v1',warehouseIds:[one],proposalId:proposal.operationId,approvalId:approval.operationId}));
 const view=await tx(t=>handlingAccess(t,actor()));expect(view.capabilityWarehouses['warehouse.container.inspect']).toEqual([one]);expect(view.capabilityWarehouses['warehouse.container.pack'].sort()).toEqual([one,two].sort());
 expect((await db.companyMembership.findUniqueOrThrow({where:{id:target.id}})).authorizationVersion).toBe(before.authorizationVersion);
 const closed=(await pool.query('SELECT id FROM "PackedLoad" WHERE status=\'closed\' LIMIT 1')).rows[0];
 const detail=await tx(t=>handlingLoadDetail(t,actor(),{loadId:closed.id}));expect(detail.items).toHaveLength(1);expect(detail.custody.warehouses.reduce((n,w)=>n+w.parcels,0)+detail.custody.withRecordedDriver+detail.custody.unconfirmed).toBe(1);
 await mutateHandlingAccess(db,actor(maker),access('revoke',{profile:'handling-inspector.v1',warehouseIds:[one]}));
 await expect(tx(t=>requireHandlingActor(t,actor(),'warehouse.container.inspect'))).rejects.toMatchObject({statusCode:403});
 expect((await tx(t=>requireHandlingActor(t,actor(),'warehouse.container.pack'))).warehouseIds.sort()).toEqual([one,two].sort());
});

test('an empty open load can be explicitly cancelled without custody or asset-use ambiguity',async()=>{
 const input=createInput(),opened=await tx(t=>mutatePackedLoad(t,actor(),'create',input)),original={operationId:randomUUID(),loadId:input.loadId,expectedVersion:0,physicallyEmptied:true,reason:'Disposable physical emptying and cancellation verified'};
 const result=await tx(t=>mutatePackedLoad(t,actor(),'cancel',original));expect(result).toMatchObject({status:'cancelled',version:1,custodyChanged:false});expect(await tx(t=>mutatePackedLoad(t,actor(),'cancel',original))).toEqual(result);expect(await tx(t=>mutatePackedLoad(t,actor(),'create',input))).toEqual(opened);expect(await digest()).toEqual(baseline);
});
