import {Pool} from "pg";
import {PrismaClient} from "@prisma/client";
import {PrismaPg} from "@prisma/adapter-pg";
import {randomUUID} from "crypto";
import {createTenantDemoFixture,TENANT_DEMO_IDS as ids} from "../../src/modules/tenancy/demo-fixtures";
import {persistTenantDemoFixture} from "../tenancy/postgres-fixture.persistence";
import {saveCoverageDraft,spatialQuery} from "../../src/modules/delivery-zones/drafts";
import {reviewCoverage,publishCoverage} from "../../src/modules/delivery-zones/publication";
import {matchDeliveryCoverage,findCoverageConflicts} from "../../src/modules/delivery-zones/spatial-repository";
import type {CoverageGeometry} from "../../src/modules/delivery-zones/geometry";
import {coverageReviewItems,coverageWorkspace} from "../../src/modules/delivery-zones/read";

const url=process.env.CARGOPILOT_ZONE_SPATIAL_TEST_URL;
if(!url) throw Error("Disposable PostGIS URL required");
const target=new URL(url);
if(target.hostname!=="127.0.0.1"||!/^\/(cp_zone_disposable|cp_worker_[a-f0-9]{12})$/.test(target.pathname)||target.port==="62137") throw Error("Refusing non-disposable database");
const pool=new Pool({connectionString:url,max:3,connectionTimeoutMillis:5000,statement_timeout:10000});
const db=new PrismaClient({adapter:new PrismaPg({connectionString:url,max:4,connectionTimeoutMillis:5000})});
const fixture=createTenantDemoFixture();
const a=fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.multiTransAsiaUz)!;
const b=fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.multiUnrelated)!;
const c=fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.multiTransAsiaDe)!;
const actor=(m=a):any=>({...m,id:m.userId,membershipId:m.id,companyMembershipId:m.id});
const transaction=<T>(work:(tx:any)=>Promise<T>)=>db.$transaction(work,{maxWait:10000,timeout:15000});
const box=(x:number)=>({type:"Polygon",coordinates:[[[x,0],[x+1,0],[x+1,1],[x,1],[x,0]]]});
const draft=(x:number)=>({operationId:randomUUID(),zoneId:randomUUID(),expectedVersion:0,baseRevisionId:null,action:"publish",name:"Disposable coverage",warehouseId:ids.warehouses.transAsiaUz,serviceTypes:["DOOR_TO_DOOR"],boundary:box(x),reason:"Synthetic test"});
async function saved(x:number){const input=draft(x);await transaction(tx=>saveCoverageDraft(tx,actor(),input));return input;}
async function reviewed(input:ReturnType<typeof draft>){return (await transaction(tx=>reviewCoverage(tx,actor(),{operationId:randomUUID(),zoneId:input.zoneId,expectedVersion:1}))).result as any;}
async function publish(review:any){return transaction(tx=>publishCoverage(tx,actor(),{operationId:randomUUID(),reviewId:review.id,basisHash:review.basisHash}));}
jest.setTimeout(60000);
beforeAll(async()=>{
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    if(!(await client.query('SELECT 1 FROM "Tenant" LIMIT 1')).rowCount) await persistTenantDemoFixture(client,fixture);
    for(const m of [a,b,c]){
      const roleId=randomUUID();
      await client.query('INSERT INTO "Role"(id,code,name,"companyId","updatedAt") VALUES($1,$2,$2,$3,now())',[roleId,`coverage-fixture-${roleId}`,m.companyId]);
      for(const key of ["deliveryZone.read","deliveryZone.edit","deliveryZone.publish"]){
        const p=(await client.query('INSERT INTO "Permission"(key,resource,action,"updatedAt") VALUES($1,\'deliveryZone\',$2,now()) ON CONFLICT(key) DO UPDATE SET key=EXCLUDED.key RETURNING id',[key,key.split('.')[1]])).rows[0];
        await client.query('INSERT INTO "RolePermission"("roleId","permissionId") VALUES($1,$2)',[roleId,p.id]);
      }
      await client.query('INSERT INTO "MembershipRole"("membershipId","roleId") VALUES($1,$2)',[m.id,roleId]);
      await client.query('INSERT INTO "MembershipScope"("membershipId","scopeType","scopeRefId","updatedAt") VALUES($1,\'warehouse\',$2,now()) ON CONFLICT DO NOTHING',[m.id,m===a?ids.warehouses.transAsiaUz:m===c?ids.warehouses.transAsiaDe:ids.warehouses.unrelated]);
    }
    await client.query("COMMIT");
  }finally{await client.query("ROLLBACK");client.release();}
});
afterAll(async()=>{await db.$disconnect();await pool.end();});
test("save receipt survives lost response and conflicting reuse is rejected",async()=>{
  const input=draft(-170);
  const first=await transaction(tx=>saveCoverageDraft(tx,actor(),input));
  const replay=await transaction(tx=>saveCoverageDraft(tx,actor(),input));
  expect(replay).toEqual({result:first.result,replayed:true});
  await expect(transaction(tx=>saveCoverageDraft(tx,actor(),{...input,name:"Changed"}))).rejects.toMatchObject({statusCode:409});
});
test("missing context, permission and foreign warehouse cannot write",async()=>{
  const before=(await pool.query('SELECT count(*)::int n FROM "DeliveryCoverageOperation"')).rows[0].n;
  for(const who of [{},actor(fixture.companyMemberships.find(m=>m.id===ids.companyMemberships.makerTransAsiaUz)!),actor(b)])
    await expect(transaction(tx=>saveCoverageDraft(tx,who as any,draft(-160)))).rejects.toMatchObject({statusCode:403});
  expect((await pool.query('SELECT count(*)::int n FROM "DeliveryCoverageOperation"')).rows[0].n).toBe(before);
});
test("publication matches only its company and does not establish transport or dispatch",async()=>{
  const input=await saved(-150);await publish(await reviewed(input));
  const result=await transaction(tx=>matchDeliveryCoverage(spatialQuery(tx),a,{longitude:-149.5,latitude:0.5,serviceType:"DOOR_TO_DOOR"}));
  expect(result).toMatchObject({status:"matched",transportPath:{status:"not_evaluated"},dispatchEligibility:{status:"not_evaluated"}});
  const foreign=await transaction(tx=>matchDeliveryCoverage(spatialQuery(tx),b,{longitude:-149.5,latitude:0.5,serviceType:"DOOR_TO_DOOR"}));
  expect(foreign.matches).toHaveLength(0);
});
test("competing publication admits one generation and invalidates other review",async()=>{
  const one=await saved(-140),two=await saved(-130),r1=await reviewed(one),r2=await reviewed(two);
  const results=await Promise.allSettled([publish(r1),publish(r2)]);
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  expect((results.find(r=>r.status==="rejected") as PromiseRejectedResult).reason).toMatchObject({statusCode:409});
});
test("retirement preserves immutable revision and removes effective match",async()=>{
  const input=await saved(-120),publication=(await publish(await reviewed(input))).result as any;
  await transaction(tx=>saveCoverageDraft(tx,actor(),{...input,operationId:randomUUID(),expectedVersion:2,baseRevisionId:publication.revisionId,action:"retire",reason:"Retire synthetic coverage"}));
  const review=(await transaction(tx=>reviewCoverage(tx,actor(),{operationId:randomUUID(),zoneId:input.zoneId,expectedVersion:3}))).result as any;
  await publish(review);
  expect((await transaction(tx=>matchDeliveryCoverage(spatialQuery(tx),a,{longitude:-119.5,latitude:0.5,serviceType:"DOOR_TO_DOOR"}))).status).toBe("outside_coverage");
  expect((await pool.query('SELECT count(*)::int n FROM "DeliveryZoneRevision" WHERE "zoneId"=$1',[input.zoneId])).rows[0].n).toBe(2);
  await expect(pool.query('UPDATE "DeliveryZoneRevision" SET reason=\'changed\' WHERE id=$1',[publication.revisionId])).rejects.toThrow("append-only");
});

test("known foreign review IDs and missing shipment scope cannot disclose impact rows",async()=>{
 const input=await saved(-110),review=await reviewed(input);
 expect(await transaction(tx=>coverageReviewItems(tx,actor(),{reviewId:review.id}))).toEqual({visible:false,items:[],next:null});
 await expect(transaction(tx=>coverageReviewItems(tx,actor(b),{reviewId:review.id}))).rejects.toMatchObject({statusCode:404});
 const foreign=await transaction(tx=>coverageWorkspace(tx,actor(b)));
 expect(foreign.zones.some(z=>z.id===input.zoneId)).toBe(false);
 const sameTenant=await transaction(tx=>coverageWorkspace(tx,actor(c)));
 expect(sameTenant.zones.some(z=>z.id===input.zoneId)).toBe(false);
 await expect(transaction(tx=>coverageReviewItems(tx,actor(c),{reviewId:review.id}))).rejects.toMatchObject({statusCode:404});
 await expect(transaction(tx=>saveCoverageDraft(tx,actor(c),{...input,operationId:randomUUID(),warehouseId:ids.warehouses.transAsiaDe}))).rejects.toMatchObject({statusCode:404});
});

test("changed draft invalidates a reviewed publication without a revision write",async()=>{
 const input=await saved(-100),review=await reviewed(input);
 await transaction(tx=>saveCoverageDraft(tx,actor(),{...input,operationId:randomUUID(),expectedVersion:1,name:"Updated draft"}));
 await expect(publish(review)).rejects.toMatchObject({statusCode:409});
 expect((await pool.query('SELECT count(*)::int n FROM "DeliveryZoneRevision" WHERE "zoneId"=$1',[input.zoneId])).rows[0].n).toBe(0);
});

test("overlap on a different explicit service is valid; same-service overlap is blocked",async()=>{
 const first=await saved(-90);await publish(await reviewed(first));
 const other={...draft(-90),serviceTypes:["POINT_TO_DOOR"]};await transaction(tx=>saveCoverageDraft(tx,actor(),other));await publish(await reviewed(other));
 const duplicate=await saved(-90);await expect(reviewed(duplicate)).rejects.toMatchObject({statusCode:409});
 for(const serviceType of ["DOOR_TO_DOOR","POINT_TO_DOOR"]){
  const result=await transaction(tx=>matchDeliveryCoverage(spatialQuery(tx),a,{longitude:-89.5,latitude:0.5,serviceType}));expect(result.matches).toHaveLength(1);
 }
});

test("incomplete drafts can be saved but never reviewed as live coverage",async()=>{
 const input={...draft(-80),boundary:{type:"MultiPolygon",coordinates:[[]]}};
 await transaction(tx=>saveCoverageDraft(tx,actor(),input));
 await expect(reviewed(input as any)).rejects.toThrow("outer ring");
});

test("eight-corner concave coverage matches and conflicts by polygon, not its bounding box",async()=>{
 const boundary:CoverageGeometry={type:"MultiPolygon",coordinates:[[[[-75,14],[-71,14],[-71,13],[-74,13],[-74,11],[-71,11],[-71,10],[-75,10],[-75,14]]]]};
 const input={...draft(-75),boundary};
 await transaction(tx=>saveCoverageDraft(tx,actor(),input));
 const reopened=await transaction(tx=>coverageWorkspace(tx,actor()));
 expect(reopened.zones.find(z=>z.id===input.zoneId)?.boundary).toEqual(boundary);
 await publish(await reviewed(input as any));
 const match=(longitude:number,latitude:number)=>transaction(tx=>matchDeliveryCoverage(spatialQuery(tx),a,{longitude,latitude,serviceType:"DOOR_TO_DOOR"}));
 expect((await match(-74.5,12)).status).toBe("matched");
 expect((await match(-72,12)).status).toBe("outside_coverage");
 const square=(left:number,right:number):CoverageGeometry=>({type:"MultiPolygon",coordinates:[[[[left,11.5],[right,11.5],[right,12.5],[left,12.5],[left,11.5]]]]});
 const gap=square(-73,-72),overlap=square(-74.8,-74.2);
 const comparison=await pool.query(`WITH s AS(SELECT ST_SetSRID(ST_GeomFromGeoJSON($1::text),4326) g,ST_SetSRID(ST_GeomFromGeoJSON($2::text),4326) gap) SELECT ST_Covers(ST_Envelope(g),ST_SetSRID(ST_MakePoint(-72,12),4326)) AS envelope_match,ST_Covers(g,ST_SetSRID(ST_MakePoint(-72,12),4326)) AS polygon_match,g && gap AS bounding_boxes_overlap FROM s`,[JSON.stringify(boundary),JSON.stringify(gap)]);
 expect(comparison.rows[0]).toEqual({envelope_match:true,polygon_match:false,bounding_boxes_overlap:true});
 const conflicts=(candidate:typeof gap)=>transaction(tx=>findCoverageConflicts(spatialQuery(tx),a,randomUUID(),candidate,["DOOR_TO_DOOR"]));
 expect(await conflicts(gap)).toHaveLength(0);
 expect((await conflicts(overlap)).map(c=>c.zoneId)).toContain(input.zoneId);
 const gapInput={...draft(-73),boundary:gap};
 await transaction(tx=>saveCoverageDraft(tx,actor(),gapInput));
 await expect(reviewed(gapInput as any)).resolves.toHaveProperty("basisHash");
 const overlapInput={...draft(-74.8),boundary:overlap};
 await transaction(tx=>saveCoverageDraft(tx,actor(),overlapInput));
 await expect(reviewed(overlapInput as any)).rejects.toMatchObject({statusCode:409});
});

test("lost review and publication responses replay their original receipts",async()=>{
 const input=await saved(-65),reviewInput={operationId:randomUUID(),zoneId:input.zoneId,expectedVersion:1};
 const review=await transaction(tx=>reviewCoverage(tx,actor(),reviewInput));
 expect(await transaction(tx=>reviewCoverage(tx,actor(),reviewInput))).toEqual({result:review.result,replayed:true});
 const r=review.result as any,publishInput={operationId:randomUUID(),reviewId:r.id,basisHash:r.basisHash};
 const published=await transaction(tx=>publishCoverage(tx,actor(),publishInput));
 expect(await transaction(tx=>publishCoverage(tx,actor(),publishInput))).toEqual({result:published.result,replayed:true});
 await expect(transaction(tx=>publishCoverage(tx,actor(),{...publishInput,basisHash:"0".repeat(64)}))).rejects.toMatchObject({statusCode:409});
});

test("transaction failure rolls back draft, review and publication as complete units",async()=>{
 const tables=["DeliveryZone","DeliveryZoneDraft","DeliveryZoneRevision","DeliveryCoverageCatalog","DeliveryCoverageOperation","DeliveryCoverageEvent","DeliveryCoverageReview","DeliveryCoverageReviewItem"];
 const snapshot=async()=>{const result:Record<string,string>={};for(const table of tables)result[table]=(await pool.query(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text)::text,'[]')) AS digest FROM "${table}" t`)).rows[0].digest;return result;};
 const input=draft(-60),before=await snapshot();
 await expect(transaction(async tx=>{await saveCoverageDraft(tx,actor(),input);throw Error("Injected transaction failure");})).rejects.toThrow("Injected");expect(await snapshot()).toEqual(before);
 await transaction(tx=>saveCoverageDraft(tx,actor(),input));const savedState=await snapshot();
 const reviewInput={operationId:randomUUID(),zoneId:input.zoneId,expectedVersion:1};
 await expect(transaction(async tx=>{await reviewCoverage(tx,actor(),reviewInput);throw Error("Injected transaction failure");})).rejects.toThrow("Injected");expect(await snapshot()).toEqual(savedState);
 const review=await reviewed(input),reviewedState=await snapshot();
 await expect(transaction(async tx=>{await publishCoverage(tx,actor(),{operationId:randomUUID(),reviewId:review.id,basisHash:review.basisHash});throw Error("Injected transaction failure");})).rejects.toThrow("Injected");expect(await snapshot()).toEqual(reviewedState);
});

test("impact includes eligible rows beyond page one and rejects changed order basis",async()=>{
 const input=await saved(-55);
 for(let i=0;i<27;i++)await db.order.create({data:{id:randomUUID(),tenantId:a.tenantId,ownerOrgId:a.companyId,customerId:a.userId,orderNumber:`ZONE-IMPACT-${i}-${randomUUID()}`,pickupAddress:"Synthetic pickup",dropoffAddress:"Synthetic delivery",serviceType:"DOOR_TO_DOOR",currency:"USD",dropoffLng:i===26?null:-54.5,dropoffLat:i===26?null:0.5}});
 const review=await reviewed(input);expect(review.summary.eligibleChanged).toBe(26);expect(review.summary.missingLocations).toBe(1);
 const permission=await db.permission.create({data:{key:"shipment.view",resource:"orders",action:"read"}});
 const role=await db.membershipRole.findFirstOrThrow({where:{membershipId:a.id}});
 await db.rolePermission.create({data:{roleId:role.roleId,permissionId:permission.id}});
 await db.membershipScope.create({data:{membershipId:a.id,scopeType:"company",scopeRefId:a.companyId}});
 const first=await transaction(tx=>coverageReviewItems(tx,actor(),{reviewId:review.id}));
 expect(first.visible).toBe(true);expect(first.items).toHaveLength(20);expect(first.next).toBeTruthy();
 const second=await transaction(tx=>coverageReviewItems(tx,actor(),{reviewId:review.id,after:first.next}));expect(second.items).toHaveLength(6);expect(second.next).toBeNull();
 expect(Object.keys(first.items[0]).sort()).toEqual(["current","orderId","proposed","reference"]);
 const changed=await db.order.findFirstOrThrow({where:{tenantId:a.tenantId,ownerOrgId:a.companyId,dropoffLng:-54.5}});
 await db.order.update({where:{id:changed.id},data:{dropoffLng:-50}});
 await expect(publish(review)).rejects.toMatchObject({statusCode:409});
 expect((await pool.query('SELECT count(*)::int n FROM "DeliveryZoneRevision" WHERE "zoneId"=$1',[input.zoneId])).rows[0].n).toBe(0);
});

test("publication and retirement leave operational, cash and grant records unchanged",async()=>{
 const tables=["Order","Parcel","OrderLeg","LinehaulTrip","LinehaulManifestParcel","WarehouseParcelState","WarehouseReceiptOffer","WarehouseIncident","CashCollection","CashCollectionEvent","CompanyOperationalGrant","CompanyMembership"];
 const snapshot=async()=>{const result:Record<string,string>={};for(const table of tables){if((await pool.query('SELECT to_regclass($1) AS id',[`"${table}"`])).rows[0].id)result[table]=(await pool.query(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text)::text,'[]')) AS digest FROM "${table}" t`)).rows[0].digest;}return result;};
 const before=await snapshot(),input=await saved(-45),active=(await publish(await reviewed(input))).result as any;
 await transaction(tx=>saveCoverageDraft(tx,actor(),{...input,operationId:randomUUID(),expectedVersion:2,baseRevisionId:active.revisionId,action:"retire",reason:"Preservation fixture"}));
 const review=(await transaction(tx=>reviewCoverage(tx,actor(),{operationId:randomUUID(),zoneId:input.zoneId,expectedVersion:3}))).result as any;await publish(review);
 expect(await snapshot()).toEqual(before);
});

test("matching stays coherent while retirement commits",async()=>{
 const input=await saved(-75),active=(await publish(await reviewed(input))).result as any;
 await transaction(tx=>saveCoverageDraft(tx,actor(),{...input,operationId:randomUUID(),expectedVersion:2,baseRevisionId:active.revisionId,action:"retire",reason:"Concurrent retirement fixture"}));
 const review=(await transaction(tx=>reviewCoverage(tx,actor(),{operationId:randomUUID(),zoneId:input.zoneId,expectedVersion:3}))).result as any;
 const reads=Array.from({length:20},()=>transaction(tx=>matchDeliveryCoverage(spatialQuery(tx),a,{longitude:-74.5,latitude:0.5,serviceType:"DOOR_TO_DOOR"})));
 const retired=publish(review);
 const results=await Promise.all(reads);await retired;
 for(const result of results){
  if(result.status==="matched"){expect(result.generation).toBe(active.generation);expect(result.matches[0].revisionId).toBe(active.revisionId);}
  else{expect(result.status).toBe("outside_coverage");expect(result.generation).toBe(active.generation+1);}
 }
});

test("actual HTTP authentication isolates company reads, receipts and writes",async()=>{
 process.env.JWT_SECRET=randomUUID()+randomUUID();process.env.REFRESH_TOKEN_SECRET=randomUUID()+randomUUID();process.env.REDIS_ENABLED="false";
 const app=require("fastify")({logger:false}),compiler=require("@fastify/type-provider-zod"),rate=require("../../src/shared/http/abuseRateLimit");
 app.setValidatorCompiler(compiler.validatorCompiler);app.setSerializerCompiler(compiler.serializerCompiler);
 const limiter=rate.createAbuseRateLimiter({environment:"test",sharedStore:new rate.BoundedLocalRateLimitStore(1000),localFallbackEnabled:false});
 await app.register(require("../../src/modules/identity-access/transport/fastify-routes").default,{prefix:"/api/auth",rateLimiter:limiter});
 await app.register(require("../../src/modules/delivery-zones/routes").default,{prefix:"/api/delivery-zones",rateLimiter:limiter});
 try{
  expect((await app.inject({method:"GET",url:"/api/delivery-zones/"})).statusCode).toBe(401);
  const password=randomUUID()+"aA9!",user=await db.user.update({where:{id:a.userId},data:{password:await require("bcryptjs").hash(password,10)},select:{email:true}});
  const login=async(m:typeof a)=>{const response=await app.inject({method:"POST",url:"/api/auth/login",payload:{email:user.email,password,companyMembershipId:m.id}});expect(response.statusCode).toBe(200);return {authorization:`Bearer ${response.json().token}`};};
  const headers=await login(a),foreign=await login(b),input=draft(-70);
  const first=await app.inject({method:"POST",url:"/api/delivery-zones/save",headers,payload:input});expect(first.statusCode).toBe(200);
  const replay=await app.inject({method:"POST",url:"/api/delivery-zones/save",headers,payload:input});expect(replay.json().replayed).toBe(true);
  expect((await app.inject({method:"GET",url:`/api/delivery-zones/operation?operationId=${input.operationId}`,headers})).statusCode).toBe(200);
  expect((await app.inject({method:"GET",url:`/api/delivery-zones/operation?operationId=${input.operationId}`,headers:foreign})).statusCode).toBe(404);
  expect((await app.inject({method:"GET",url:`/api/delivery-zones/history?zoneId=${input.zoneId}`,headers:foreign})).statusCode).toBe(404);
  const before=(await pool.query('SELECT count(*)::int n FROM "DeliveryCoverageOperation"')).rows[0].n;
  expect((await app.inject({method:"POST",url:"/api/delivery-zones/save",headers:foreign,payload:draft(-60)})).statusCode).toBe(403);
  expect((await pool.query('SELECT count(*)::int n FROM "DeliveryCoverageOperation"')).rows[0].n).toBe(before);
  // Real missing-schema infrastructure failure must never become an empty catalog
  // or an outside-coverage result. This rename affects only the owned disposable DB.
  await pool.query('ALTER TABLE "DeliveryZoneRevision" RENAME TO "_CPUnavailableZoneRevision"');
  try{
   const unavailable=await app.inject({method:"GET",url:"/api/delivery-zones/",headers});
   expect(unavailable.statusCode).toBe(503);expect(unavailable.json().code).toBe("COVERAGE_UNAVAILABLE");
   expect(unavailable.json()).not.toHaveProperty("zones");expect(unavailable.json()).not.toHaveProperty("matches");
  }finally{await pool.query('ALTER TABLE "_CPUnavailableZoneRevision" RENAME TO "DeliveryZoneRevision"');}
  const revoked=await pool.query('DELETE FROM "MembershipScope" WHERE "membershipId"=$1 AND "scopeType"=\'warehouse\' RETURNING "scopeRefId"',[a.id]);
  expect(revoked.rowCount).toBeGreaterThan(0);
  const mutationsBefore=(await pool.query('SELECT (SELECT count(*) FROM "DeliveryCoverageOperation") AS operations,(SELECT count(*) FROM "DeliveryCoverageEvent") AS events,(SELECT count(*) FROM "DeliveryCoverageReview") AS reviews,(SELECT count(*) FROM "DeliveryZoneRevision") AS revisions')).rows[0];
  for(const url of ["/api/delivery-zones/",`/api/delivery-zones/operation?operationId=${input.operationId}`,`/api/delivery-zones/history?zoneId=${input.zoneId}`,`/api/delivery-zones/review-items?reviewId=${randomUUID()}`])expect((await app.inject({method:"GET",url,headers})).statusCode).toBe(403);
  for(const [kind,payload] of Object.entries({save:input,review:{operationId:randomUUID(),zoneId:input.zoneId,expectedVersion:1},publish:{operationId:randomUUID(),reviewId:randomUUID(),basisHash:"0".repeat(64)},validate:{zoneId:input.zoneId},test:{zoneId:input.zoneId,longitude:-69.5,latitude:0.5,serviceType:"DOOR_TO_DOOR"}}))expect((await app.inject({method:"POST",url:`/api/delivery-zones/${kind}`,headers,payload})).statusCode).toBe(403);
  expect((await pool.query('SELECT (SELECT count(*) FROM "DeliveryCoverageOperation") AS operations,(SELECT count(*) FROM "DeliveryCoverageEvent") AS events,(SELECT count(*) FROM "DeliveryCoverageReview") AS reviews,(SELECT count(*) FROM "DeliveryZoneRevision") AS revisions')).rows[0]).toEqual(mutationsBefore);
  await db.companyMembership.update({where:{id:a.id},data:{status:"suspended"}});
  expect((await app.inject({method:"GET",url:"/api/delivery-zones/",headers})).statusCode).toBe(401);
 }finally{await app.close();await require("../../src/config/prismaClient").default.$disconnect();}
});

test("runtime installer grants only the allowlist and preserves immutable history",async()=>{
 const role="cp_zone_runtime_"+randomUUID().replace(/-/g,""),client=await pool.connect();
 try{
  await client.query("BEGIN");await client.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
  await client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
  await client.query('REVOKE EXECUTE ON FUNCTION public.st_covers(geometry,geometry) FROM PUBLIC');
  expect((await client.query("SELECT has_function_privilege($1,'public.st_covers(geometry,geometry)','EXECUTE') AS allowed",[role])).rows[0].allowed).toBe(false);
  const result=await require("../../scripts/runtime-privileges.cjs").install(client,{profile:"delivery-zones.v1",role,apply:true});
  expect(result.tables).toHaveLength(10);expect(result.sequences).toEqual([]);
  expect(result.functions).toHaveLength(13);expect(result.functions.every((f:{missing:boolean})=>!f.missing)).toBe(true);expect(result.geometryType.missing).toBe(false);
  for(const table of result.tables){expect(table.missing).toEqual([]);expect(table.excess).toEqual([]);}
  const functions=(await client.query(`SELECT p.oid::regprocedure::text AS signature,has_function_privilege($1,p.oid,'EXECUTE') AS executable FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=ANY($2::text[])`,[role,["st_covers","st_relate","st_intersection","st_geomfromgeojson","st_setsrid","st_makepoint","st_asgeojson","st_equals","st_isvalid","st_isvalidreason","st_isempty","st_area"]])).rows;
  expect(functions.length).toBeGreaterThan(12);expect(functions.every(f=>f.executable)).toBe(true);
  await client.query(`SET LOCAL ROLE "${role}"`);
  expect((await client.query('SELECT ST_Covers(ST_SetSRID(ST_MakePoint(0,0),4326),ST_SetSRID(ST_MakePoint(0,0),4326)) AS matched')).rows[0].matched).toBe(true);
  await client.query("SAVEPOINT forbidden");
  await expect(client.query('UPDATE "DeliveryZoneRevision" SET reason=reason WHERE false')).rejects.toThrow("permission denied");await client.query("ROLLBACK TO SAVEPOINT forbidden");
  await expect(client.query('DELETE FROM "DeliveryCoverageOperation" WHERE false')).rejects.toThrow("permission denied");await client.query("ROLLBACK TO SAVEPOINT forbidden");
  await expect(client.query('UPDATE "DeliveryZoneDelegationCeiling" SET enabled=enabled WHERE false')).rejects.toThrow("permission denied");await client.query("ROLLBACK TO SAVEPOINT forbidden");
 }finally{await client.query("ROLLBACK");client.release();}
});

