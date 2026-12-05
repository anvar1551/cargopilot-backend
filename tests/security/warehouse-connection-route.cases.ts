import {uploadIncidentEvidence,readIncidentEvidence} from '../../src/modules/orders-core/receiving/evidence';
import {saveHandlingAsset} from '../../src/modules/warehouse-handling/assets';
import {mutateMovement} from '../../src/modules/warehouse-handling/onward-movement';
import {mutateOpening,readOpening} from '../../src/modules/warehouse-handling/onward-opening';
import {receivedContainers,receivedContainer} from '../../src/modules/warehouse-handling/onward-read';
import handlingRoutes from '../../src/modules/warehouse-handling/routes';
import linehaulRoutes from '../../src/modules/linehaul-core/routes';
import {driverTripHistory} from '../../src/modules/linehaul-core/driver-history';
import {requireTripActor} from '../../src/modules/linehaul-core/access';
import {reviewOfferCancellation,confirmOfferCancellation} from '../../src/modules/warehouse-handling/cancellation';
import {receivingMutation,readReceiving} from "../../src/modules/orders-core/receiving/service";
import {mutateInspection,readInspection} from "../../src/modules/warehouse-handling/inspection";
import {mutateHandlingAccess} from "../../src/modules/warehouse-handling/provisioning";
import {HANDLING_PROFILES} from "../../src/modules/warehouse-handling/access";
import {handlingLoadDetail} from "../../src/modules/warehouse-handling/read";
import {mutatePackedLoad} from "../../src/modules/warehouse-handling/packing";
import {bulkPlanningGroups,createBulkSelection,bulkSelectionItems,reviseBulkSelection,draftBulkPartition} from "../../src/modules/warehouse-handling/bulk-planning";
import {mutatePreparation,readPreparation,confirmPreparation} from "../../src/modules/warehouse-handling/batch";
import {mutateTripProgress} from "../../src/modules/linehaul-core/service";
import {mutateTripCargo} from "../../src/modules/linehaul-core/custody";
import type {PrismaClient} from "@prisma/client";
import {randomUUID} from "crypto";
import {saveConnection,reviewConnection,publishConnection} from "../../src/modules/warehouse-connections/configuration";
import {previewRoute,evaluateRoute,routingEnvironment,preloadRoutingReads} from "../../src/modules/warehouse-connections/preview";
import {saveCoverageDraft} from "../../src/modules/delivery-zones/drafts";
import {reviewCoverage,publishCoverage} from "../../src/modules/delivery-zones/publication";
import {recordCreationCoverage} from "../../src/modules/delivery-zones/order-decision";
import {saveTripDraft,publishTrip,tripDetail} from "../../src/modules/linehaul-core/service";
import Fastify from "fastify";
import bcrypt from "bcryptjs";
import {loginUser} from "../../src/modules/identity-access/application/auth.service";
import {routePreviewRoutes} from "../../src/modules/warehouse-connections/routes";
import {createAbuseRateLimiter,BoundedLocalRateLimitStore} from "../../src/shared/http/abuseRateLimit";
import {writeFileSync} from "fs";
import {resolve} from "path";
type Shipment={orderId:string;ids:string[]};
type Context={newHandlingInspector:()=>Promise<any>;queryCount:()=>number;newHandlingResources:()=>Promise<{driver:any;vehicleId:string}>;db:()=>PrismaClient;staff:()=>any;planner:()=>any;driver:()=>any;vehicleId:()=>string;warehouses:string[];base:{tenantId:string;companyId:string};freshShipment:(count?:number)=>Promise<Shipment>;identity:(name:string)=>Promise<any>;supplement:(actor:any,profile:string,warehouses?:string[])=>Promise<unknown>};
/** Reuses the supported signed fixture delegation, maker/checker and acceptance
 * setup from the existing linehaul integration suite. No application auth mocks. */
export function registerConnectionRouteCases(f:Context){describe("warehouse connection route integration",()=>{
 let db:PrismaClient,staff:any,planner:any,links:any[]=[],restricted:any,shipment:Shipment,publishedTrip:string|undefined,coverageZone:any;
 const handlingScenes:Record<string,unknown>={};
 let nativeHistoryScene:any;
 let onwardMixedFactory:(()=>Promise<void>)|undefined;
 let onwardRaceFactory:(()=>Promise<{openingId:string;loadId:string;parcels:any[]}>)|undefined;
 const browserFixture=process.env.CARGOPILOT_HANDLING_BROWSER_FIXTURE==='true';
 const [wh,hub,extra1,extra2]=f.warehouses;
 const transaction=<T>(work:(tx:any)=>Promise<T>)=>db.$transaction(work,{timeout:15000,maxWait:10000});
 async function link(from:string,to:string){const input={operationId:randomUUID(),connectionId:randomUUID(),expectedVersion:0,baseRevisionId:null,action:"publish",fromWarehouseId:from,toWarehouseId:to,serviceTypes:["DOOR_TO_DOOR"],transportMode:"road",reason:"Disposable route"};await transaction(tx=>saveConnection(tx,staff,input));const review=(await transaction(tx=>reviewConnection(tx,staff,{operationId:randomUUID(),connectionId:input.connectionId,expectedVersion:1}))).result as any;const p=(await transaction(tx=>publishConnection(tx,staff,{operationId:randomUUID(),reviewId:review.id,basisHash:review.basisHash}))).result as any;return{input,revisionId:p.revisionId};}
 async function covered(count=1){const s=await f.freshShipment(count);await db.order.update({where:{id:s.orderId},data:{serviceType:"DOOR_TO_DOOR",dropoffLng:2,dropoffLat:2}});await transaction(tx=>recordCreationCoverage(tx,{normalizationVersion:3,tenantId:f.base.tenantId,companyId:f.base.companyId} as any,{id:s.orderId,dropoffLng:2,dropoffLat:2,serviceType:"DOOR_TO_DOOR"}));return s;}
 const request=(s=shipment,extra:any={})=>({orderId:s.orderId,parcelIds:s.ids,originWarehouseId:wh,simulation:false,...extra});
 async function choose(s=shipment){const r:any=await transaction(tx=>previewRoute(tx,planner,request(s)));return transaction(tx=>previewRoute(tx,planner,request(s,{selectedRevisionIds:r.alternatives[0].revisionIds}))) as Promise<any>;}
 const payload=(s:Shipment,selection:any,warehouses=[wh,hub],unload=2)=>({contract:"linehaul-route-draft.v1",routeSelections:[selection],operationId:randomUUID(),expectedVersion:0,routeMode:warehouses.length===2?"direct":"multiple",warehouseIds:warehouses,driverMembershipId:f.driver().companyMembershipId,vehicleId:f.vehicleId(),plannedDepartureAt:new Date(Date.now()+3600000).toISOString(),departureTimezone:"Asia/Tashkent",entries:s.ids.map(parcelId=>({orderId:s.orderId,parcelId,loadSequence:1,unloadSequence:unload}))});
 async function ensureHandling(profile:string,recipient=staff){
  if(await db.$queryRaw<any[]>`SELECT id FROM "HandlingAccessGrant" WHERE "membershipId"=${recipient.companyMembershipId}::uuid AND profile=${profile} AND "revokedAt" IS NULL`.then(r=>r.length))return;
  const ownerActors:any[]=[];
  for(const delegationRole of ['maker','checker']){
   const ceiling=(await db.$queryRaw<any[]>`SELECT * FROM "LinehaulDelegationCeiling" WHERE "tenantId"=${f.base.tenantId}::uuid AND "companyId"=${f.base.companyId}::uuid AND "delegationRole"=${delegationRole} AND enabled ORDER BY revision DESC LIMIT 1`)[0];
   const member=await db.companyMembership.findUniqueOrThrow({where:{id:ceiling.membershipId}});
   const actor={...member,id:member.userId,companyMembershipId:member.id,membershipId:member.id};ownerActors.push(actor);
   if(!(await db.$queryRaw<any[]>`SELECT id FROM "HandlingDelegationCeiling" WHERE "membershipId"=${member.id}::uuid AND enabled`).length)await db.$executeRaw`INSERT INTO "HandlingDelegationCeiling"(id,"tenantId","companyId","membershipId",revision,profiles,"warehouseIds","permitFingerprint","acceptedAt","baseAuthorizationVersion",enabled,"delegationRole",intent,"operatorId","keyFingerprint") VALUES(${randomUUID()}::uuid,${f.base.tenantId}::uuid,${f.base.companyId}::uuid,${member.id}::uuid,1,${Object.keys(HANDLING_PROFILES)}::text[],${f.warehouses}::uuid[],${'a'.repeat(64)},clock_timestamp(),${member.authorizationVersion},true,${delegationRole},'{}','disposable-handling-fixture',${'a'.repeat(64)})`;
  }
  const base=await db.companyMembership.findUniqueOrThrow({where:{id:recipient.companyMembershipId}}),proposal={operationId:randomUUID(),action:'propose',targetMembershipId:recipient.companyMembershipId,proposalId:null,approvalId:null,profile,warehouseIds:[...f.warehouses].sort(),expectedVersion:base.authorizationVersion,reason:'Disposable exact container handling scenario'};
  await mutateHandlingAccess(db,ownerActors[0],proposal);const approval={...proposal,operationId:randomUUID(),action:'approve',proposalId:proposal.operationId};await mutateHandlingAccess(db,ownerActors[1],approval);await mutateHandlingAccess(db,recipient,{...proposal,operationId:randomUUID(),action:'accept',proposalId:proposal.operationId,approvalId:approval.operationId});
  expect((await db.companyMembership.findUniqueOrThrow({where:{id:recipient.companyMembershipId}})).authorizationVersion).toBe(base.authorizationVersion);
 }
 beforeAll(async()=>{
  db=f.db();staff=f.staff();planner=f.planner();
  // The earlier legacy negative test deliberately revokes its driver grant.
  // Restore eligibility only for this separate disposable scenario through the
  // supported Maker/Checker/personal-acceptance contract, never direct grant SQL.
  const driver=f.driver();
  if(!await db.linehaulAccessGrant.findFirst({where:{membershipId:driver.companyMembershipId,revokedAt:null}}))await f.supplement(driver,'linehaul-driver.v1');
  const roleId=(await db.membershipRole.findFirstOrThrow({where:{membershipId:staff.companyMembershipId}})).roleId;
  const permissions=await db.permission.findMany({where:{key:{in:["warehouseConnection.read","warehouseConnection.edit","warehouseConnection.publish","deliveryZone.read","deliveryZone.edit","deliveryZone.publish"]}},select:{id:true}});await db.rolePermission.createMany({data:permissions.map(p=>({roleId,permissionId:p.id})),skipDuplicates:true});
  const z=coverageZone={operationId:randomUUID(),zoneId:randomUUID(),expectedVersion:0,baseRevisionId:null,action:"publish",name:"Synthetic final coverage",warehouseId:extra2,serviceTypes:["DOOR_TO_DOOR"],boundary:{type:"Polygon",coordinates:[[[0,0],[4,0],[4,4],[0,4],[0,0]]]},reason:"Disposable coverage"};await transaction(tx=>saveCoverageDraft(tx,staff,z));const r=(await transaction(tx=>reviewCoverage(tx,staff,{operationId:randomUUID(),zoneId:z.zoneId,expectedVersion:1}))).result as any;await transaction(tx=>publishCoverage(tx,staff,{operationId:randomUUID(),reviewId:r.id,basisHash:r.basisHash}));
  links=[await link(wh,hub),await link(hub,extra2)];shipment=await covered(2);restricted=await f.identity("Scoped preview planner");await f.supplement(restricted,"linehaul-planner.v1",[wh,extra2]);
 },60000);
 (process.env.CARGOPILOT_HANDLING_GROUP_FIXTURE==='true'?it:it.skip)("cross-page subgroup totals retain exact basis, exclusions and eleven groups",async()=>{
  // Eleven distinct next-unload groups, with two final destinations beneath the hub.
  const destinations=[extra1,...f.warehouses.slice(4,13)];
  async function destination(warehouseId:string,i:number){
   const x=10+i*6,z={operationId:randomUUID(),zoneId:randomUUID(),expectedVersion:0,baseRevisionId:null,action:'publish',name:'Paged synthetic destination '+i,warehouseId,serviceTypes:['DOOR_TO_DOOR'],boundary:{type:'Polygon',coordinates:[[[x,0],[x+2,0],[x+2,2],[x,2],[x,0]]]},reason:'Disposable cross-page coverage'};
   await transaction(t=>saveCoverageDraft(t,staff,z));const r:any=(await transaction(t=>reviewCoverage(t,staff,{operationId:randomUUID(),zoneId:z.zoneId,expectedVersion:1}))).result;await transaction(t=>publishCoverage(t,staff,{operationId:randomUUID(),reviewId:r.id,basisHash:r.basisHash}));
   const cargo=await f.freshShipment(2);await db.order.update({where:{id:cargo.orderId},data:{serviceType:'DOOR_TO_DOOR',dropoffLng:x+1,dropoffLat:1}});await transaction(t=>recordCreationCoverage(t,{normalizationVersion:3,tenantId:f.base.tenantId,companyId:f.base.companyId}as any,{id:cargo.orderId,dropoffLng:x+1,dropoffLat:1,serviceType:'DOOR_TO_DOOR'}));return cargo;
  }
  for(const [i,w]of destinations.entries()){await link(wh,w);await destination(w,i);}
  const secondary=f.warehouses[13];await link(hub,secondary);await destination(secondary,10);
  const filters={originWarehouseId:wh,serviceType:'DOOR_TO_DOOR',transportMode:'road',search:'',choices:[]};
  const first=await transaction(t=>bulkPlanningGroups(t,planner,{filters,limit:10}));expect(first.groups).toHaveLength(10);expect(first.nextCursor).toBeTruthy();
  const second=await transaction(t=>bulkPlanningGroups(t,planner,{filters,limit:10,after:first.nextCursor}));expect(second.groups).toHaveLength(1);expect(second.basisHash).toBe(first.basisHash);
  const ids=[...first.groups,...second.groups].map(g=>g.id),summary=await transaction(t=>bulkPlanningGroups(t,planner,{filters,limit:10,selectedGroupIds:ids,selectionBasis:first.basisHash}));expect(summary.selectedSummary.parcels).toBe(24);expect(summary.selectedSummary.orders).toBe(12);expect(summary.selectedSummary.groups).toHaveLength(11);
  const subgroups=[{groupId:hub,finalWarehouseIds:[secondary]}],part=await transaction(t=>bulkPlanningGroups(t,planner,{filters,limit:10,selectedGroupIds:[hub],subgroups,selectionBasis:first.basisHash}));expect(part.selectedSummary.parcels).toBe(2);expect(part.selectedSummary.orders).toBe(1);
  const selectionId=randomUUID();await transaction(t=>createBulkSelection(t,planner,{operationId:randomUUID(),selectionId,filters,basisHash:first.basisHash,groupIds:ids,subgroups}));let snap=await transaction(t=>bulkSelectionItems(t,planner,{selectionId}));expect(snap.totals).toMatchObject({parcels:22,orders:11});
  const excluded=randomUUID();await transaction(t=>reviseBulkSelection(t,planner,{operationId:randomUUID(),selectionId:excluded,previousId:selectionId,basisHash:snap.basisHash,parcelIds:[snap.items[0].parcelId],packedRevisionIds:[],included:false}));expect((await transaction(t=>bulkSelectionItems(t,planner,{selectionId:excluded}))).totals).toMatchObject({parcels:21,excluded:1});
  await covered();await expect(transaction(t=>bulkPlanningGroups(t,planner,{filters,selectedGroupIds:ids,selectionBasis:first.basisHash}))).rejects.toMatchObject({statusCode:409});await expect(transaction(t=>createBulkSelection(t,planner,{operationId:randomUUID(),selectionId:randomUUID(),filters,basisHash:first.basisHash,groupIds:ids,subgroups}))).rejects.toMatchObject({statusCode:409});
  await expect(transaction(t=>bulkPlanningGroups(t,restricted,{filters,selectedGroupIds:ids,selectionBasis:first.basisHash}))).rejects.toMatchObject({statusCode:403});expect(await db.integrationOutbox.count()).toBe(0);
  const email=(await db.user.findUniqueOrThrow({where:{id:planner.id},select:{email:true}})).email.toLowerCase(),password=randomUUID()+'-group-browser';await db.user.update({where:{id:planner.id},data:{email,password:await bcrypt.hash(password,10)}});
  writeFileSync(resolve('node_modules/.cache/warehouse-handling/group-browser-fixture.private.json'),JSON.stringify({fixtureOnly:true,accounts:[{label:'planner',email,password,membershipId:planner.companyMembershipId}],scenes:{},warehouses:f.warehouses}));
  // Retain only disposable scene identifiers for authenticated cross-page verification.
  writeFileSync(resolve('node_modules/.cache/warehouse-handling/group-scenes.private.json'),JSON.stringify({fixtureOnly:true,origin:wh,filters,groupIds:ids,secondary,hub}));
 },120000);
 it("reads saved coverage, distinguishes next unload and causes no writes",async()=>{
  const counts=async()=>({legs:await db.orderLeg.count(),manifests:await db.$queryRaw<any[]>`SELECT count(*)::int n FROM "LinehaulManifestParcel"`,events:await db.orderCustodyAction.count(),incidents:await db.$queryRaw<any[]>`SELECT count(*)::int n FROM "WarehouseIncident"`,cash:await db.cashCollection.count(),providers:await db.integrationOutbox.count()});const before=await counts(),r:any=await transaction(tx=>previewRoute(tx,planner,request()));expect(r).toMatchObject({status:"available",advisory:true,coverage:{finalWarehouse:{id:extra2}},nextUnload:{id:hub},operational:{status:"ready"}});expect(r.selection).toBeTruthy();expect(r).not.toHaveProperty('_internal');expect(await counts()).toEqual(before);
 });
 it("missing coverage and stale basis are actionable, not silently rematched",async()=>{
  const old=await f.freshShipment();expect(await transaction(tx=>previewRoute(tx,planner,request(old)))).toMatchObject({status:"coverage_missing"});await db.order.update({where:{id:shipment.orderId},data:{dropoffLng:3}});expect(await transaction(tx=>previewRoute(tx,planner,request()))).toMatchObject({status:"coverage_stale"});await db.order.update({where:{id:shipment.orderId},data:{dropoffLng:2}});expect((await db.$queryRaw<any[]>`SELECT id FROM "OrderDeliveryCoverageDecision" WHERE "orderId"=${shipment.orderId}::uuid`)).toHaveLength(1);
 });
 it("set-based routing reads preserve exact provenance and cannot cross transaction or actor scope",async()=>{
  const s=await covered(3);
  async function parity(blocked=false){await transaction(async tx=>{const a=await requireTripActor(tx,planner,'linehaul.trip.plan'),input=request(s),ordinary:any=await evaluateRoute(tx,a,input),environment=await routingEnvironment(tx,a);await preloadRoutingReads(tx,a,environment,[s.orderId],s.ids,wh);const batched:any=await evaluateRoute(tx,a,input,environment);expect(batched).toEqual(ordinary);if(blocked)expect(batched.operational.status).toBe('blocked');const other=await requireTripActor(tx,restricted,'linehaul.trip.plan');await expect(evaluateRoute(tx,other,input,environment)).rejects.toMatchObject({statusCode:403});});}
  await parity();
  const action=await db.orderCustodyAction.findFirstOrThrow({where:{orderId:s.orderId}}),extraId=randomUUID();
  // Add an intentionally unlinked expected fixture parcel; never delete or
  // disable append-only custody history to construct an incomplete identity set.
  await db.parcel.create({data:{id:extraId,orderId:s.orderId,parcelCode:'UNLINKED-'+extraId,pieceNo:4,pieceTotal:4}});
  await parity(true);await db.orderCustodyParcel.create({data:{actionId:action.id,orderId:s.orderId,parcelId:extraId}});await parity();
  await db.order.update({where:{id:s.orderId},data:{status:'delivered'}});await parity(true);
  await db.order.update({where:{id:s.orderId},data:{status:'at_warehouse'}});
  let saved:any,a:any;await transaction(async tx=>{a=await requireTripActor(tx,planner,'linehaul.trip.plan');saved=await routingEnvironment(tx,a);await preloadRoutingReads(tx,a,saved,[s.orderId],s.ids,wh);});
  await transaction(async tx=>{await expect(evaluateRoute(tx,a,request(s),saved)).rejects.toMatchObject({statusCode:403});});
  expect(await db.integrationOutbox.count()).toBe(0);
 });
 it("later coverage publication preserves a saved destination and its route basis",async()=>{
  const before:any=await transaction(tx=>previewRoute(tx,planner,request()));
  const change=async(warehouseId:string,expectedVersion:number,baseRevisionId:string)=>{await transaction(tx=>saveCoverageDraft(tx,staff,{...coverageZone,warehouseId,operationId:randomUUID(),expectedVersion,baseRevisionId}));const review=(await transaction(tx=>reviewCoverage(tx,staff,{operationId:randomUUID(),zoneId:coverageZone.zoneId,expectedVersion:expectedVersion+1}))).result as any;return(await transaction(tx=>publishCoverage(tx,staff,{operationId:randomUUID(),reviewId:review.id,basisHash:review.basisHash}))).result as any;};
  const head=(await db.$queryRaw<any[]>`SELECT version,"baseRevisionId" FROM "DeliveryZoneDraft" WHERE "zoneId"=${coverageZone.zoneId}::uuid`)[0];
  const changed=await change(extra1,head.version,head.baseRevisionId);const after:any=await transaction(tx=>previewRoute(tx,planner,request()));expect(after.coverage).toEqual(before.coverage);expect(after.selection).toEqual(before.selection);await change(extra2,changed.version,changed.revisionId);
 });
 it("warehouse-path availability does not erase a custody blocker",async()=>{
  const s=await covered();await db.order.update({where:{id:s.orderId},data:{currentWarehouseId:hub}});const r:any=await transaction(tx=>previewRoute(tx,planner,request(s)));expect(r.status).toBe('available');expect(r.operational.status).toBe('blocked');expect(r.operational.reasons).toContain('Selected parcels are not all confirmed in warehouse custody at this origin.');await expect(saveTripDraft(planner,randomUUID(),payload(s,r.selection),true)).rejects.toMatchObject({statusCode:409});expect(await db.integrationOutbox.count()).toBe(0);
 });
 it("hidden topology cannot alter restricted results or expose names",async()=>{
  const before=await transaction(tx=>previewRoute(tx,restricted,request()));expect(before).toMatchObject({status:"no_path"});links.push(await link(wh,extra1),await link(extra1,extra2));const after=await transaction(tx=>previewRoute(tx,restricted,request()));expect(after).toEqual(before);expect(JSON.stringify(after)).not.toContain('Disposable Hub C');expect(JSON.stringify(after)).not.toContain(hub);expect(JSON.stringify(after)).not.toContain(extra1);await expect(transaction(tx=>previewRoute(tx,restricted,request(shipment,{originWarehouseId:hub})))).rejects.toMatchObject({statusCode:403});
 });
 it("equal alternatives require a choice; simulation cannot authorize planning",async()=>{
  const r:any=await transaction(tx=>previewRoute(tx,planner,request()));expect(r.alternatives).toHaveLength(2);expect(r.selection).toBeNull();const simulation:any=await transaction(tx=>previewRoute(tx,planner,request(shipment,{simulation:true,selectedRevisionIds:r.alternatives[0].revisionIds})));expect(simulation.operational.status).toBe('simulation');const noLinehaul=await transaction(tx=>previewRoute(tx,planner,request(shipment,{simulation:true,originWarehouseId:extra2})));expect(noLinehaul.status).toBe('no_linehaul_required');expect((await transaction(tx=>previewRoute(tx,planner,request(shipment,{transportMode:'air'})))).status).toBe('unsupported_transport');
 });
 it("authenticated HTTP preview enforces sessions, authority, exact parcels and unavailable errors",async()=>{
  process.env.JWT_SECRET??=randomUUID()+randomUUID();process.env.REFRESH_TOKEN_SECRET??=randomUUID()+randomUUID();
  const password=randomUUID()+'-synthetic',original=await db.user.findUniqueOrThrow({where:{id:planner.id},select:{email:true}}),user=await db.user.update({where:{id:planner.id},data:{email:original.email.toLowerCase(),password:await bcrypt.hash(password,10)},select:{email:true}}),login=await loginUser({email:user.email,password,companyMembershipId:planner.companyMembershipId});
  const app=Fastify({logger:false});await app.register(routePreviewRoutes,{prefix:'/api/linehaul',rateLimiter:createAbuseRateLimiter({environment:'test',sharedStore:new BoundedLocalRateLimitStore(1000),localFallbackEnabled:false})});
  try{const anonymous=await app.inject({method:'POST',url:'/api/linehaul/route-preview',payload:request()});expect(anonymous.statusCode).toBe(401);
   const headers={authorization:'Bearer '+login.token};const first=await app.inject({method:'POST',url:'/api/linehaul/route-preview',headers,payload:request()});expect(first.statusCode).toBe(200);expect(first.json()).toMatchObject({status:'available',selection:null,advisory:true});expect(first.headers['cache-control']).toBe('no-store');expect(first.json()).not.toHaveProperty('_internal');
   const altered=await app.inject({method:'POST',url:'/api/linehaul/route-preview',headers,payload:request(shipment,{parcelIds:[randomUUID()]})});expect(altered.statusCode).toBe(404);expect(JSON.stringify(altered.json())).not.toContain('SELECT');
   await db.$executeRawUnsafe('ALTER TABLE "WarehouseConnection" RENAME TO "_UnavailableConnectionFixture"');
   try{const failed=await app.inject({method:'POST',url:'/api/linehaul/route-preview',headers,payload:request()});expect(failed.statusCode).toBe(503);expect(failed.json().code).toBe('CONNECTION_UNAVAILABLE');expect(failed.json().status).not.toBe('no_path');}finally{await db.$executeRawUnsafe('ALTER TABLE "_UnavailableConnectionFixture" RENAME TO "WarehouseConnection"');}
  }finally{await app.close();}
 });
 it("route-assisted drafts preserve exact retries and reject legacy provenance loss",async()=>{
  const r=await choose(),id=randomUUID(),v=payload(shipment,r.selection,[wh,r.nextUnload.id]);const saved=await saveTripDraft(planner,id,v,true);expect(await saveTripDraft(planner,id,v,true)).toEqual(saved);expect((await tripDetail(planner,id)).routeSelections[0]).toMatchObject({finalWarehouse:'Disposable Final D',nextUnloadWarehouse:r.nextUnload.name,needsReview:false});const {contract,routeSelections,...legacy}=v;await expect(saveTripDraft(planner,id,{...legacy,operationId:randomUUID()},false)).rejects.toMatchObject({statusCode:409});
  await expect(saveTripDraft(planner,id,{...v,operationId:randomUUID(),entries:v.entries.slice(0,1)},false)).rejects.toMatchObject({statusCode:409});
 });
 it("explicit through planning retains intermediate stops without forcing unloading",async()=>{
  const s=await covered(),r=await choose(s),path=r.alternatives.find((p:any)=>JSON.stringify(p.revisionIds)===JSON.stringify(r.selection.selectedRevisionIds)),id=randomUUID(),stops=path.warehouses.map((w:any)=>w.id),v=payload(s,r.selection,stops,stops.length);await saveTripDraft(planner,id,v,true);await publishTrip(planner,id,{operationId:randomUUID(),expectedVersion:0});publishedTrip=id;const detail=await tripDetail(planner,id);expect(detail.entries[0].unloadSequence).toBe(3);expect(detail.stops).toHaveLength(3);expect(detail.routeSelections[0]).toMatchObject({frozen:true,nextUnloadWarehouse:'Disposable Final D',finalWarehouse:'Disposable Final D'});expect(await db.integrationOutbox.count()).toBe(0);
 });
 it("bulk snapshots and sealed container batches preserve exact parcel-level custody through real canonical handovers",async()=>{
  await ensureHandling('handling-packer.v1');
  const shipment=await covered(20),route=await choose(shipment),loadId=randomUUID(),next=route.coverage.finalWarehouse.id,stops=route.alternatives.find((p:any)=>JSON.stringify(p.revisionIds)===JSON.stringify(route.selection.selectedRevisionIds)).warehouses.map((w:any)=>w.id);
  await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:wh,nextUnloadWarehouseId:next}));
  const parcels=await db.parcel.findMany({where:{orderId:shipment.orderId},orderBy:{id:'asc'},select:{id:true,parcelCode:true}});let version=0;
  const sealedParcels=parcels.slice(0,18),looseParcels=parcels.slice(18);
  const verifyFeed=process.env.CP_FRESHNESS_HANDLED==='1';
  const extra=verifyFeed?await covered(1):undefined;
  const extraRoute=extra?await choose(extra):undefined;
  if(extra)looseParcels.push(...await db.parcel.findMany({where:{orderId:extra.orderId},select:{id:true,parcelCode:true}}));
  const total=sealedParcels.length+looseParcels.length;
  for(const parcel of sealedParcels)await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:version++,barcode:parcel.parcelCode,selectedRevisionIds:route.selection.selectedRevisionIds}));
  await db.parcel.update({where:{id:sealedParcels[0].id},data:{weightKg:0}});await db.parcel.update({where:{id:sealedParcels[1].id},data:{weightKg:2.5}});
  const projection=await transaction(t=>handlingLoadDetail(t,staff,{loadId}));expect(projection.totals).toMatchObject({knownWeightKg:2.5,missingWeights:16});expect(projection.items.find(p=>p.parcelId===sealedParcels[0].id)?.weightKg).toBe(0);expect(projection.finalDestinations.map(w=>w.id)).toEqual([next]);await expect(transaction(t=>handlingLoadDetail(t,restricted,{loadId}))).rejects.toMatchObject({statusCode:403});
  const closure:any=await transaction(t=>mutatePackedLoad(t,staff,'close',{operationId:randomUUID(),loadId,expectedVersion:version,physicallyVerified:true,declaration:'Physically verified exact disposable contents',closure:{closureMethod:'serialized-tamper-evident',sealNumber:'SYN-BATCH-SEAL-01'}}));
  const filters={originWarehouseId:wh,serviceType:'DOOR_TO_DOOR',transportMode:'road',search:'',choices:[{orderId:shipment.orderId,revisionIds:route.selection.selectedRevisionIds}]};
  const groups=await transaction(t=>bulkPlanningGroups(t,planner,{filters,limit:25})),selectionId=randomUUID();
  const allSummary=await transaction(t=>bulkPlanningGroups(t,planner,{filters,limit:25,selectedGroupIds:groups.groups.map(g=>g.id),selectionBasis:groups.basisHash}));expect(allSummary.selectedSummary.orders).toBe(groups.totals.orders);expect(allSummary.selectedSummary.groups.reduce((n,g)=>n+g.orders,0)).toBeGreaterThan(allSummary.selectedSummary.orders);
  await transaction(t=>createBulkSelection(t,planner,{operationId:randomUUID(),selectionId,filters,basisHash:groups.basisHash,groupIds:null}));
  const selected=await transaction(t=>bulkSelectionItems(t,planner,{selectionId}));expect(selected.totals.parcels).toBeGreaterThanOrEqual(20);
  await expect(transaction(t=>reviseBulkSelection(t,planner,{operationId:randomUUID(),selectionId:randomUUID(),previousId:selectionId,basisHash:selected.basisHash,parcelIds:[parcels[0].id],packedRevisionIds:[],included:false}))).rejects.toMatchObject({statusCode:409});
  if(browserFixture)handlingScenes.selectionId=selectionId;
  const count=selected.totals.parcels;await covered(1);expect((await transaction(t=>bulkSelectionItems(t,planner,{selectionId}))).totals.parcels).toBe(count);
  const resources=await f.newHandlingResources(),driver=resources.driver;
  const tripId=randomUUID(),draft=payload(shipment,route.selection,stops,stops.length);
  if(extra&&extraRoute){draft.entries.push(...payload(extra,extraRoute.selection,stops,stops.length).entries);draft.routeSelections.push(extraRoute.selection);}
  await saveTripDraft(planner,tripId,{...draft,driverMembershipId:driver.companyMembershipId,vehicleId:resources.vehicleId},true);await publishTrip(planner,tripId,{operationId:randomUUID(),expectedVersion:0});
  const progress=async(kind:'accept'|'arrive'|'depart')=>{const detail=await tripDetail(driver,tripId);await mutateTripProgress(driver,tripId,kind,{operationId:randomUUID(),expectedVersion:detail.trip.version,stopId:detail.currentStopId});};
  await progress('accept');await progress('arrive');
  const initial=await tripDetail(staff,tripId),first=initial.stops[0].id,last=initial.stops[initial.stops.length-1].id;
  await expect(mutateTripCargo(staff,tripId,first,shipment.orderId,'offer-load',{operationId:randomUUID(),expectedVersion:initial.entries.find(e=>e.orderId===shipment.orderId)!.sessionVersion,expectedTripVersion:initial.trip.version,parcelIds:shipment.ids})).rejects.toMatchObject({statusCode:409});
  const barcode='CPLOAD-'+loadId.toUpperCase();
  const batch=async(actor:any,kind:'offer-load'|'accept-load'|'offer-unload'|'receive',stopId:string,reviewOnly=false)=>{
   const preparationId=randomUUID();await transaction(t=>mutatePreparation(t,actor,'create',{operationId:randomUUID(),preparationId,expectedVersion:0,tripId,stopId,kind}));
   await transaction(t=>mutatePreparation(t,actor,'scan',{operationId:randomUUID(),preparationId,expectedVersion:0,barcode}));
   let currentVersion=1;for(const p of looseParcels)await transaction(t=>mutatePreparation(t,actor,'scan',{operationId:randomUUID(),preparationId,expectedVersion:currentVersion++,barcode:p.parcelCode}));
   const prepared=await transaction(t=>readPreparation(t,actor,{preparationId}));expect(prepared.totals.parcels).toBe(total);expect(prepared.totals.scanUnits).toBe(1+looseParcels.length);
   const duplicate:any=await transaction(t=>mutatePreparation(t,actor,'scan',{operationId:randomUUID(),preparationId,expectedVersion:currentVersion,barcode:parcels[0].parcelCode}));expect(duplicate.duplicate).toBe(true);
   await transaction(t=>mutatePreparation(t,actor,'save',{operationId:randomUUID(),preparationId,expectedVersion:currentVersion,seals:[{scanId:prepared.units.find(u=>u.loadRevisionId)!.id,observedSeal:'SYN-BATCH-SEAL-01',condition:'intact'}]}));
   const review:any=await transaction(t=>mutatePreparation(t,actor,'review',{operationId:randomUUID(),preparationId,expectedVersion:currentVersion+1}));expect(review.ready).toBe(true);
   if(browserFixture&&kind==='receive'){handlingScenes.receivingPreparationId=preparationId;return{custodyChanged:true};}
   const original={operationId:randomUUID(),reviewId:review.reviewId,basisHash:review.basisHash,confirmedPhysicalPresence:true};
   if(reviewOnly)return{original,preparationId};
   if(verifyFeed&&kind==='receive'){
    const {verifyHandledReceipt}=await import('../realtime/handled-receipt-pilot.cases');
    return await verifyHandledReceipt({db,actor,orderId:shipment.orderId,warehouseId:next,accepted:20,name:'bulk',
      secondary:extra?{orderId:extra.orderId,accepted:1}:undefined,confirm:()=>transaction(t=>confirmPreparation(t,actor,original))}) as any;
   }
   const replies=await Promise.all([transaction(t=>confirmPreparation(t,actor,original)),transaction(t=>confirmPreparation(t,actor,original))]);const result=replies[0];expect(replies[1]).toEqual(result);expect(await transaction(t=>confirmPreparation(t,actor,original))).toEqual(result);expect((await db.$queryRaw<any[]>`SELECT id FROM "HandlingExecutionUnit" WHERE "confirmationOperationId"=${original.operationId}::uuid`)).toHaveLength(1);await expect(transaction(t=>confirmPreparation(t,actor,{...original,basisHash:'0'.repeat(64)}))).rejects.toMatchObject({statusCode:409});return result as any;
  };
  const offered=await batch(staff,'offer-load',first);expect(offered.custodyChanged).toBe(false);
  if(!browserFixture){
   const cancellation:any=await transaction(t=>reviewOfferCancellation(t,staff,{operationId:randomUUID(),preparationId:offered.preparationId,expectedVersion:offered.version,reason:'Disposable explicit cancellation of outstanding exact offered remainder'}));
   const originalCancel={operationId:randomUUID(),reviewId:cancellation.reviewId,basisHash:cancellation.basisHash,confirmedCancellation:true};const cancelled:any=await transaction(t=>confirmOfferCancellation(t,staff,originalCancel));expect((await transaction(t=>readPreparation(t,staff,{preparationId:offered.preparationId}))).handover).toMatchObject({accepted:0,outstanding:0,cancelled:total});expect(cancelled).toMatchObject({parcels:total,custodyChanged:false,reservationsReleased:false});expect(await transaction(t=>confirmOfferCancellation(t,staff,originalCancel))).toEqual(cancelled);expect((await tripDetail(staff,tripId)).entries.every(e=>!e.pendingOfferId&&!e.loadedOperationId)).toBe(true);
   const again=await batch(staff,'offer-load',first),toAccept=await batch(driver,'accept-load',first,true),review:any=await transaction(t=>reviewOfferCancellation(t,staff,{operationId:randomUUID(),preparationId:again.preparationId,expectedVersion:again.version,reason:'Disposable acceptance and cancellation concurrency check'}));
   const race=await Promise.allSettled([transaction(t=>confirmPreparation(t,driver,toAccept.original)),transaction(t=>confirmOfferCancellation(t,staff,{operationId:randomUUID(),reviewId:review.reviewId,basisHash:review.basisHash,confirmedCancellation:true}))]);expect(race.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect((race.find(r=>r.status==='rejected')as PromiseRejectedResult).reason).toMatchObject({statusCode:409});
   if(race[0].status==='rejected'){await batch(staff,'offer-load',first);expect((await batch(driver,'accept-load',first)).custodyChanged).toBe(true);}else expect((await tripDetail(staff,tripId)).entries.every(e=>!!e.loadedOperationId)).toBe(true);
  }else expect((await batch(driver,'accept-load',first)).custodyChanged).toBe(true);
  for(let i=1;i<stops.length;i++){await progress('depart');await progress('arrive');if(i<stops.length-1)expect((await tripDetail(driver,tripId)).keepOnboardCount).toBe(total);}
  const unloading=await batch(driver,'offer-unload',last);expect(unloading.custodyChanged).toBe(false);expect((await transaction(t=>readPreparation(t,driver,{preparationId:unloading.preparationId}))).handover).toMatchObject({accepted:0,outstanding:total});
  const received=await batch(staff,'receive',last);expect(received.custodyChanged).toBe(true);
  if(!browserFixture)expect((await transaction(t=>readPreparation(t,staff,{preparationId:received.preparationId}))).issues.some(i=>i.message==='Opened or split container requires an exact current inspection.')).toBe(false);
  if(browserFixture)return;
  const synchronized=await transaction(t=>readPreparation(t,driver,{preparationId:unloading.preparationId}));expect(synchronized.handover).toMatchObject({accepted:total,outstanding:0,state:'accepted'});expect(synchronized.issues).toEqual([]);expect(synchronized.trip.custodyBasisHash).toBe((await tripDetail(driver,tripId)).custodyBasisHash);
  const final=await tripDetail(staff,tripId);expect(final.entries.filter(e=>e.unloadedOperationId)).toHaveLength(total);
  const evidence=await db.$queryRaw<any[]>`SELECT "parcelModes",declaration FROM "HandlingReceiptEvidence" WHERE "orderId"=${shipment.orderId}::uuid`;
  expect(evidence).toHaveLength(1);expect(evidence[0].parcelModes.filter((p:any)=>p.mode==='sealed-manifest'&&p.revisionId===closure.revisionId).length===18&&evidence[0].parcelModes.filter((p:any)=>p.mode==='individual'&&p.revisionId===null).length===2).toBe(true);expect(evidence[0].declaration).toContain('not individually inspected');
  // Damage found only after a fully accepted sealed receipt stays reportable.
  await ensureHandling('handling-inspector.v1');const prepared=await transaction(t=>readPreparation(t,staff,{preparationId:received.preparationId})),inspectionId=randomUUID();await transaction(t=>mutateInspection(t,staff,'start',{operationId:randomUUID(),inspectionId,expectedVersion:0,preparationId:received.preparationId,scanId:prepared.units.find(u=>u.loadRevisionId)!.id}));
  for(const [i,p]of sealedParcels.entries())await transaction(t=>mutateInspection(t,staff,'observe',{operationId:randomUUID(),inspectionId,expectedVersion:i,barcode:p.parcelCode,found:true,damaged:i===0,placement:'removed-at-receiving-area',notes:i===0?'Damage discovered after opening an already accepted sealed container':'No visible damage',evidenceIds:[]}));
  const owners=await db.$queryRaw<any[]>`SELECT "membershipId","delegationRole" FROM "LinehaulDelegationCeiling" WHERE "tenantId"=${f.base.tenantId}::uuid AND "companyId"=${f.base.companyId}::uuid AND enabled`;await transaction(t=>mutateInspection(t,staff,'review',{operationId:randomUUID(),inspectionId,expectedVersion:18,physicallyVerified:true,declaration:'Actual post-receipt opening inspection; no new custody acceptance.',caseSetup:{ownerMembershipId:owners.find(x=>x.delegationRole==='maker').membershipId,fallbackMembershipId:owners.find(x=>x.delegationRole==='checker').membershipId,followUpAt:new Date(Date.now()+3600000).toISOString(),reason:'Post-sealed-receipt parcel damage needs independent review'},sealEvidenceIds:[],assetPhysicallyEmpty:false}));
  if (process.env.CP_FRESHNESS_PILOT === '1') {
    expect(await db.$queryRaw`
      SELECT c.event FROM "WarehouseOperation" o JOIN freshness.capture_receipt r ON r.operation=o."operationId"
      JOIN freshness.change c USING(event)
      WHERE o."orderId"=${shipment.orderId}::uuid AND o.kind='container-inspection'
        AND c.trips @> ARRAY[${tripId}::uuid]`).toHaveLength(1);
    expect((await tripDetail(staff,tripId)).entries.find(e=>e.parcelId===parcels[0].id)?.dispatchHeld).toBe(true);
  }
  expect(await db.warehouseIncident.findFirst({where:{orderId:shipment.orderId,parcelId:parcels[0].id,kind:'damage'}})).toMatchObject({status:'open',dispatchHold:true});expect((await tripDetail(driver,tripId)).blockers).toHaveLength(0);expect((await tripDetail(staff,tripId)).entries.filter(e=>e.unloadedOperationId)).toHaveLength(total);expect((await db.$queryRaw<any[]>`SELECT "parcelModes" FROM "HandlingReceiptEvidence" WHERE "orderId"=${shipment.orderId}::uuid`)[0].parcelModes).toEqual(evidence[0].parcelModes);
  nativeHistoryScene={driver,tripId,barcode,resources,last,unloading};
  expect(await db.integrationOutbox.count()).toBe(0);
 },120000);
 it('driver history pagination and authenticated read snapshots preserve exact scope',async()=>{
  if(browserFixture)return;
  expect(nativeHistoryScene).toBeTruthy();
  const {driver,tripId,barcode,resources,last,unloading}=nativeHistoryScene;
  const active:any=await driverTripHistory(driver,{view:'active',search:(await tripDetail(driver,tripId)).trip.reference});expect(active.items.map((t:any)=>t.id)).toContain(tripId);
  const bagMatches:any=await driverTripHistory(driver,{view:'active',search:barcode.toLowerCase()});expect(bagMatches.items.map((t:any)=>t.id)).toContain(tripId);
  await expect(driverTripHistory(planner,{view:'history'})).rejects.toMatchObject({statusCode:403});
  await expect(driverTripHistory(driver,{view:'history',warehouseId:randomUUID()})).rejects.toMatchObject({statusCode:403});
  const current=await tripDetail(driver,tripId);await mutateTripProgress(driver,tripId,'complete',{operationId:randomUUID(),expectedVersion:current.trip.version,stopId:last});
  const history:any=await driverTripHistory(driver,{view:'history',search:barcode,limit:1});expect(history.items.map((t:any)=>t.id)).toContain(tripId);expect(history.items[0].terminalAt).toBeTruthy();expect((await driverTripHistory(driver,{view:'active',search:barcode}) as any).items).toHaveLength(0);
  for(let i=0;i<2;i++){const extra=await covered(1),r=await choose(extra),stopIds=r.alternatives.find((p:any)=>JSON.stringify(p.revisionIds)===JSON.stringify(r.selection.selectedRevisionIds)).warehouses.map((w:any)=>w.id),id=randomUUID();await saveTripDraft(planner,id,{...payload(extra,r.selection,stopIds,stopIds.length),driverMembershipId:driver.companyMembershipId,vehicleId:resources.vehicleId},true);await publishTrip(planner,id,{operationId:randomUUID(),expectedVersion:0});const detail=await tripDetail(driver,id);await mutateTripProgress(planner,id,'withdraw',{operationId:randomUUID(),expectedVersion:detail.trip.version,stopId:detail.currentStopId,note:'Disposable unused plan withdrawn for history pagination'});}
  const pages:any[]=[];let after:string|undefined;do{const page:any=await driverTripHistory(driver,{view:'history',limit:1,...after?{after}:{}});pages.push(...page.items);after=page.nextCursor;}while(after);expect(pages).toHaveLength(3);expect(new Set(pages.map(t=>t.id)).size).toBe(3);expect(pages.map(t=>t.sortAt.getTime())).toEqual(pages.map(t=>t.sortAt.getTime()).sort((a,b)=>b-a));
  const firstPage:any=await driverTripHistory(driver,{view:'history',limit:1});await expect(driverTripHistory(driver,{view:'history',limit:1,after:firstPage.nextCursor,search:'changed'})).rejects.toMatchObject({statusCode:409});expect((await driverTripHistory(driver,{view:'history',status:'cancelled'}) as any).items).toHaveLength(2);
  const other=await f.newHandlingResources();expect((await driverTripHistory(other.driver,{view:'history'}) as any).items).toHaveLength(0);
  await expect(driverTripHistory({...driver,tenantId:randomUUID()},{view:'history'})).rejects.toMatchObject({statusCode:403});
  const password=randomUUID()+'-fixture',user=await db.user.update({where:{id:driver.id},data:{password:await bcrypt.hash(password,10)},select:{email:true}}),login=await loginUser({email:user.email,password,companyMembershipId:driver.companyMembershipId});
  const app=Fastify({logger:false});await app.register(linehaulRoutes,{prefix:'/api/linehaul'});await app.register(handlingRoutes,{prefix:'/api/warehouse-handling',rateLimiter:createAbuseRateLimiter({environment:'test',sharedStore:new BoundedLocalRateLimitStore(1000),localFallbackEnabled:false})});
  try{expect((await app.inject({method:'GET',url:'/api/linehaul/driver-trips?view=history'})).statusCode).toBe(401);const headers={authorization:'Bearer '+login.token};const response=await app.inject({method:'GET',url:'/api/linehaul/driver-trips?view=history&limit=1',headers});expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');expect(response.json().items).toHaveLength(1);expect(response.json().nextCursor).toBeTruthy();const preparationRead=await app.inject({method:'GET',url:'/api/warehouse-handling/batch/preparation?preparationId='+unloading.preparationId,headers});expect(preparationRead.statusCode).toBe(200);const tripRead=await app.inject({method:'GET',url:'/api/linehaul/trips/'+tripId,headers});expect(tripRead.statusCode).toBe(200);expect(preparationRead.json().trip.custodyBasisHash).toBe(tripRead.json().custodyBasisHash);expect(preparationRead.json().handover).toMatchObject({accepted:20,outstanding:0});expect((await app.inject({method:'GET',url:'/api/linehaul/driver-trips?view=history&warehouseId='+randomUUID(),headers})).statusCode).toBe(403);expect((await app.inject({method:'GET',url:'/api/linehaul/driver-trips?view=history&tenantId='+randomUUID(),headers})).statusCode).toBe(400);}finally{await app.close();}
  expect(await db.integrationOutbox.count()).toBe(0);
 },120000);

 it.each(['broken','mismatched','unsealed'] as const)('broken seal inspection %s preserves missing/damage responsibility and receives only the authorized subset',async closure=>{
  await ensureHandling('handling-packer.v1');await ensureHandling('handling-inspector.v1');
  const shipment=await covered(3),route=await choose(shipment),next=route.nextUnload.id,loadId=randomUUID(),resources=await f.newHandlingResources(),driver=resources.driver;
  const parcels=await db.parcel.findMany({where:{orderId:shipment.orderId},orderBy:{id:'asc'},select:{id:true,parcelCode:true}});
  await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'pallet',assetId:null,originWarehouseId:wh,nextUnloadWarehouseId:next}));
  for(let i=0;i<parcels.length;i++)await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:i,barcode:parcels[i].parcelCode,selectedRevisionIds:route.selection.selectedRevisionIds}));
  await transaction(t=>mutatePackedLoad(t,staff,'close',{operationId:randomUUID(),loadId,expectedVersion:3,physicallyVerified:true,declaration:'Exact disposable inspection manifest verified',closure:closure==='unsealed'?{closureMethod:'unsealed',sealNumber:null}:{closureMethod:'serialized-tamper-evident',sealNumber:'SYN-INSPECT-1'}}));
  const tripId=randomUUID();await saveTripDraft(planner,tripId,{...payload(shipment,route.selection,[wh,next]),driverMembershipId:driver.companyMembershipId,vehicleId:resources.vehicleId},true);await publishTrip(planner,tripId,{operationId:randomUUID(),expectedVersion:0});
  const progress=async(kind:'accept'|'arrive'|'depart')=>{const d=await tripDetail(driver,tripId);await mutateTripProgress(driver,tripId,kind,{operationId:randomUUID(),expectedVersion:d.trip.version,stopId:d.currentStopId});};
  await progress('accept');await progress('arrive');const d=await tripDetail(staff,tripId),first=d.stops[0].id,last=d.stops[1].id,barcode='CPLOAD-'+loadId.toUpperCase();
  async function prepare(actor:any,kind:'offer-load'|'accept-load'|'offer-unload'|'receive',stopId:string,broken=false){
   const preparationId=randomUUID();await transaction(t=>mutatePreparation(t,actor,'create',{operationId:randomUUID(),preparationId,expectedVersion:0,tripId,stopId,kind}));
   await transaction(t=>mutatePreparation(t,actor,'scan',{operationId:randomUUID(),preparationId,expectedVersion:0,barcode}));let version=1;
   if(closure==='unsealed'&&kind!=='receive'){for(const p of parcels)await transaction(t=>mutatePreparation(t,actor,'scan',{operationId:randomUUID(),preparationId,expectedVersion:version++,barcode:p.parcelCode}));}
   const state=await transaction(t=>readPreparation(t,actor,{preparationId}));
   await transaction(t=>mutatePreparation(t,actor,'save',{operationId:randomUUID(),preparationId,expectedVersion:version,seals:[{scanId:state.units[0].id,observedSeal:closure==='unsealed'?null:broken&&closure==='mismatched'?'WRONG-SYN-SEAL':'SYN-INSPECT-1',condition:closure==='unsealed'?'unsealed':broken?closure==='mismatched'?'mismatched':'broken':'intact'}]}));
   if(kind==='receive')return{preparationId,version:version+1,scanId:state.units[0].id};
   const r:any=await transaction(t=>mutatePreparation(t,actor,'review',{operationId:randomUUID(),preparationId,expectedVersion:version+1}));expect(r.ready).toBe(true);await transaction(t=>confirmPreparation(t,actor,{operationId:randomUUID(),reviewId:r.reviewId,basisHash:r.basisHash,confirmedPhysicalPresence:true}));
   return{preparationId,version:version+1,scanId:state.units[0].id};
  }
  await prepare(staff,'offer-load',first);await prepare(driver,'accept-load',first);await progress('depart');await progress('arrive');await prepare(driver,'offer-unload',last);
  const incoming=await prepare(staff,'receive',last,true),inspectionId=randomUUID();
  const blocked=await transaction(t=>readPreparation(t,staff,{preparationId:incoming.preparationId}));expect(blocked.issues.length).toBeGreaterThan(0);
  await transaction(t=>mutateInspection(t,staff,'start',{operationId:randomUUID(),inspectionId,expectedVersion:0,preparationId:incoming.preparationId,scanId:incoming.scanId}));
  await transaction(t=>mutateInspection(t,staff,'observe',{operationId:randomUUID(),inspectionId,expectedVersion:0,barcode:parcels[0].parcelCode,found:true,damaged:false,placement:'removed-at-receiving-area',notes:'No visible damage',evidenceIds:[]}));
  await transaction(t=>mutateInspection(t,staff,'observe',{operationId:randomUUID(),inspectionId,expectedVersion:1,barcode:parcels[1].parcelCode,found:true,damaged:true,placement:'removed-at-receiving-area',notes:'Corner dented; parcel removed to inspection area',evidenceIds:[]}));
  await transaction(t=>mutateInspection(t,staff,'missing',{operationId:randomUUID(),inspectionId,expectedVersion:2,confirmNotFound:true,notes:'Exact remaining member not found during physical inspection'}));
  const owners=await db.$queryRaw<any[]>`SELECT "membershipId","delegationRole" FROM "LinehaulDelegationCeiling" WHERE "tenantId"=${f.base.tenantId}::uuid AND "companyId"=${f.base.companyId}::uuid AND enabled`;
  const owner=owners.find(o=>o.delegationRole==='maker').membershipId,fallback=owners.find(o=>o.delegationRole==='checker').membershipId;
  const inspected:any=await transaction(t=>mutateInspection(t,staff,'review',{operationId:randomUUID(),inspectionId,expectedVersion:3,physicallyVerified:true,declaration:'I rechecked the exact found and missing members and recorded actual placement now.',caseSetup:{ownerMembershipId:owner,fallbackMembershipId:fallback,followUpAt:new Date(Date.now()+3600000).toISOString(),reason:'Broken or unsealed load has one exact member missing'},sealEvidenceIds:[],assetPhysicallyEmpty:false}));
  expect(inspected).toMatchObject({found:2,missing:1,damaged:1,custodyChanged:false});
  const view=await transaction(t=>readInspection(t,staff,{inspectionId}));expect(view.totals).toMatchObject({found:2,missing:1,damaged:1,unchecked:0});expect(view.sealObservation?.condition).toBe(closure==='mismatched'?'mismatched':closure==='unsealed'?'unsealed':'broken');expect(view.eligibility).toMatchObject({parcels:1,reviewed:true});expect(view.responsibility).toHaveLength(2);expect(view.responsibility.every(c=>c.owner&&c.fallback&&c.followUpAt)).toBe(true);
  const observed=await transaction(t=>readPreparation(t,staff,{preparationId:incoming.preparationId}));expect(observed.totals).toMatchObject({parcels:1,missing:1,awaitingDamage:1,individuallyChecked:1,sealedManifest:0});
  expect(observed.issues).toHaveLength(0);
  const now=Date.now(),clock=jest.spyOn(Date,'now').mockReturnValue(now+300001);try{const expired=await transaction(t=>readPreparation(t,staff,{preparationId:incoming.preparationId}));expect(expired.issues.some(i=>i.message.includes('expired'))).toBe(true);expect((await transaction(t=>readInspection(t,staff,{inspectionId}))).eligibility).toMatchObject({parcels:0,reviewed:false});}finally{clock.mockRestore();}

  if(browserFixture){handlingScenes.inspectionId=inspectionId;return;}
  const before=await tripDetail(staff,tripId);expect(before.entries.every(p=>!p.unloadedOperationId)).toBe(true);
  const r:any=await transaction(t=>mutatePreparation(t,staff,'review',{operationId:randomUUID(),preparationId:incoming.preparationId,expectedVersion:incoming.version}));expect(r.ready).toBe(true);
  const receipt:any=await transaction(t=>confirmPreparation(t,staff,{operationId:randomUUID(),reviewId:r.reviewId,basisHash:r.basisHash,confirmedPhysicalPresence:true}));expect(receipt).toMatchObject({parcels:1,remainingMissing:1,damageAwaitingReview:1});
  const after=await tripDetail(staff,tripId);expect(after.entries.filter(p=>p.unloadedOperationId)).toHaveLength(1);
  expect(after.entries.filter(p=>p.holderMembershipId===driver.companyMembershipId)).toHaveLength(2);
  const cases=await db.warehouseIncident.findMany({where:{orderId:shipment.orderId,status:'open'},select:{kind:true,dispatchHold:true,ownerMembershipId:true,fallbackMembershipId:true}});expect(cases.map(c=>c.kind).sort()).toEqual(['damage','shortage']);expect(cases.every(c=>c.dispatchHold&&c.ownerMembershipId===owner&&c.fallbackMembershipId===fallback)).toBe(true);
  await expect(transaction(t=>mutateMovement(t,staff,'review',{contract:'container-onward.v1',operationId:randomUUID(),loadId,expectedVersion:4,warehouseId:next,nextUnloadWarehouseId:extra2,physicallyPresent:true,observedSeal:'SYN-INSPECT-1',condition:'intact'}))).rejects.toMatchObject({statusCode:409});
  expect((await tripDetail(driver,tripId)).blockers.length).toBeGreaterThan(0);expect(await db.integrationOutbox.count()).toBe(0);
  const priorCases=await db.warehouseIncident.findMany({where:{orderId:shipment.orderId},orderBy:{id:'asc'}}),damage=priorCases.find(c=>c.kind==='damage')!,reviewerMember=await db.companyMembership.findUniqueOrThrow({where:{id:fallback}}),reviewer={...reviewerMember,id:reviewerMember.userId,companyMembershipId:reviewerMember.id,membershipId:reviewerMember.id};
  const current=await readReceiving(reviewer,shipment.orderId,next);await receivingMutation(reviewer,shipment.orderId,'decision',{operationId:randomUUID(),expectedVersion:current.version,warehouseId:next,incidentId:damage.id,expectedRevision:damage.revision,decision:'receipt-with-reservation',note:'Disposable independent damage review permits reserved receipt only'});
  expect((await transaction(t=>readInspection(t,staff,{inspectionId}))).eligibility.parcels).toBe(1);
  // Every later acceptance needs a new inspection on its exact preparation.
  async function laterReceipt(includeMissing:boolean){
   const fresh=await prepare(staff,'receive',last,true),check=randomUUID();await transaction(t=>mutateInspection(t,staff,'start',{operationId:randomUUID(),inspectionId:check,expectedVersion:0,preparationId:fresh.preparationId,scanId:fresh.scanId}));
   for(const [i,p]of parcels.entries())await transaction(t=>mutateInspection(t,staff,'observe',{operationId:randomUUID(),inspectionId:check,expectedVersion:i,barcode:p.parcelCode,found:i<2||includeMissing,damaged:i===1,placement:i<2||includeMissing?'removed-at-receiving-area':'not-found',notes:i===1?'Corner dented; parcel removed to inspection area':i===0?'No visible damage':'Exact remaining member not found during physical inspection',evidenceIds:[]}));
   await transaction(t=>mutateInspection(t,staff,'review',{operationId:randomUUID(),inspectionId:check,expectedVersion:3,physicallyVerified:true,declaration:'Disposable fresh physical recheck of all exact members and actual placement.',caseSetup:null,sealEvidenceIds:[],assetPhysicallyEmpty:false}));
   const checked=await transaction(t=>readPreparation(t,staff,{preparationId:fresh.preparationId}));expect(checked.totals.parcels).toBe(1);
   const review:any=await transaction(t=>mutatePreparation(t,staff,'review',{operationId:randomUUID(),preparationId:fresh.preparationId,expectedVersion:fresh.version})),original={operationId:randomUUID(),reviewId:review.reviewId,basisHash:review.basisHash,confirmedPhysicalPresence:true};const received:any=await transaction(t=>confirmPreparation(t,staff,original));expect(received.parcels).toBe(1);expect(await transaction(t=>confirmPreparation(t,staff,original))).toEqual(received);
  }
  await laterReceipt(false);expect((await tripDetail(staff,tripId)).entries.filter(p=>p.unloadedOperationId)).toHaveLength(2);
  const retained=await db.warehouseIncident.findMany({where:{orderId:shipment.orderId},orderBy:{id:'asc'}});expect(retained).toHaveLength(2);for(const c of retained){const before=priorCases.find(p=>p.id===c.id)!;expect(c.followUpAt).toEqual(before.followUpAt);expect(c.ownerMembershipId).toBe(before.ownerMembershipId);expect(c.fallbackMembershipId).toBe(before.fallbackMembershipId);expect(c.dispatchHold).toBe(true);}
  await laterReceipt(true);expect((await tripDetail(staff,tripId)).entries.filter(p=>p.unloadedOperationId)).toHaveLength(3);const finalCases=await db.warehouseIncident.findMany({where:{orderId:shipment.orderId}});expect(finalCases.find(c=>c.kind==='shortage')!.status).toBe('resolved');expect(finalCases.find(c=>c.kind==='damage')).toMatchObject({status:'open',dispatchHold:true});expect((await tripDetail(driver,tripId)).blockers).toHaveLength(0);expect(await db.integrationOutbox.count()).toBe(0);
 },120000);
 it("onward sealed movement retains identity across drivers and shared opening ends membership without custody changes",async()=>{
  await ensureHandling('handling-packer.v1');await ensureHandling('handling-inspector.v1');
  // A separate service network keeps these fixtures independent of existing door-to-door tests.
  const zone={operationId:randomUUID(),zoneId:randomUUID(),expectedVersion:0,baseRevisionId:null,action:'publish',name:'Onward point-to-door final',warehouseId:extra2,serviceTypes:['POINT_TO_DOOR'],boundary:{type:'Polygon',coordinates:[[[0,0],[4,0],[4,4],[0,4],[0,0]]]},reason:'Disposable onward service coverage'};
  await transaction(t=>saveCoverageDraft(t,staff,zone));const zr:any=(await transaction(t=>reviewCoverage(t,staff,{operationId:randomUUID(),zoneId:zone.zoneId,expectedVersion:1}))).result;await transaction(t=>publishCoverage(t,staff,{operationId:randomUUID(),reviewId:zr.id,basisHash:zr.basisHash}));
  for(const [from,to]of [[wh,hub],[hub,extra1],[extra1,extra2]]){const input={operationId:randomUUID(),connectionId:randomUUID(),expectedVersion:0,baseRevisionId:null,action:'publish',fromWarehouseId:from,toWarehouseId:to,serviceTypes:['POINT_TO_DOOR'],transportMode:'road',reason:'Disposable onward service network'};await transaction(t=>saveConnection(t,staff,input));const r:any=(await transaction(t=>reviewConnection(t,staff,{operationId:randomUUID(),connectionId:input.connectionId,expectedVersion:1}))).result;await transaction(t=>publishConnection(t,staff,{operationId:randomUUID(),reviewId:r.id,basisHash:r.basisHash}));}
  async function coveredOnward(count:number){const c=await f.freshShipment(count);await db.order.update({where:{id:c.orderId},data:{serviceType:'POINT_TO_DOOR',dropoffLng:2,dropoffLat:2}});await transaction(t=>recordCreationCoverage(t,{normalizationVersion:3,tenantId:f.base.tenantId,companyId:f.base.companyId} as any,{id:c.orderId,dropoffLng:2,dropoffLat:2,serviceType:'POINT_TO_DOOR'}));return c;}
  let cargo=await coveredOnward(2),route=await choose(cargo),loadId=randomUUID(),barcode='CPLOAD-'+loadId.toUpperCase();
  let parcels=await db.parcel.findMany({where:{orderId:cargo.orderId},orderBy:{id:'asc'}});
  await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:wh,nextUnloadWarehouseId:hub}));
  for(const [i,p] of parcels.entries())await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:i,barcode:p.parcelCode,selectedRevisionIds:route.selection.selectedRevisionIds}));
  await transaction(t=>mutatePackedLoad(t,staff,'close',{operationId:randomUUID(),loadId,expectedVersion:2,physicallyVerified:true,declaration:'Disposable exact onward contents physically checked',closure:{closureMethod:'serialized-tamper-evident',sealNumber:'ONWARD-001'}}));
  const frozen=await db.$queryRaw<any[]>`SELECT to_jsonb(r) AS revision FROM "PackedLoadRevision" r WHERE "loadId"=${loadId}::uuid`;
  let packedVerified=false;
  async function executeLeg(origin:string,next:string,movement?:{id:string;routes:any[]}){
   const resource=await f.newHandlingResources(),driver=resource.driver,tripId=randomUUID();
   const routes=movement?.routes??route.selections??[route.selection];
   const predecessors=movement?await db.$queryRaw<any[]>`SELECT j."parcelId",j.id FROM "OrderLegParcel" j JOIN "OrderLeg" l ON l.id=j."legId" AND l."orderId"=j."orderId" WHERE j."parcelId"=ANY(${cargo.ids}::uuid[]) AND l."toWarehouseId"=${origin}::uuid ORDER BY j.ordinal DESC`:[];
   const intent={...payload(cargo,routes[0],[origin,next]),routeSelections:routes,entries:parcels.map(p=>({orderId:p.orderId,parcelId:p.id,loadSequence:1,unloadSequence:2})),driverMembershipId:driver.companyMembershipId,vehicleId:resource.vehicleId,...(movement?{contract:'linehaul-onward-draft.v1',routeSelections:routes,movementSelections:[{movementId:movement.id,expectedVersion:0}],entries:parcels.map(p=>({orderId:p.orderId,parcelId:p.id,loadSequence:1,unloadSequence:2,predecessorEdgeId:predecessors.find(e=>e.parcelId===p.id)?.id??null}))}:{})};
   const third=movement && process.env.CP_FRESHNESS_PILOT==='1' ? [wh,hub,extra1,extra2].find(x=>x!==origin&&x!==next) : undefined;
   let publishVersion=0;
   if(movement){
    const filters={contract:'container-onward.v1',originWarehouseId:origin,nextUnloadWarehouseId:next,serviceType:'POINT_TO_DOOR',transportMode:'road',search:'',choices:[]};const groups=await transaction(t=>bulkPlanningGroups(t,planner,{filters})),selectionId=randomUUID();
    await transaction(t=>createBulkSelection(t,planner,{operationId:randomUUID(),selectionId,filters,basisHash:groups.basisHash,groupIds:[next]}));const snapshot=await transaction(t=>bulkSelectionItems(t,planner,{selectionId}));expect(snapshot.items.every(i=>i.movementId===movement.id&&i.movementVersion===0)).toBe(true);
    const partition=snapshot.partitions[0],draft={contract:'container-onward.v1',operationId:randomUUID(),selectionId,basisHash:snapshot.basisHash,partition:partition.index,partitionHash:partition.hash,tripId,expectedVersion:0,create:true,warehouseIds:[origin,next],driverMembershipId:driver.companyMembershipId,vehicleId:resource.vehicleId,plannedDepartureAt:intent.plannedDepartureAt,departureTimezone:'Asia/Tashkent'};
    const receipt=await transaction(t=>draftBulkPartition(t,planner,draft));expect(await transaction(t=>draftBulkPartition(t,planner,draft))).toEqual(receipt);
    await expect(transaction(t=>draftBulkPartition(t,planner,{...draft,operationId:randomUUID(),tripId:randomUUID()}))).rejects.toMatchObject({statusCode:409});
    // The existing planner can edit this saved movement-aware draft without replacing its identity.
    await saveTripDraft(planner,tripId,{...intent,...(third?{routeMode:'multiple',warehouseIds:[origin,next,third]}:{}),movementSelections:[{movementId:movement.id,expectedVersion:1}]},false);publishVersion=1;
   }else await saveTripDraft(planner,tripId,intent,true);
   if(movement){const raced=await Promise.allSettled([publishTrip(planner,tripId,{operationId:randomUUID(),expectedVersion:publishVersion}),transaction(t=>mutateOpening(t,staff,'start',{contract:'container-onward.v1',operationId:randomUUID(),openingId:randomUUID(),loadId,warehouseId:origin,expectedVersion:parcels.length+1,bagPhysicallyPresent:true,reason:'Concurrent opening must not bypass a bound draft publication'}))]);expect(raced[0].status).toBe('fulfilled');expect(raced[1].status).toBe('rejected');expect((raced[1]as PromiseRejectedResult).reason).toMatchObject({statusCode:409});}else await publishTrip(planner,tripId,{operationId:randomUUID(),expectedVersion:publishVersion});
   if(movement && third){
    const hiddenViewer=await f.newHandlingInspector(), visibleViewer=await f.newHandlingInspector();
    await f.supplement(hiddenViewer,'linehaul-warehouse.v1',[third]);
    await f.supplement(visibleViewer,'linehaul-warehouse.v1',[origin]);
    const hidden=await tripDetail(hiddenViewer,tripId);
    expect(hidden.stops).toHaveLength(3);
    expect(hidden.entries).toEqual([]);
    expect(hidden.movementSelections).toEqual([]);
    for(const actor of [visibleViewer,planner,driver]){
      expect((await tripDetail(actor,tripId)).movementSelections)
        .toEqual([expect.objectContaining({movementId:movement.id,parcelIds:expect.arrayContaining(cargo.ids)})]);
    }
   }
   if(movement){const state=await tripDetail(staff,tripId);await expect(transaction(t=>mutatePreparation(t,staff,'create',{operationId:randomUUID(),preparationId:randomUUID(),expectedVersion:0,tripId,stopId:state.stops[0].id,kind:'offer-load'}))).rejects.toMatchObject({statusCode:409});}
   const progress=async(kind:any)=>{const d=await tripDetail(driver,tripId);return mutateTripProgress(driver,tripId,kind,{operationId:randomUUID(),expectedVersion:d.trip.version,stopId:d.currentStopId});};
   await progress('accept');await progress('arrive');const stops=(await tripDetail(staff,tripId)).stops;
   async function handover(actor:any,kind:any,stopId:string){const preparationId=randomUUID(),contract=movement?{contract:'container-onward.v1'}:{};
    await transaction(t=>mutatePreparation(t,actor,'create',{...contract,operationId:randomUUID(),preparationId,expectedVersion:0,tripId,stopId,kind}));
    await transaction(t=>mutatePreparation(t,actor,'scan',{...contract,operationId:randomUUID(),preparationId,expectedVersion:0,barcode}));
    const state=await transaction(t=>readPreparation(t,actor,{preparationId}));
    await transaction(t=>mutatePreparation(t,actor,'save',{...contract,operationId:randomUUID(),preparationId,expectedVersion:1,seals:[{scanId:state.units[0].id,observedSeal:'ONWARD-001',condition:'intact'}]}));
    const r:any=await transaction(t=>mutatePreparation(t,actor,'review',{...contract,operationId:randomUUID(),preparationId,expectedVersion:2}));expect(r.ready).toBe(true);
    const intent={...contract,operationId:randomUUID(),reviewId:r.reviewId,basisHash:r.basisHash,confirmedPhysicalPresence:true};
    if(kind==='receive'&&!packedVerified&&process.env.CP_FRESHNESS_HANDLED==='1'){
      const {verifyHandledReceipt}=await import('../realtime/handled-receipt-pilot.cases');
      await verifyHandledReceipt({db,actor,orderId:cargo.orderId,warehouseId:next,accepted:parcels.length,name:'packed',
        confirm:()=>transaction(t=>confirmPreparation(t,actor,intent))});
      packedVerified=true;
      return;
    }
    const receipt=await transaction(t=>confirmPreparation(t,actor,intent));expect(await transaction(t=>confirmPreparation(t,actor,intent))).toEqual(receipt);
   }
   await handover(staff,'offer-load',stops[0].id);const acceptedRace=await Promise.allSettled([handover(driver,'accept-load',stops[0].id),transaction(t=>mutateOpening(t,staff,'start',{contract:'container-onward.v1',operationId:randomUUID(),openingId:randomUUID(),loadId,warehouseId:origin,expectedVersion:parcels.length+1,bagPhysicallyPresent:true,reason:'Concurrent opening must not bypass an offered driver handover'}))]);expect(acceptedRace[0].status).toBe('fulfilled');expect(acceptedRace[1].status).toBe('rejected');expect((acceptedRace[1]as PromiseRejectedResult).reason).toMatchObject({statusCode:409});await progress('depart');await progress('arrive');await handover(driver,'offer-unload',stops[1].id);await handover(staff,'receive',stops[1].id);if(third){await progress('depart');await progress('arrive');}await progress('complete');return tripId;
  }
  const first=await executeLeg(wh,hub),history=await tripDetail(staff,first);
  expect((await transaction(t=>receivedContainers(t,staff,{warehouseId:hub,search:barcode,limit:1}))).items[0].id).toBe(loadId);
  const reviewIntent={contract:'container-onward.v1',operationId:randomUUID(),loadId,expectedVersion:3,warehouseId:hub,nextUnloadWarehouseId:extra1,physicallyPresent:true,observedSeal:'ONWARD-001',condition:'intact'};
  await expect(transaction(t=>mutateMovement(t,staff,'review',{...reviewIntent,operationId:randomUUID(),observedSeal:'ONWARD-1'}))).rejects.toMatchObject({statusCode:409});
  await expect(transaction(t=>mutateMovement(t,restricted,'review',{...reviewIntent,operationId:randomUUID()}))).rejects.toMatchObject({statusCode:403});
  const reviewed:any=await transaction(t=>mutateMovement(t,staff,'review',reviewIntent));
  const movementId=randomUUID(),prepare={contract:'container-onward.v1',operationId:randomUUID(),movementId,reviewId:reviewed.reviewId,basisHash:reviewed.basisHash};
  const preparedRace=await Promise.allSettled([transaction(t=>mutateMovement(t,staff,'prepare',prepare)),transaction(t=>mutateMovement(t,staff,'prepare',prepare))]);expect(preparedRace.filter(r=>r.status==='fulfilled')).toHaveLength(2);const winner=preparedRace.find(r=>r.status==='fulfilled') as PromiseFulfilledResult<any>;const saved=winner.value;const winning=await db.$queryRaw<any[]>`SELECT id FROM "PackedLoadMovement" WHERE "loadId"=${loadId}::uuid AND status='prepared'`;expect(winning).toHaveLength(1);if(winning[0].id!==movementId)throw Error('Competing prepared movement won; fixture must reconcile the original result before continuing');expect(await transaction(t=>mutateMovement(t,staff,'prepare',prepare))).toEqual(saved);
  await expect(transaction(t=>mutateOpening(t,staff,'start',{contract:'container-onward.v1',operationId:randomUUID(),openingId:randomUUID(),loadId,warehouseId:hub,expectedVersion:3,bagPhysicallyPresent:true,reason:'Must reject opening against prepared movement'}))).rejects.toMatchObject({statusCode:409});
  const basis=(await db.$queryRaw<any[]>`SELECT basis FROM "PackedLoadMovementReview" WHERE id=${reviewed.reviewId}::uuid`)[0].basis;
  await executeLeg(hub,extra1,{id:movementId,routes:basis.routes});
  const further:any=await transaction(t=>mutateMovement(t,staff,'review',{...reviewIntent,operationId:randomUUID(),warehouseId:extra1,nextUnloadWarehouseId:extra2})),furtherId=randomUUID();await transaction(t=>mutateMovement(t,staff,'prepare',{contract:'container-onward.v1',operationId:randomUUID(),movementId:furtherId,reviewId:further.reviewId,basisHash:further.basisHash}));
  const furtherBasis=(await db.$queryRaw<any[]>`SELECT basis FROM "PackedLoadMovementReview" WHERE id=${further.reviewId}::uuid`)[0].basis;await executeLeg(extra1,extra2,{id:furtherId,routes:furtherBasis.routes});
  const historic=await tripDetail(staff,first);expect(historic.trip).toEqual(history.trip);expect(historic.stops).toEqual(history.stops);expect(historic.entries.map(e=>({id:e.id,loaded:e.loadedOperationId,unloaded:e.unloadedOperationId,edge:e.journeyEdgeId}))).toEqual(history.entries.map(e=>({id:e.id,loaded:e.loadedOperationId,unloaded:e.unloadedOperationId,edge:e.journeyEdgeId})));expect(await db.$queryRaw<any[]>`SELECT to_jsonb(r) AS revision FROM "PackedLoadRevision" r WHERE "loadId"=${loadId}::uuid`).toEqual(frozen);
  expect((await transaction(t=>receivedContainer(t,staff,{loadId,warehouseId:extra2}))).totals.atWarehouse).toBe(2);
  const openingId=randomUUID();await transaction(t=>mutateOpening(t,staff,'start',{contract:'container-onward.v1',operationId:randomUUID(),openingId,loadId,warehouseId:extra2,expectedVersion:3,bagPhysicallyPresent:true,reason:'Open received contents for explicit loose placement'}));
  const sharedInspector=await f.newHandlingInspector();await ensureHandling('handling-inspector.v1',sharedInspector);
  const owners=await db.$queryRaw<any[]>`SELECT "membershipId","delegationRole" FROM "LinehaulDelegationCeiling" WHERE "tenantId"=${f.base.tenantId}::uuid AND "companyId"=${f.base.companyId}::uuid AND enabled`,caseSetup={ownerMembershipId:owners.find(o=>o.delegationRole==='maker').membershipId,fallbackMembershipId:owners.find(o=>o.delegationRole==='checker').membershipId,followUpAt:new Date(Date.now()+3600000).toISOString(),reason:'New exact shortage and damage found while opening accepted cargo'};
  const png=require('pngjs').PNG.sync.write({width:2,height:2,data:Buffer.alloc(16,255)}),photoId=randomUUID();await uploadIncidentEvidence(staff,cargo.orderId,parcels[1].id,photoId,png);
  await transaction(t=>mutateOpening(t,staff,'observe',{contract:'container-onward.v1',operationId:randomUUID(),openingId,expectedVersion:0,barcode:parcels[0].parcelCode,found:false,damaged:false,placement:'not-found',notes:'Exact member not found in the received bag',evidenceIds:[],caseSetup}));
  await transaction(t=>mutateOpening(t,staff,'observe',{contract:'container-onward.v1',operationId:randomUUID(),openingId,expectedVersion:1,barcode:parcels[1].parcelCode,found:true,damaged:true,placement:'removed-at-receiving-area',notes:'Visible carton damage; removed to receiving area',evidenceIds:[photoId],caseSetup}));
  const preservedCases=await db.warehouseIncident.findMany({where:{orderId:cargo.orderId},orderBy:{id:'asc'}});expect(preservedCases).toHaveLength(2);
  // A different currently authorized inspector resumes the same shared opening and existing private evidence.
  await transaction(t=>mutateOpening(t,sharedInspector,'observe',{contract:'container-onward.v1',operationId:randomUUID(),openingId,expectedVersion:2,barcode:parcels[1].parcelCode,found:true,damaged:true,placement:'removed-at-receiving-area',notes:'Visible carton damage; removed to receiving area',evidenceIds:[photoId],caseSetup:null}));
  expect(await readIncidentEvidence(sharedInspector,cargo.orderId,photoId)).toBeTruthy();
  await transaction(t=>mutateOpening(t,sharedInspector,'observe',{contract:'container-onward.v1',operationId:randomUUID(),openingId,expectedVersion:3,barcode:parcels[0].parcelCode,found:true,damaged:false,placement:'removed-at-receiving-area',notes:'Located and explicitly removed at this warehouse',evidenceIds:[],caseSetup:null}));
  expect(await db.warehouseIncident.findMany({where:{orderId:cargo.orderId},orderBy:{id:'asc'}})).toEqual(preservedCases);
  await expect(transaction(t=>mutateOpening(t,sharedInspector,'release',{contract:'container-onward.v1',operationId:randomUUID(),openingId,expectedVersion:4,assetPhysicallyEmpty:true}))).rejects.toMatchObject({statusCode:409});
  expect((await transaction(t=>readOpening(t,staff,{openingId}))).totals.remainingMembers).toBe(0);
  expect((await transaction(t=>receivedContainer(t,staff,{loadId,warehouseId:extra2}))).totals.atWarehouse).toBe(2);
  async function receivedAndOpened(count:number,assetId:string|null=null,open=true){
   cargo=await coveredOnward(count);route=await choose(cargo);loadId=randomUUID();barcode='CPLOAD-'+loadId.toUpperCase();parcels=await db.parcel.findMany({where:{orderId:cargo.orderId},orderBy:{id:'asc'}});
   await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'bag',assetId,originWarehouseId:wh,nextUnloadWarehouseId:hub}));
   for(const [i,p] of parcels.entries())await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:i,barcode:p.parcelCode,selectedRevisionIds:route.selection.selectedRevisionIds}));
   await transaction(t=>mutatePackedLoad(t,staff,'close',{operationId:randomUUID(),loadId,expectedVersion:count,physicallyVerified:true,declaration:'Exact disposable split consolidation source checked',closure:{closureMethod:'serialized-tamper-evident',sealNumber:'ONWARD-001'}}));
   await executeLeg(wh,hub);const openingId=randomUUID();if(!open)return{openingId,loadId,parcels:[...parcels]};
   await transaction(t=>mutateOpening(t,staff,'start',{contract:'container-onward.v1',operationId:randomUUID(),openingId,loadId,warehouseId:hub,expectedVersion:count+1,bagPhysicallyPresent:true,reason:'Open received source for split and consolidation test'}));
   for(const [i,p] of parcels.entries())await transaction(t=>mutateOpening(t,staff,'observe',{contract:'container-onward.v1',operationId:randomUUID(),openingId,expectedVersion:i,barcode:p.parcelCode,found:true,damaged:false,placement:'removed-at-receiving-area',notes:'Removed at the current receiving warehouse',evidenceIds:[],caseSetup:null}));
   return{openingId,loadId,parcels:[...parcels]};
  }
  await ensureHandling('handling-asset-curator.v1');const assetId=randomUUID();await transaction(t=>saveHandlingAsset(t,staff,{operationId:randomUUID(),assetId,expectedVersion:0,create:true,warehouseId:wh,kind:'bag',label:'Disposable reusable onward bag',active:true}));
  const sourceA=await receivedAndOpened(2,assetId),sourceB=await receivedAndOpened(1);
  const replacementA=randomUUID(),replacementB=randomUUID();
  const emptyAndReserve={contract:'container-onward.v1',operationId:randomUUID(),openingId:sourceA.openingId,expectedVersion:2,assetPhysicallyEmpty:true,reserveReplacement:{loadId:replacementA,nextUnloadWarehouseId:extra2}};const released=await transaction(t=>mutateOpening(t,staff,'release',emptyAndReserve));expect(await transaction(t=>mutateOpening(t,staff,'release',emptyAndReserve))).toEqual(released);expect(await db.$queryRaw<any[]>`SELECT id FROM "PackedLoad" WHERE "assetId"=${assetId}::uuid AND "assetReleasedAt" IS NULL`).toHaveLength(1);
  async function repack(id:string,items:typeof parcels){
   if(id!==replacementA)await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId:id,expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:hub,nextUnloadWarehouseId:extra2}));
   for(const [i,p]of items.entries())await transaction(async t=>{const r=await evaluateRoute(t,await requireTripActor(t,planner,'linehaul.trip.plan'),{orderId:p.orderId,parcelIds:[p.id],originWarehouseId:hub});if(!('alternatives'in r)||!r.alternatives.length)throw Error('Fixture route unavailable');await mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId:id,expectedVersion:i,barcode:p.parcelCode,selectedRevisionIds:r.alternatives[0].revisionIds});});
   await transaction(t=>mutatePackedLoad(t,staff,'close',{operationId:randomUUID(),loadId:id,expectedVersion:items.length,physicallyVerified:true,declaration:'Replacement exact contents and new seal checked',closure:{closureMethod:'serialized-tamper-evident',sealNumber:'NEW-'+id.slice(0,8)}}));
  }
  await repack(replacementA,[sourceA.parcels[0],sourceB.parcels[0]]);await repack(replacementB,[sourceA.parcels[1]]);
  const lineage=await db.$queryRaw<any[]>`SELECT "sourceOpeningId","targetLoadId","parcelId" FROM "PackedLoadParcelLineage" WHERE "targetLoadId"=ANY(${[replacementA,replacementB]}::uuid[])`;
  expect(lineage).toHaveLength(3);expect(new Set(lineage.filter(l=>l.targetLoadId===replacementA).map(l=>l.sourceOpeningId)).size).toBe(2);
  expect((await transaction(t=>readOpening(t,staff,{openingId:sourceA.openingId}))).replacements).toHaveLength(2);
  onwardMixedFactory=async()=>{
   const zone={operationId:randomUUID(),zoneId:randomUUID(),expectedVersion:0,baseRevisionId:null,action:'publish',name:'Onward mixed destination',warehouseId:extra1,serviceTypes:['POINT_TO_DOOR'],boundary:{type:'Polygon',coordinates:[[[10,10],[14,10],[14,14],[10,14],[10,10]]]},reason:'Disposable separate mixed final coverage'};await transaction(t=>saveCoverageDraft(t,staff,zone));const r:any=(await transaction(t=>reviewCoverage(t,staff,{operationId:randomUUID(),zoneId:zone.zoneId,expectedVersion:1}))).result;await transaction(t=>publishCoverage(t,staff,{operationId:randomUUID(),reviewId:r.id,basisHash:r.basisHash}));
   const a=await f.freshShipment(1);await db.order.update({where:{id:a.orderId},data:{serviceType:'POINT_TO_DOOR',dropoffLng:12,dropoffLat:12}});await transaction(t=>recordCreationCoverage(t,{normalizationVersion:3,tenantId:f.base.tenantId,companyId:f.base.companyId} as any,{id:a.orderId,dropoffLng:12,dropoffLat:12,serviceType:'POINT_TO_DOOR'}));const b=await coveredOnward(1),aRoute=await choose(a),bRoute=await choose(b);
   cargo={orderId:a.orderId,ids:[...a.ids,...b.ids]};parcels=await db.parcel.findMany({where:{orderId:{in:[a.orderId,b.orderId]}},orderBy:{id:'asc'}});route={...aRoute,selections:[aRoute.selection,bRoute.selection]};loadId=randomUUID();barcode='CPLOAD-'+loadId.toUpperCase();
   await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:wh,nextUnloadWarehouseId:hub}));for(const [i,p]of parcels.entries())await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:i,barcode:p.parcelCode,selectedRevisionIds:(p.orderId===a.orderId?aRoute:bRoute).selection.selectedRevisionIds}));await transaction(t=>mutatePackedLoad(t,staff,'close',{operationId:randomUUID(),loadId,expectedVersion:2,physicallyVerified:true,declaration:'Mixed destinations share this exact next unloading warehouse',closure:{closureMethod:'serialized-tamper-evident',sealNumber:'ONWARD-001'}}));await executeLeg(wh,hub);
   const reviewed:any=await transaction(t=>mutateMovement(t,staff,'review',{contract:'container-onward.v1',operationId:randomUUID(),loadId,expectedVersion:3,warehouseId:hub,nextUnloadWarehouseId:extra1,physicallyPresent:true,observedSeal:'ONWARD-001',condition:'intact',choices:[]})),movementId=randomUUID();await transaction(t=>mutateMovement(t,staff,'prepare',{contract:'container-onward.v1',operationId:randomUUID(),movementId,reviewId:reviewed.reviewId,basisHash:reviewed.basisHash}));const basis=(await db.$queryRaw<any[]>`SELECT basis FROM "PackedLoadMovementReview" WHERE id=${reviewed.reviewId}::uuid`)[0].basis;expect(basis.routes).toHaveLength(2);await executeLeg(hub,extra1,{id:movementId,routes:basis.routes});
   await expect(transaction(t=>mutateMovement(t,staff,'review',{contract:'container-onward.v1',operationId:randomUUID(),loadId,expectedVersion:3,warehouseId:extra1,nextUnloadWarehouseId:extra2,physicallyPresent:true,observedSeal:'ONWARD-001',condition:'intact',choices:[]}))).rejects.toMatchObject({statusCode:409});expect(await db.integrationOutbox.count()).toBe(0);
  };
  onwardRaceFactory=()=>receivedAndOpened(1,null,false);
  const sealedScene=await receivedAndOpened(1,null,false);
  await expect(transaction(t=>receivedContainers(t,{...staff,tenantId:randomUUID()},{warehouseId:hub}))).rejects.toMatchObject({statusCode:403});
  await expect(transaction(t=>receivedContainer(t,{...staff,companyId:randomUUID()},{loadId:sealedScene.loadId,warehouseId:hub}))).rejects.toMatchObject({statusCode:403});
  await expect(transaction(t=>receivedContainer(t,staff,{loadId:sealedScene.loadId,warehouseId:randomUUID()}))).rejects.toMatchObject({statusCode:403});
  const discovered=await transaction(t=>receivedContainers(t,staff,{warehouseId:hub,limit:1}));expect(discovered.items).toHaveLength(1);expect(discovered.nextCursor).toBeTruthy();const following=await transaction(t=>receivedContainers(t,staff,{warehouseId:hub,limit:1,after:discovered.nextCursor}));expect(following.items.every(i=>i.id!==discovered.items[0].id)).toBe(true);
  if(process.env.CP_FRESHNESS_PILOT!=='1'){
  const browserPassword=randomUUID()+'-onward-fixture',oldUser=await db.user.findUniqueOrThrow({where:{id:staff.id},select:{email:true}});await db.user.update({where:{id:staff.id},data:{email:oldUser.email.toLowerCase(),password:await bcrypt.hash(browserPassword,10)}});
  writeFileSync(resolve('node_modules/.cache/native-linehaul-redesign/onward-browser.private.json'),JSON.stringify({fixtureOnly:true,accounts:[{label:'warehouse',email:oldUser.email.toLowerCase(),password:browserPassword,membershipId:staff.companyMembershipId}],warehouses:f.warehouses,scenes:{sealedLoadId:sealedScene.loadId,unpackLoadId:sourceB.loadId,warehouseId:hub,openingId:sourceA.openingId,loadId:(await db.$queryRaw<any[]>`SELECT "loadId" FROM "PackedLoadOpening" WHERE id=${sourceA.openingId}::uuid`)[0].loadId}}),{mode:0o600});
  }
  expect(await db.integrationOutbox.count()).toBe(0);
 },360000);
 it("onward sealed movement opening versus preparation race preserves one coherent reservation and unchanged custody",async()=>{
  if(!onwardRaceFactory)throw Error('Run with the focused onward lifecycle fixture');const scene=await onwardRaceFactory();
  const review:any=await transaction(t=>mutateMovement(t,staff,'review',{contract:'container-onward.v1',operationId:randomUUID(),loadId:scene.loadId,expectedVersion:2,warehouseId:hub,nextUnloadWarehouseId:extra1,physicallyPresent:true,observedSeal:'ONWARD-001',condition:'intact',choices:[]}));
  const before=await db.$queryRaw<any[]>`SELECT to_jsonb(s) AS state FROM "WarehouseParcelState" s WHERE s."parcelId"=ANY(${scene.parcels.map(p=>p.id)}::uuid[]) ORDER BY s."parcelId"`,movementId=randomUUID();
  const result=await Promise.allSettled([transaction(t=>mutateMovement(t,staff,'prepare',{contract:'container-onward.v1',operationId:randomUUID(),movementId,reviewId:review.reviewId,basisHash:review.basisHash})),transaction(t=>mutateOpening(t,staff,'start',{contract:'container-onward.v1',operationId:randomUUID(),openingId:scene.openingId,loadId:scene.loadId,expectedVersion:2,warehouseId:hub,bagPhysicallyPresent:true,reason:'Race exact opening against continuation reservation'}))]);
  expect(result.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect((result.find(r=>r.status==='rejected')as PromiseRejectedResult).reason).toMatchObject({statusCode:409});
  const state=(await db.$queryRaw<any[]>`SELECT status FROM "PackedLoad" WHERE id=${scene.loadId}::uuid`)[0],live=await db.$queryRaw<any[]>`SELECT id FROM "PackedLoadMovement" WHERE "loadId"=${scene.loadId}::uuid AND status IN ('prepared','draft','published')`;
  expect(state.status==='opened').toBe(live.length===0);if(live.length)await transaction(t=>mutateMovement(t,staff,'cancel',{contract:'container-onward.v1',operationId:randomUUID(),movementId:live[0].id,expectedVersion:0,warehouseId:hub,reason:'Explicitly release the coherent unused disposable race winner'}));expect(await db.$queryRaw<any[]>`SELECT to_jsonb(s) AS state FROM "WarehouseParcelState" s WHERE s."parcelId"=ANY(${scene.parcels.map(p=>p.id)}::uuid[]) ORDER BY s."parcelId"`).toEqual(before);expect(await db.integrationOutbox.count()).toBe(0);
 },120000);
 it("onward sealed movement mixed final destinations share one compatible next unload but cannot overrun a serving destination",async()=>{if(!onwardMixedFactory)throw Error('Run the focused onward fixture first');await onwardMixedFactory();},180000);
 it("handling concurrency close/removal and supersession/publication retain one consistent exact manifest",async()=>{
  await ensureHandling('handling-packer.v1');await ensureHandling('handling-inspector.v1');
  async function pack(){const shipment=await covered(),route=await choose(shipment),loadId=randomUUID(),p=await db.parcel.findUniqueOrThrow({where:{id:shipment.ids[0]}});await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:wh,nextUnloadWarehouseId:route.nextUnload.id}));await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:0,barcode:p.parcelCode,selectedRevisionIds:route.selection.selectedRevisionIds}));return{shipment,route,loadId};}
  const a=await pack(),closed={operationId:randomUUID(),loadId:a.loadId,expectedVersion:1,physicallyVerified:true,declaration:'Disposable exact close versus removal race',closure:{closureMethod:'serialized-tamper-evident',sealNumber:'RACE-SEAL'}};
  const first=await Promise.allSettled([transaction(t=>mutatePackedLoad(t,staff,'close',closed)),transaction(t=>mutatePackedLoad(t,staff,'remove',{operationId:randomUUID(),loadId:a.loadId,expectedVersion:1,parcelId:a.shipment.ids[0],reason:'Disposable explicitly removed during closure race'}))]);expect(first.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect((first.find(r=>r.status==='rejected')as PromiseRejectedResult).reason).toMatchObject({statusCode:409});const state=(await db.$queryRaw<any[]>`SELECT status,version FROM "PackedLoad" WHERE id=${a.loadId}::uuid`)[0];expect(state.version).toBe(2);if(state.status==='open')await transaction(t=>mutatePackedLoad(t,staff,'cancel',{operationId:randomUUID(),loadId:a.loadId,expectedVersion:2,physicallyEmptied:true,reason:'Empty disposable race load physically verified'}));
  const b=await pack();await transaction(t=>mutatePackedLoad(t,staff,'close',{...closed,operationId:randomUUID(),loadId:b.loadId}));const resources=await f.newHandlingResources(),tripId=randomUUID();await saveTripDraft(planner,tripId,{...payload(b.shipment,b.route.selection,[wh,b.route.nextUnload.id]),driverMembershipId:resources.driver.companyMembershipId,vehicleId:resources.vehicleId},true);
  const second=await Promise.allSettled([publishTrip(planner,tripId,{operationId:randomUUID(),expectedVersion:0}),transaction(t=>mutatePackedLoad(t,staff,'supersede',{operationId:randomUUID(),loadId:b.loadId,expectedVersion:2,successorId:randomUUID(),physicallyUnpacked:true,reason:'Disposable explicit repacking racing publication'}))]);expect(second.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect((second.find(r=>r.status==='rejected')as PromiseRejectedResult).reason).toMatchObject({statusCode:409});const final=await tripDetail(planner,tripId);expect(final.trip.status==='published').toBe(second[0].status==='fulfilled');expect(final.entries.every(e=>!e.loadedOperationId&&!e.unloadedOperationId)).toBe(true);expect((await db.$queryRaw<any[]>`SELECT id FROM "PackedLoadRevision" WHERE "loadId"=${b.loadId}::uuid`)).toHaveLength(1);expect(await db.integrationOutbox.count()).toBe(0);
 },120000);
 it("handling concurrency inspection/receipt never reinterprets or duplicates a committed physical check",async()=>{
  await ensureHandling('handling-packer.v1');await ensureHandling('handling-inspector.v1');const shipment=await covered(),route=await choose(shipment),next=route.nextUnload.id,loadId=randomUUID(),p=await db.parcel.findUniqueOrThrow({where:{id:shipment.ids[0]}});await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:wh,nextUnloadWarehouseId:next}));await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:0,barcode:p.parcelCode,selectedRevisionIds:route.selection.selectedRevisionIds}));await transaction(t=>mutatePackedLoad(t,staff,'close',{operationId:randomUUID(),loadId,expectedVersion:1,physicallyVerified:true,declaration:'Disposable exact inspection race closure',closure:{closureMethod:'serialized-tamper-evident',sealNumber:'INSPECTION-RACE'}}));const resources=await f.newHandlingResources(),driver=resources.driver,tripId=randomUUID();await saveTripDraft(planner,tripId,{...payload(shipment,route.selection,[wh,next]),driverMembershipId:driver.companyMembershipId,vehicleId:resources.vehicleId},true);await publishTrip(planner,tripId,{operationId:randomUUID(),expectedVersion:0});const progress=async(kind:any)=>{const d=await tripDetail(driver,tripId);await mutateTripProgress(driver,tripId,kind,{operationId:randomUUID(),expectedVersion:d.trip.version,stopId:d.currentStopId});};await progress('accept');await progress('arrive');const stops=(await tripDetail(staff,tripId)).stops;
  async function prepared(actor:any,kind:any,stopId:string){const preparationId=randomUUID();await transaction(t=>mutatePreparation(t,actor,'create',{operationId:randomUUID(),preparationId,expectedVersion:0,tripId,stopId,kind}));await transaction(t=>mutatePreparation(t,actor,'scan',{operationId:randomUUID(),preparationId,expectedVersion:0,barcode:'CPLOAD-'+loadId.toUpperCase()}));const state=await transaction(t=>readPreparation(t,actor,{preparationId}));await transaction(t=>mutatePreparation(t,actor,'save',{operationId:randomUUID(),preparationId,expectedVersion:1,seals:[{scanId:state.units[0].id,observedSeal:'INSPECTION-RACE',condition:kind==='receive'?'broken':'intact'}]}));if(kind!=='receive'){const r:any=await transaction(t=>mutatePreparation(t,actor,'review',{operationId:randomUUID(),preparationId,expectedVersion:2}));await transaction(t=>confirmPreparation(t,actor,{operationId:randomUUID(),reviewId:r.reviewId,basisHash:r.basisHash,confirmedPhysicalPresence:true}));}return{preparationId,scanId:state.units[0].id};}
  await prepared(staff,'offer-load',stops[0].id);await prepared(driver,'accept-load',stops[0].id);await progress('depart');await progress('arrive');await prepared(driver,'offer-unload',stops[1].id);const incoming=await prepared(staff,'receive',stops[1].id),inspectionId=randomUUID();await transaction(t=>mutateInspection(t,staff,'start',{operationId:randomUUID(),inspectionId,expectedVersion:0,...incoming}));const observed={operationId:randomUUID(),inspectionId,expectedVersion:0,barcode:p.parcelCode,found:true,damaged:false,placement:'removed-at-receiving-area',notes:'No visible damage during exact physical check',evidenceIds:[]};await transaction(t=>mutateInspection(t,staff,'observe',observed));const inspectionReview={operationId:randomUUID(),inspectionId,expectedVersion:1,physicallyVerified:true,declaration:'Disposable explicit fresh physical presence confirmation',caseSetup:null,sealEvidenceIds:[],assetPhysicallyEmpty:false};await transaction(t=>mutateInspection(t,staff,'review',inspectionReview));const review:any=await transaction(t=>mutatePreparation(t,staff,'review',{operationId:randomUUID(),preparationId:incoming.preparationId,expectedVersion:2})),original={operationId:randomUUID(),reviewId:review.reviewId,basisHash:review.basisHash,confirmedPhysicalPresence:true};
  const race=await Promise.allSettled([transaction(t=>confirmPreparation(t,staff,original)),transaction(t=>mutateInspection(t,staff,'observe',{...observed,operationId:randomUUID(),expectedVersion:2,notes:'Later explicitly recorded physical recheck'}))]);expect(race[1].status).toBe('fulfilled');if(race[0].status==='rejected'){expect(race[0].reason).toMatchObject({statusCode:409});expect((await db.$queryRaw<any[]>`SELECT id FROM "HandlingExecutionUnit" WHERE "confirmationOperationId"=${original.operationId}::uuid`)).toHaveLength(0);await transaction(t=>mutateInspection(t,staff,'review',{...inspectionReview,operationId:randomUUID(),expectedVersion:3}));const r:any=await transaction(t=>mutatePreparation(t,staff,'review',{operationId:randomUUID(),preparationId:incoming.preparationId,expectedVersion:3}));await transaction(t=>confirmPreparation(t,staff,{operationId:randomUUID(),reviewId:r.reviewId,basisHash:r.basisHash,confirmedPhysicalPresence:true}));}else expect(await transaction(t=>confirmPreparation(t,staff,original))).toEqual(race[0].value);
  expect((await tripDetail(staff,tripId)).entries.filter(e=>e.unloadedOperationId)).toHaveLength(1);expect((await db.$queryRaw<any[]>`SELECT "parcelModes" FROM "HandlingReceiptEvidence" WHERE "orderId"=${shipment.orderId}::uuid`)).toHaveLength(1);expect(await db.integrationOutbox.count()).toBe(0);
 },120000);
 (process.env.CARGOPILOT_HANDLING_PERFORMANCE_FIXTURE==='true'?it:it.skip)("larger bounded discovery fixture retains canonical provenance",async()=>{
  for(let i=0;i<166;i++)await covered(i===165?8:6);
  const filters={originWarehouseId:wh,serviceType:'DOOR_TO_DOOR',transportMode:'road',search:'',choices:[]};
  const current=await transaction(tx=>bulkPlanningGroups(tx,planner,{filters,limit:10}));
  expect(current.totals.parcels).toBe(1000);expect(current.totals.orders).toBe(167);
  const operators=[planner];for(let i=0;i<3;i++){const actor=await f.identity('disposable-discovery-operator-'+i);await f.supplement(actor,'linehaul-planner.v1');operators.push(actor);}
  writeFileSync(resolve('node_modules/.cache/warehouse-handling/performance-operators.private.json'),JSON.stringify({fixtureOnly:true,run:process.env.CARGOPILOT_WORKER_RUN_ID,membershipIds:operators.map(a=>a.companyMembershipId)}));
  const selectionId=randomUUID();await transaction(tx=>createBulkSelection(tx,planner,{operationId:randomUUID(),selectionId,filters,basisHash:current.basisHash,groupIds:null}));
  expect((await transaction(tx=>bulkSelectionItems(tx,planner,{selectionId}))).totals.parcels).toBe(1000);
  expect(await db.integrationOutbox.count()).toBe(0);
 },240000);
 (process.env.CARGOPILOT_HANDLING_CAPACITY==='true'?it:it.skip)("measured bounded bulk capacity and concurrent discovery preserve exact selection",async()=>{
  const measured:any={fixtureOnly:true,samples:[],concurrent:[],queryCount:null,providerEffects:0};
  for(let i=0;i<38;i++)await covered(i<34?6:5);
  const filters={originWarehouseId:wh,serviceType:'DOOR_TO_DOOR',transportMode:'road',search:'',choices:[]};
  const countBefore=f.queryCount();
  let latest:any;
  for(let i=0;i<20;i++){const start=performance.now();latest=await transaction(tx=>bulkPlanningGroups(tx,planner,{filters,limit:10}));measured.samples.push(performance.now()-start);}
  expect(latest.totals.parcels).toBeGreaterThanOrEqual(224);
  for(let round=0;round<3;round++){const times=await Promise.all(Array.from({length:4},async()=>{const start=performance.now();const r=await transaction(tx=>bulkPlanningGroups(tx,planner,{filters,limit:10}));expect(r.basisHash).toBe(latest.basisHash);return performance.now()-start;}));measured.concurrent.push(...times);}
  const selectionId=randomUUID(),start=performance.now();await transaction(tx=>createBulkSelection(tx,planner,{operationId:randomUUID(),selectionId,filters,basisHash:latest.basisHash,groupIds:null}));measured.freezeMs=performance.now()-start;const selected=await transaction(tx=>bulkSelectionItems(tx,planner,{selectionId}));expect(selected.totals.parcels).toBe(latest.totals.parcels);expect(selected.partitions.every(p=>p.orders<=25&&p.parcels<=250&&p.warehouseIds!.length<=20)).toBe(true);expect(selected.partitions.length).toBeLessThanOrEqual(2);expect(selected.partitions.reduce((n,p)=>n+p.parcels,0)).toBe(selected.totals.parcels);
  const percentile=(x:number[],p:number)=>[...x].sort((a,b)=>a-b)[Math.ceil(x.length*p)-1];measured.queryCount=f.queryCount()-countBefore;measured.queryCountScope="Prisma database statements in this test client, including transaction-local authorization";measured.totalParcels=selected.totals.parcels;measured.totalOrders=selected.totals.orders;measured.partitions=selected.partitions.length;measured.payloadBytes=Buffer.byteLength(JSON.stringify(latest));measured.snapshotPageBytes=Buffer.byteLength(JSON.stringify(selected));measured.p95Ms=percentile(measured.samples,.95);measured.p99Ms=percentile(measured.samples,.99);measured.concurrentP95Ms=percentile(measured.concurrent,.95);measured.memory=process.memoryUsage();expect(await db.integrationOutbox.count()).toBe(0);writeFileSync(resolve('node_modules/.cache/warehouse-handling/capacity-result.json'),JSON.stringify(measured,null,2));
 },240000);
 it("retirement invalidates unpublished selections and preserves published provenance",async()=>{
  const original=await tripDetail(planner,publishedTrip!),s=await covered(),r=await choose(s),id=randomUUID(),v=payload(s,r.selection,[wh,r.nextUnload.id]);await saveTripDraft(planner,id,v,true);const selected=links.find(l=>l.revisionId===r.selection.selectedRevisionIds[0])!;await transaction(tx=>saveConnection(tx,staff,{...selected.input,operationId:randomUUID(),expectedVersion:2,baseRevisionId:selected.revisionId,action:'retire',reason:'Retire disposable link'}));const review=(await transaction(tx=>reviewConnection(tx,staff,{operationId:randomUUID(),connectionId:selected.input.connectionId,expectedVersion:3}))).result as any;await transaction(tx=>publishConnection(tx,staff,{operationId:randomUUID(),reviewId:review.id,basisHash:review.basisHash}));await expect(publishTrip(planner,id,{operationId:randomUUID(),expectedVersion:0})).rejects.toMatchObject({statusCode:409});expect((await tripDetail(planner,id)).routeSelections[0].needsReview).toBe(true);expect(await tripDetail(planner,publishedTrip!)).toEqual(original);expect(await db.integrationOutbox.count()).toBe(0);
 });
 it("trip publication racing retirement has one winner under the catalog lock",async()=>{
  const s=await covered(),r=await choose(s),id=randomUUID(),v=payload(s,r.selection,[wh,r.nextUnload.id]);await saveTripDraft(planner,id,v,true);const chosenLink=links.find(l=>l.revisionId===r.selection.selectedRevisionIds[0])!;await transaction(tx=>saveConnection(tx,staff,{...chosenLink.input,operationId:randomUUID(),expectedVersion:2,baseRevisionId:chosenLink.revisionId,action:'retire',reason:'Race fixture'}));const review=(await transaction(tx=>reviewConnection(tx,staff,{operationId:randomUUID(),connectionId:chosenLink.input.connectionId,expectedVersion:3}))).result as any;
  const outcomes=await Promise.allSettled([publishTrip(planner,id,{operationId:randomUUID(),expectedVersion:0}),transaction(tx=>publishConnection(tx,staff,{operationId:randomUUID(),reviewId:review.id,basisHash:review.basisHash}))]);expect(outcomes.filter(o=>o.status==='fulfilled')).toHaveLength(1);expect((outcomes.find(o=>o.status==='rejected') as PromiseRejectedResult).reason).toMatchObject({statusCode:409});expect(await db.integrationOutbox.count()).toBe(0);
 });
 afterAll(async()=>{
  if(browserFixture){
   const names=['Andijan Warehouse','Tashkent Hub','Fergana Warehouse','Bukhara Warehouse'];for(const [i,id]of f.warehouses.entries())await db.warehouse.update({where:{id},data:{name:names[i]}});
   const cargo=await covered(3),route=await choose(cargo),loadId=randomUUID();await transaction(t=>mutatePackedLoad(t,staff,'create',{operationId:randomUUID(),loadId,expectedVersion:0,kind:'bag',assetId:null,originWarehouseId:wh,nextUnloadWarehouseId:route.nextUnload.id}));
   const parcels=await db.parcel.findMany({where:{orderId:cargo.orderId},orderBy:{id:'asc'},select:{parcelCode:true}});for(const [i,p]of parcels.entries())await transaction(t=>mutatePackedLoad(t,staff,'add',{operationId:randomUUID(),loadId,expectedVersion:i,barcode:p.parcelCode,selectedRevisionIds:route.selection.selectedRevisionIds}));handlingScenes.packingLoadId=loadId;
   const accounts=[];for(const [label,who]of [['warehouse',staff],['planner',planner]]as const){const old=await db.user.findUniqueOrThrow({where:{id:who.id},select:{email:true}}),password=randomUUID()+'-browser';await db.user.update({where:{id:who.id},data:{email:old.email.toLowerCase(),password:await bcrypt.hash(password,10)}});accounts.push({label,email:old.email.toLowerCase(),password,membershipId:who.companyMembershipId});}
   writeFileSync(resolve('node_modules/.cache/warehouse-handling/browser-fixture.private.json'),JSON.stringify({accounts,scenes:handlingScenes,warehouses:f.warehouses,fixtureOnly:true}),{mode:0o600});
  }
  if(process.env.CARGOPILOT_CONNECTION_BROWSER_FIXTURE!=='true')return;
  const names=['Andijan Warehouse','Tashkent Hub','Fergana Warehouse','Bukhara Warehouse'];for(const [i,id]of f.warehouses.entries())await db.warehouse.update({where:{id},data:{name:names[i]}});
  // Prepare the three-link mockup network through the same reviewed contracts.
  for(const l of links){const d=(await db.$queryRaw<any[]>`SELECT d.*,c."activeRevisionId",r.action AS active FROM "WarehouseConnectionDraft" d JOIN "WarehouseConnection" c ON c.id=d."connectionId" LEFT JOIN "WarehouseConnectionRevision" r ON r.id=c."activeRevisionId" WHERE d."connectionId"=${l.input.connectionId}::uuid`)[0],action=l.input.fromWarehouseId===extra1?'retire':'publish';if(d.active===action)continue;await transaction(tx=>saveConnection(tx,staff,{...l.input,operationId:randomUUID(),expectedVersion:d.version,baseRevisionId:d.activeRevisionId,action,reason:'Disposable browser network'}));const review=(await transaction(tx=>reviewConnection(tx,staff,{operationId:randomUUID(),connectionId:l.input.connectionId,expectedVersion:d.version+1}))).result as any;await transaction(tx=>publishConnection(tx,staff,{operationId:randomUUID(),reviewId:review.id,basisHash:review.basisHash}));}
  const accounts=[];for(const [label,who] of [['configuration',staff],['planner',planner]] as const){const old=await db.user.findUniqueOrThrow({where:{id:who.id},select:{email:true}}),password=randomUUID()+'-browser';await db.user.update({where:{id:who.id},data:{email:old.email.toLowerCase(),password:await bcrypt.hash(password,10)}});accounts.push({label,email:old.email.toLowerCase(),password,membershipId:who.companyMembershipId});}
  writeFileSync(resolve('node_modules/.cache/warehouse-connections/browser-fixture.private.json'),JSON.stringify({accounts,shipment,warehouses:f.warehouses,links:links.map(l=>({connectionId:l.input.connectionId,from:l.input.fromWarehouseId,to:l.input.toWarehouseId})),fixtureOnly:true}),{mode:0o600});
 });
});}
