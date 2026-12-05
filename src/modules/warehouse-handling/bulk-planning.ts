import {discoveryPhase} from './discovery-measurement';
import {Prisma} from "@prisma/client";
import {z} from "zod";
import {uuid,canonicalHash} from "../orders-core/receiving/policy";
import {orderError,type OrderActor} from "../orders-core/shared";
import {requireTripActor,tripWarehouseScope,type TripActor} from "../linehaul-core/access";
import {configuredTripLimits} from "../linehaul-core/policy";
import {saveTripDraftInTransaction} from "../linehaul-core/service";
import {evaluateRoute,routingEnvironment,preloadRoutingReads,routeParcelBasis,routeSelectionSchema,validateRouteSelection,type RouteSelectionInput} from "../warehouse-connections/preview";
import {lockConnectionCatalog} from "../warehouse-connections/configuration";
import {handlingOriginal,handlingReceipt,type HandlingTx} from "./operations";
import {HANDLING_LIMITS,proposePartitions,proposedStopOrder} from "./policy";
import {onwardInstalled,requireOnward,ONWARD_CONTRACT} from './onward-context';
const filters=z.object({contract:z.literal(ONWARD_CONTRACT).optional(),originWarehouseId:uuid,serviceType:z.enum(['DOOR_TO_DOOR','POINT_TO_DOOR','all']),transportMode:z.literal('road'),nextUnloadWarehouseId:uuid.optional(),search:z.string().trim().max(100).default('')}).strict();
const choice=z.object({orderId:uuid,revisionIds:z.array(uuid).min(1).max(19)}).strict();
const discovery=filters.extend({choices:z.array(choice).max(1000).refine(v=>new Set(v.map(c=>c.orderId)).size===v.length,'One explicit path choice per order').default([])}).strict();
type Ready={pathWarehouseIds:string[];orderId:string;parcelId:string;parcelCode:string;orderNumber:string;nextUnloadWarehouseId:string;finalWarehouseId:string;selection:RouteSelectionInput;packedRevisionId:string|null;movementId?:string|null;movementVersion?:number|null};
function selectionHash(items:{parcelId:string;orderId:string;packedRevisionId:string|null;included?:boolean;routeBasis?:unknown;selection?:unknown;nextUnloadWarehouseId?:string;finalWarehouseId?:string;pathWarehouseIds?:string[];movementId?:string|null;movementVersion?:number|null}[]){
 const routes=new Map<string,string>();for(const p of items)if(!routes.has(p.orderId))routes.set(p.orderId,canonicalHash({basis:p.routeBasis??p.selection,pathWarehouseIds:p.pathWarehouseIds}));
 return canonicalHash(items.map(p=>({parcelId:p.parcelId,orderId:p.orderId,packedRevisionId:p.packedRevisionId,included:p.included??true,nextUnloadWarehouseId:p.nextUnloadWarehouseId,finalWarehouseId:p.finalWarehouseId,routeHash:routes.get(p.orderId),...(p.movementId?{movementId:p.movementId,movementVersion:p.movementVersion}:{})})).sort((a,b)=>a.parcelId.localeCompare(b.parcelId)));
}
type Attention={parcelId:string;orderId:string;orderNumber:string;category:string;message:string;alternatives?:unknown};
async function candidates(tx:HandlingTx,a:TripActor,f:z.infer<typeof filters>){
 return tx.$queryRaw<{parcelId:string;parcelCode:string;orderId:string;orderNumber:string;orderStatus:string}[]>`SELECT p.id AS "parcelId",p."parcelCode",o.id AS "orderId",o."orderNumber",o.status::text AS "orderStatus" FROM "Order" o JOIN "Parcel" p ON p."orderId"=o.id LEFT JOIN LATERAL(SELECT id FROM "WarehouseReceiptSession" s WHERE s."orderId"=o.id AND s."tenantId"=o."tenantId" AND s."companyId"=o."ownerOrgId" ORDER BY s."createdAt" DESC,s.id DESC LIMIT 1)s ON true LEFT JOIN "WarehouseParcelState" ps ON ps."sessionId"=s.id AND ps."parcelId"=p.id WHERE o."tenantId"=${a.tenantId}::uuid AND o."ownerOrgId"=${a.companyId}::uuid AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=${a.companyId}::uuid) AND (${f.serviceType}='all' OR o."serviceType"::text=${f.serviceType}) AND CASE WHEN ps."parcelId" IS NOT NULL THEN ps."warehouseId" WHEN o.status='at_warehouse' THEN o."currentWarehouseId" END=${f.originWarehouseId}::uuid ORDER BY o.id,p.id LIMIT 10001`;
}
/** Bounded complete result before pagination; never infers availability from expected inbound work. */
async function evaluateCandidates(tx:HandlingTx,a:TripActor,raw:unknown){
 const f=discovery.parse(raw);if(f.contract)await requireOnward(tx);tripWarehouseScope(a,[f.originWarehouseId,...(f.nextUnloadWarehouseId?[f.nextUnloadWarehouseId]:[])]);const environment=await discoveryPhase('network',()=>routingEnvironment(tx,a));
 const rows=await discoveryPhase('candidates',()=>candidates(tx,a,f));
 if(rows.length>HANDLING_LIMITS.selectionParcels||new Set(rows.map(r=>r.orderId)).size>1000)throw orderError("Selection search exceeds the initial supported 10,000-parcel / 1,000-order bound; narrow the filters. No truncated result is selectable.",400);
 const byOrder=new Map<string,typeof rows>();for(const p of rows){const group=byOrder.get(p.orderId)??[];group.push(p);byOrder.set(p.orderId,group);}
 const bases=await discoveryPhase('routing-reads',()=>preloadRoutingReads(tx,a,environment,[...byOrder.keys()],rows.map(p=>p.parcelId),f.originWarehouseId));
 const packedRows=await discoveryPhase('packed-membership',()=>tx.$queryRaw<{parcelId:string;revisionId:string|null;status:string;nextUnloadWarehouseId:string}[]>`SELECT m."parcelId",l."revisionId",l.status,l."nextUnloadWarehouseId" FROM "PackedLoadMember" m JOIN "PackedLoad" l ON l.id=m."loadId" AND l."tenantId"=m."tenantId" AND l."companyId"=m."companyId" WHERE m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m."parcelId"=ANY(${rows.map(p=>p.parcelId)}::uuid[]) AND m."removedAt" IS NULL`),packed=new Map(packedRows.map(p=>[p.parcelId,p]));
 const movementSchema=await onwardInstalled(tx);
 const movements=movementSchema?await tx.$queryRaw<{parcelId:string;id:string;version:number;nextUnloadWarehouseId:string;originWarehouseId:string;status:string}[]>`SELECT p."parcelId",v.id,v.version,v."nextUnloadWarehouseId",v."originWarehouseId",v.status FROM "PackedLoadMovement" v JOIN "PackedLoadRevisionParcel" p ON p."revisionId"=v."revisionId" AND p."tenantId"=v."tenantId" AND p."companyId"=v."companyId" WHERE v."tenantId"=${a.tenantId}::uuid AND v."companyId"=${a.companyId}::uuid AND v.status IN ('prepared','draft','published') AND p."parcelId"=ANY(${rows.map(p=>p.parcelId)}::uuid[])`:[];
 const ready:Ready[]=[],attention:Attention[]=[];
 for(const [orderId,group]of byOrder){
  const basis=bases.get(orderId)??[];
  const available=group.filter(p=>{const b=basis.find(b=>b.id===p.parcelId);const category=['delivered','cancelled','returned'].includes(p.orderStatus)?'terminal_order_requires_review':b?.dispatchHeld?'on_hold':b?.reserved?'allocated':b?.pendingOfferId?'handover_pending':!b||b.holderMembershipId||b.warehouseId!==f.originWarehouseId?'custody_unavailable':null;if(category){attention.push({parcelId:p.parcelId,orderId,orderNumber:p.orderNumber,category,message:category.replace(/_/g,' ')});return false;}return true;});
  if(!available.length)continue;
  const selected=f.choices.find(c=>c.orderId===orderId);
  const r=await discoveryPhase('route-evaluation',()=>evaluateRoute(tx,a,{orderId,parcelIds:available.map(p=>p.parcelId),originWarehouseId:f.originWarehouseId,...(selected?{selectedRevisionIds:selected.revisionIds}:{})},environment));
  if(r.status!=='available'||!('selection' in r)||!r.selection||r.operational.status!=='ready'){
   const category=r.status==='available'?'alternatives':r.status;
   for(const p of available)attention.push({parcelId:p.parcelId,orderId,orderNumber:p.orderNumber,category,message:r.message,...(r.status==='available'&&'alternatives' in r?{alternatives:r.alternatives}:{})});continue;
  }
  const chosen=r.alternatives.find(path=>JSON.stringify(path.revisionIds)===JSON.stringify(r.selection!.selectedRevisionIds))!;
  for(const p of available){const load=packed.get(p.parcelId),movement=movements.find(m=>m.parcelId===p.parcelId),nextUnloadWarehouseId=movement?.nextUnloadWarehouseId??load?.nextUnloadWarehouseId??r.nextUnload!.id;
   if(movement&&(!f.contract||movement.status!=='prepared'||movement.originWarehouseId!==f.originWarehouseId)){attention.push({parcelId:p.parcelId,orderId,orderNumber:p.orderNumber,category:'container_not_ready',message:!f.contract?'This bag requires movement-aware planning. Use a compatible planner.':'This movement already has a saved draft/allocation; resume its original trip.'});continue;}
   if(load&&(load.status!=='closed'||!chosen.warehouses.slice(1).some(w=>w.id===nextUnloadWarehouseId))){attention.push({parcelId:p.parcelId,orderId,orderNumber:p.orderNumber,category:'container_not_ready',message:'Finish packing or explicitly review the frozen container path; no unloading stop was substituted.'});continue;}
   if(f.nextUnloadWarehouseId&&nextUnloadWarehouseId!==f.nextUnloadWarehouseId)continue;
   ready.push({...p,nextUnloadWarehouseId,finalWarehouseId:r.coverage.finalWarehouse.id,pathWarehouseIds:chosen.warehouses.map(w=>w.id),selection:r.selection,packedRevisionId:load?.revisionId??null,...(movement?{movementId:movement.id,movementVersion:movement.version}:{})});}

 }
 // Closed loads cannot be selected partially through filters/order boundaries.
 const revisionIds=[...new Set(ready.flatMap(r=>r.packedRevisionId?[r.packedRevisionId]:[]))];
 const members=revisionIds.length?await discoveryPhase('frozen-membership',()=>tx.$queryRaw<{revisionId:string;parcelId:string}[]>`SELECT "revisionId","parcelId" FROM "PackedLoadRevisionParcel" WHERE "revisionId"=ANY(${revisionIds}::uuid[]) AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`):[];
 const present=new Set(ready.map(p=>p.parcelId)),incomplete=new Set(members.filter(m=>!present.has(m.parcelId)).map(m=>m.revisionId));
 const byRevision=new Map<string,Ready[]>();for(const p of ready)if(p.packedRevisionId){const group=byRevision.get(p.packedRevisionId)??[];group.push(p);byRevision.set(p.packedRevisionId,group);}
 for(const id of revisionIds)if(incomplete.has(id))for(const p of byRevision.get(id)??[])attention.push({parcelId:p.parcelId,orderId:p.orderId,orderNumber:p.orderNumber,category:'container_incomplete',message:'Include the entire closed container, or inspect/repack it before planning'});
 const complete=ready.filter(p=>!p.packedRevisionId||!incomplete.has(p.packedRevisionId));ready.splice(0,ready.length,...complete);
 const labels=environment.warehouses;
 const matchingGroups=new Set(ready.filter(p=>!f.search||labels.some(w=>(w.id===p.nextUnloadWarehouseId||w.id===p.finalWarehouseId)&&w.name.toLowerCase().includes(f.search.toLowerCase()))).map(p=>p.nextUnloadWarehouseId));
 const matched=ready.filter(p=>matchingGroups.has(p.nextUnloadWarehouseId));
 return {filters:f,ready:matched,attention,labels,basisHash:canonicalHash({contract:'bulk-planning.v1',filters:f,readyHash:selectionHash(matched),attention})};
}
const subgroupSelection=z.array(z.object({groupId:uuid,finalWarehouseIds:z.array(uuid).min(1).max(1000)}).strict()).max(20).refine(v=>new Set(v.map(x=>x.groupId)).size===v.length,'One selector per group');
function selectedCargo<T extends {nextUnloadWarehouseId:string;finalWarehouseId:string;packedRevisionId:string|null}>(ready:T[],groupIds:string[]|null,subgroups:{groupId:string;finalWarehouseIds:string[]}[]=[]){
 const selected=ready.filter(p=>(groupIds===null||groupIds.includes(p.nextUnloadWarehouseId))&&(!subgroups.some(s=>s.groupId===p.nextUnloadWarehouseId)||subgroups.some(s=>s.groupId===p.nextUnloadWarehouseId&&s.finalWarehouseIds.includes(p.finalWarehouseId))));
 const selectedLoads=new Set(selected.flatMap(p=>p.packedRevisionId?[p.packedRevisionId]:[]));
 if(ready.some(p=>p.packedRevisionId&&selectedLoads.has(p.packedRevisionId)&&!selected.includes(p)))throw orderError('A closed container must be selected as one whole unit; include every final-destination subgroup in its manifest',409);
 return selected;
}
export async function bulkPlanningGroups(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const v=z.object({filters:discovery,selectedGroupIds:z.array(uuid).max(20).optional(),subgroups:subgroupSelection.optional(),selectionBasis:z.string().regex(/^[a-f0-9]{64}$/).optional(),attentionCategory:z.enum(['routing','hold']).optional(),attentionAfter:uuid.optional(),after:uuid.optional(),limit:z.number().int().min(1).max(50).default(25)}).strict().parse(raw),a=await discoveryPhase('authorization',()=>requireTripActor(tx,requested,'linehaul.trip.plan'),tx),r=await evaluateCandidates(tx,a,v.filters);
 if(v.selectionBasis&&v.selectionBasis!==r.basisHash)throw orderError('Eligibility or routing changed; clear the unconfirmed selection and review current groups',409);
 const selected=selectedCargo(r.ready,v.selectedGroupIds??[],v.subgroups);
 const isHeld=(p:Attention)=>['on_hold','allocated','handover_pending','custody_unavailable','container_not_ready','container_incomplete','terminal_order_requires_review'].includes(p.category);
 const attention=r.attention.filter(p=>!v.attentionCategory||(v.attentionCategory==='hold'?isHeld(p):!isHeld(p)));
 const grouped=new Map<string,typeof r.ready>();for(const p of r.ready)(grouped.get(p.nextUnloadWarehouseId)??(grouped.set(p.nextUnloadWarehouseId,[]),grouped.get(p.nextUnloadWarehouseId)!)).push(p);
 const all=[...grouped].sort(([a],[b])=>a.localeCompare(b)).map(([id,members])=>({id,name:r.labels.find(w=>w.id===id)!.name,parcels:members.length,orders:new Set(members.map(p=>p.orderId)).size,finalWarehouses:[...new Set(members.map(p=>p.finalWarehouseId))].sort().map(finalId=>({id:finalId,name:r.labels.find(w=>w.id===finalId)!.name,parcels:members.filter(p=>p.finalWarehouseId===finalId).length,orders:new Set(members.filter(p=>p.finalWarehouseId===finalId).map(p=>p.orderId)).size}))}));
 const page=all.filter(g=>!v.after||g.id>v.after).slice(0,v.limit+1);
 return {selectedSummary:{parcels:selected.length,orders:new Set(selected.map(p=>p.orderId)).size,groups:all.filter(g=>selected.some(p=>p.nextUnloadWarehouseId===g.id)).map(g=>({...g,parcels:selected.filter(p=>p.nextUnloadWarehouseId===g.id).length,orders:new Set(selected.filter(p=>p.nextUnloadWarehouseId===g.id).map(p=>p.orderId)).size}))},attentionTotals:{routing:r.attention.filter(p=>!isHeld(p)).length,hold:r.attention.filter(isHeld).length},groups:page.slice(0,v.limit),nextCursor:page.length>v.limit?page[v.limit-1].id:null,basisHash:r.basisHash,totals:{parcels:r.ready.length,orders:new Set(r.ready.map(p=>p.orderId)).size,attention:r.attention.length},attention:attention.filter(p=>!v.attentionAfter||p.parcelId>v.attentionAfter).sort((a,b)=>a.parcelId.localeCompare(b.parcelId)).slice(0,50),attentionNextCursor:(()=>{const page=attention.filter(p=>!v.attentionAfter||p.parcelId>v.attentionAfter).sort((a,b)=>a.parcelId.localeCompare(b.parcelId));return page.length>50?page[49].parcelId:null;})(),attentionComplete:r.attention.length<=50,limits:configuredTripLimits()};
}
const select=z.object({operationId:uuid,selectionId:uuid,filters:discovery,basisHash:z.string().regex(/^[a-f0-9]{64}$/),groupIds:z.array(uuid).max(20).nullable(),subgroups:subgroupSelection.optional()}).strict();
export async function createBulkSelection(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const v=select.parse(raw),a=await discoveryPhase('authorization',()=>requireTripActor(tx,requested,'linehaul.trip.plan'),tx),prior=await handlingOriginal(tx,a,'bulk-select',v);if(prior.result){await bulkSelectionItems(tx,requested,{selectionId:v.selectionId});return prior.result;}
 await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});const r=await evaluateCandidates(tx,a,v.filters);
 if(r.basisHash!==v.basisHash)throw orderError("Eligibility or routing changed; review the current groups before selecting",409);
 const items=selectedCargo(r.ready,v.groupIds,v.subgroups);
 if(!items.length)throw orderError("Choose at least one eligible warehouse group",400);
 const hash=selectionHash(items);
 await tx.$executeRaw`INSERT INTO "BulkPlanningSelection"(id,"tenantId","companyId","actorMembershipId","originWarehouseId",filters,"basisHash","parcelCount") VALUES(${v.selectionId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.companyMembershipId}::uuid,${v.filters.originWarehouseId}::uuid,${JSON.stringify(v.filters)}::jsonb,${hash},${items.length})`;
 const routeRows=[...new Map(items.map(p=>[p.orderId,{orderId:p.orderId,routeBasis:p.selection,pathWarehouseIds:p.pathWarehouseIds}])).values()];
 await tx.$executeRaw`INSERT INTO "BulkPlanningSelectionRoute"("selectionId","tenantId","companyId","orderId","routeBasis","pathWarehouseIds") SELECT ${v.selectionId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,x."orderId",x."routeBasis",x."pathWarehouseIds" FROM jsonb_to_recordset(${JSON.stringify(routeRows)}::jsonb) AS x("orderId" uuid,"routeBasis" jsonb,"pathWarehouseIds" uuid[])`;
 const projected=items.map(p=>({orderId:p.orderId,parcelId:p.parcelId,nextUnloadWarehouseId:p.nextUnloadWarehouseId,finalWarehouseId:p.finalWarehouseId,packedRevisionId:p.packedRevisionId,movementId:p.movementId??null,movementVersion:p.movementVersion??null}));
 if(await onwardInstalled(tx)){await tx.$executeRaw`INSERT INTO "BulkPlanningSelectionParcel"("selectionId","tenantId","companyId","orderId","parcelId","nextUnloadWarehouseId","finalWarehouseId",included,"packedRevisionId","movementId","movementVersion") SELECT ${v.selectionId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,x."orderId",x."parcelId",x."nextUnloadWarehouseId",x."finalWarehouseId",true,x."packedRevisionId",x."movementId",x."movementVersion" FROM jsonb_to_recordset(${JSON.stringify(projected)}::jsonb) AS x("orderId" uuid,"parcelId" uuid,"nextUnloadWarehouseId" uuid,"finalWarehouseId" uuid,"packedRevisionId" uuid,"movementId" uuid,"movementVersion" integer)`;}else{await tx.$executeRaw`INSERT INTO "BulkPlanningSelectionParcel"("selectionId","tenantId","companyId","orderId","parcelId","nextUnloadWarehouseId","finalWarehouseId",included,"packedRevisionId") SELECT ${v.selectionId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,x."orderId",x."parcelId",x."nextUnloadWarehouseId",x."finalWarehouseId",true,x."packedRevisionId" FROM jsonb_to_recordset(${JSON.stringify(projected)}::jsonb) AS x("orderId" uuid,"parcelId" uuid,"nextUnloadWarehouseId" uuid,"finalWarehouseId" uuid,"packedRevisionId" uuid)`;}
 return handlingReceipt(tx,a,'bulk-select',v,prior.hash,{selectionId:v.selectionId,basisHash:hash,parcels:items.length,orders:new Set(items.map(p=>p.orderId)).size});
}
export async function selectionContents(tx:HandlingTx,requested:OrderActor,selectionId:string){
 const a=await discoveryPhase('authorization',()=>requireTripActor(tx,requested,'linehaul.trip.plan'),tx);
 const heads=await tx.$queryRaw<{originWarehouseId:string;basisHash:string}[]>`SELECT "originWarehouseId","basisHash" FROM "BulkPlanningSelection" WHERE id=${selectionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid`;
 if(!heads[0])throw orderError("Selection unavailable in your current context",404);tripWarehouseScope(a,[heads[0].originWarehouseId]);
 const movementSchema=await onwardInstalled(tx);
 const rawItems=await tx.$queryRaw<{movementId?:string|null;movementVersion?:number|null;parcelId:string;orderId:string;nextUnloadWarehouseId:string;finalWarehouseId:string;packedRevisionId:string|null;included:boolean;parcelCode:string;orderNumber:string}[]>`SELECT ${movementSchema?Prisma.sql`s."movementId",s."movementVersion",`:Prisma.empty}s."parcelId",s."orderId",s."nextUnloadWarehouseId",s."finalWarehouseId",s."packedRevisionId",s.included,p."parcelCode",o."orderNumber" FROM "BulkPlanningSelectionParcel" s JOIN "Parcel" p ON p.id=s."parcelId" AND p."orderId"=s."orderId" JOIN "Order" o ON o.id=s."orderId" AND o."tenantId"=s."tenantId" AND o."ownerOrgId"=s."companyId" WHERE s."selectionId"=${selectionId}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid ORDER BY s."parcelId" LIMIT 10001`;
 const routes=await tx.$queryRaw<{orderId:string;routeBasis:RouteSelectionInput;pathWarehouseIds:string[]}[]>`SELECT "orderId","routeBasis","pathWarehouseIds" FROM "BulkPlanningSelectionRoute" WHERE "selectionId"=${selectionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 const byOrder=new Map(routes.map(r=>[r.orderId,r]));
 const items=rawItems.map(p=>{const route=byOrder.get(p.orderId);if(!route)throw orderError("Frozen selection route membership is incomplete",409);return{...p,routeBasis:route.routeBasis,pathWarehouseIds:route.pathWarehouseIds};});
 if(items.length>10000)throw orderError("Selection exceeds supported bounds",409);
 for(const p of items)tripWarehouseScope(a,[p.nextUnloadWarehouseId,p.finalWarehouseId]);
 const edgeIds=[...new Set(items.flatMap(p=>routeSelectionSchema.parse(p.routeBasis).selectedRevisionIds))];
 if(edgeIds.length){const visible=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "WarehouseConnectionRevision" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND id=ANY(${edgeIds}::uuid[]) AND "fromWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND "toWarehouseId"=ANY(${a.warehouseIds}::uuid[])`;if(visible.length!==edgeIds.length)throw orderError("Selection unavailable in the current warehouse scope",403);}
 return{a,head:heads[0],items};
}
export async function bulkSelectionItems(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({selectionId:uuid,after:uuid.optional(),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict().parse(raw);
 const {head,items}=await selectionContents(tx,requested,q.selectionId);
 const page=items.filter(p=>!q.after||p.parcelId>q.after).slice(0,q.limit+1),included=items.filter(p=>p.included);
 const units=Object.values(included.reduce<Record<string,typeof included>>((m,p)=>{const k=p.packedRevisionId??p.parcelId;(m[k]??=[]).push(p);return m;},{})).sort((a,b)=>a[0].orderId.localeCompare(b[0].orderId)||a[0].parcelId.localeCompare(b[0].parcelId));
 const partitions=proposePartitions(units,configuredTripLimits()).map((members,index)=>({index,parcels:members.length,orders:new Set(members.map(p=>p.orderId)).size,nextUnloadWarehouseIds:[...new Set(members.map(p=>p.nextUnloadWarehouseId))],warehouseIds:proposedStopOrder(members),hash:selectionHash(members)}));
 // Recover the exact committed draft association after lost responses/reload.
 // Selection ownership/scope was freshly authorized above; receipts are further actor-bound.
 const savedDrafts=await tx.$queryRaw<{tripId:string;reference:string;partition:number;partitionHash:string;status:string}[]>`SELECT t.id AS "tripId",t.reference,(o.intent->>'partition')::int AS partition,o.intent->>'partitionHash' AS "partitionHash",t.status FROM "HandlingOperation" o JOIN "LinehaulTrip" t ON t.id=(o.result->>'tripId')::uuid AND t."tenantId"=o."tenantId" AND t."companyId"=o."companyId" WHERE o."tenantId"=${requested.tenantId}::uuid AND o."companyId"=${requested.companyId}::uuid AND o."actorMembershipId"=${requested.companyMembershipId}::uuid AND o.kind='bulk-draft' AND o.intent->>'selectionId'=${q.selectionId} ORDER BY o."createdAt",o.id LIMIT 10000`;
 return{savedDrafts,selectionId:q.selectionId,basisHash:head.basisHash,originWarehouseId:head.originWarehouseId,groupTotals:[...new Set(included.map(p=>p.nextUnloadWarehouseId))].map(id=>({id,parcels:included.filter(p=>p.nextUnloadWarehouseId===id).length,orders:new Set(included.filter(p=>p.nextUnloadWarehouseId===id).map(p=>p.orderId)).size,finalWarehouses:[...new Set(included.filter(p=>p.nextUnloadWarehouseId===id).map(p=>p.finalWarehouseId))].sort().map(finalId=>({id:finalId,parcels:included.filter(p=>p.nextUnloadWarehouseId===id&&p.finalWarehouseId===finalId).length,orders:new Set(included.filter(p=>p.nextUnloadWarehouseId===id&&p.finalWarehouseId===finalId).map(p=>p.orderId)).size}))})),items:page.slice(0,q.limit).map(p=>({parcelId:p.parcelId,orderId:p.orderId,parcelCode:p.parcelCode,orderNumber:p.orderNumber,included:p.included,packedRevisionId:p.packedRevisionId,movementId:p.movementId??null,movementVersion:p.movementVersion??null,nextUnloadWarehouseId:p.nextUnloadWarehouseId,finalWarehouseId:p.finalWarehouseId})),nextCursor:page.length>q.limit?page[q.limit-1].parcelId:null,totals:{parcels:included.length,orders:new Set(included.map(p=>p.orderId)).size,excluded:items.length-included.length},partitions};
}
export async function reviseBulkSelection(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const v=z.object({operationId:uuid,selectionId:uuid,previousId:uuid,basisHash:z.string().regex(/^[a-f0-9]{64}$/),parcelIds:z.array(uuid).max(50),packedRevisionIds:z.array(uuid).max(10),included:z.boolean()}).strict().parse(raw),{a,head,items}=await selectionContents(tx,requested,v.previousId),prior=await handlingOriginal(tx,a,'bulk-revise',v);
 if(prior.result){await selectionContents(tx,requested,v.selectionId);return prior.result;}
 if(head.basisHash!==v.basisHash)throw orderError('Selection revision changed; review the exact saved selection',409);
 if(v.parcelIds.some(id=>!items.some(p=>p.parcelId===id))||v.packedRevisionIds.some(id=>!items.some(p=>p.packedRevisionId===id)))throw orderError('Exact selected parcel or load required',404);
 const affected=items.filter(p=>v.parcelIds.includes(p.parcelId)||!!p.packedRevisionId&&v.packedRevisionIds.includes(p.packedRevisionId));
 if(!affected.length)throw orderError('Choose exact items to include or exclude',400);
 if(affected.some(p=>p.packedRevisionId&&items.some(other=>other.packedRevisionId===p.packedRevisionId&&!affected.some(a=>a.parcelId===other.parcelId))))throw orderError('A closed container must be included or excluded as one whole unit',409);
 const next=items.map(p=>({...p,included:affected.some(a=>a.parcelId===p.parcelId)?v.included:p.included})),hash=selectionHash(next);
 await tx.$executeRaw`INSERT INTO "BulkPlanningSelection"(id,"tenantId","companyId","actorMembershipId","originWarehouseId","previousId",filters,"basisHash","parcelCount") SELECT ${v.selectionId}::uuid,"tenantId","companyId","actorMembershipId","originWarehouseId",id,filters,${hash},"parcelCount" FROM "BulkPlanningSelection" WHERE id=${v.previousId}::uuid`;
 await tx.$executeRaw`INSERT INTO "BulkPlanningSelectionRoute"("selectionId","tenantId","companyId","orderId","routeBasis","pathWarehouseIds") SELECT ${v.selectionId}::uuid,"tenantId","companyId","orderId","routeBasis","pathWarehouseIds" FROM "BulkPlanningSelectionRoute" WHERE "selectionId"=${v.previousId}::uuid`;
 if(await onwardInstalled(tx)){await tx.$executeRaw`INSERT INTO "BulkPlanningSelectionParcel"("selectionId","tenantId","companyId","orderId","parcelId","nextUnloadWarehouseId","finalWarehouseId",included,"packedRevisionId","movementId","movementVersion") SELECT ${v.selectionId}::uuid,"tenantId","companyId","orderId","parcelId","nextUnloadWarehouseId","finalWarehouseId",CASE WHEN "parcelId"=ANY(${affected.map(p=>p.parcelId)}::uuid[]) THEN ${v.included} ELSE included END,"packedRevisionId","movementId","movementVersion" FROM "BulkPlanningSelectionParcel" WHERE "selectionId"=${v.previousId}::uuid`;}else{await tx.$executeRaw`INSERT INTO "BulkPlanningSelectionParcel"("selectionId","tenantId","companyId","orderId","parcelId","nextUnloadWarehouseId","finalWarehouseId",included,"packedRevisionId") SELECT ${v.selectionId}::uuid,"tenantId","companyId","orderId","parcelId","nextUnloadWarehouseId","finalWarehouseId",CASE WHEN "parcelId"=ANY(${affected.map(p=>p.parcelId)}::uuid[]) THEN ${v.included} ELSE included END,"packedRevisionId" FROM "BulkPlanningSelectionParcel" WHERE "selectionId"=${v.previousId}::uuid`;}
 return handlingReceipt(tx,a,'bulk-revise',v,prior.hash,{selectionId:v.selectionId,basisHash:hash,parcels:next.filter(p=>p.included).length,excluded:next.filter(p=>!p.included).length});
}
/** A partition is explicitly chosen; no automatic split, driver assignment or publication. */
export async function draftBulkPartition(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const v=z.object({contract:z.literal(ONWARD_CONTRACT).optional(),operationId:uuid,selectionId:uuid,basisHash:z.string().regex(/^[a-f0-9]{64}$/),partition:z.number().int().min(0).max(9999),partitionHash:z.string().regex(/^[a-f0-9]{64}$/),tripId:uuid,expectedVersion:z.number().int().min(0),create:z.boolean(),warehouseIds:z.array(uuid).min(2).max(20),driverMembershipId:uuid.nullable(),vehicleId:uuid.nullable(),plannedDepartureAt:z.string().datetime({offset:true}).nullable(),departureTimezone:z.string().min(1).max(80)}).strict().parse(raw),{a,head,items}=await selectionContents(tx,requested,v.selectionId),prior=await handlingOriginal(tx,a,'bulk-draft',v);
 if(prior.result)return prior.result;
 if(head.basisHash!==v.basisHash)throw orderError('Review the frozen selection before drafting',409);
 await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`bulk-partition:${a.tenantId}:${v.selectionId}:${v.partitionHash}`},0))::text`;
 const committed=await tx.$queryRaw<{tripId:string}[]>`SELECT result->>'tripId' AS "tripId" FROM "HandlingOperation" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND kind='bulk-draft' AND intent->>'selectionId'=${v.selectionId} AND intent->>'partitionHash'=${v.partitionHash} LIMIT 1`;
 if(v.create&&committed.length)throw orderError('This exact partition already has a saved draft. Reopen its original draft instead of creating a replacement',409);
 const included=items.filter(p=>p.included),units=Object.values(included.reduce<Record<string,typeof included>>((m,p)=>{(m[p.packedRevisionId??p.parcelId]??=[]).push(p);return m;},{})).sort((a,b)=>a[0].orderId.localeCompare(b[0].orderId)||a[0].parcelId.localeCompare(b[0].parcelId)),members=proposePartitions(units,configuredTripLimits())[v.partition];
 if(!members||selectionHash(members)!==v.partitionHash)throw orderError('Trip partition or limits changed; review the proposed partitions',409);
 if(v.warehouseIds[0]!==head.originWarehouseId)throw orderError('Exact holding warehouse must remain the loading origin',409);
 const selections:RouteSelectionInput[]=[];
 for(const orderId of [...new Set(members.map(p=>p.orderId))]){
  const group=members.filter(p=>p.orderId===orderId),saved=routeSelectionSchema.parse(group[0].routeBasis);
  await validateRouteSelection(tx,a,saved);
  const fresh=await evaluateRoute(tx,a,{orderId,parcelIds:group.map(p=>p.parcelId),originWarehouseId:head.originWarehouseId,selectedRevisionIds:saved.selectedRevisionIds});
  if(fresh.status!=='available'||!('selection' in fresh)||!fresh.selection||fresh.operational.status!=='ready')throw orderError('Exact partition cargo needs review',409);
  selections.push(fresh.selection);
 }
 const entries=members.map(p=>{const unload=v.warehouseIds.indexOf(p.nextUnloadWarehouseId);if(unload<1)throw orderError('Include every next unloading warehouse in the reviewed stop order',409);return{parcelId:p.parcelId,orderId:p.orderId,loadSequence:1,unloadSequence:unload+1,predecessorEdgeId:null as string|null};});
 // Preserve canonical predecessor identity, including after an earlier linehaul receipt.
 for(const s of selections){const basis=await routeParcelBasis(tx,a,s.orderId,s.parcelIds);for(const p of basis){const e=entries.find(e=>e.parcelId===p.id)!;e.predecessorEdgeId=p.predecessorEdgeId;}}
 const movementSelections=[...new Map(members.filter(p=>p.movementId).map(p=>[p.movementId!,{movementId:p.movementId!,expectedVersion:p.movementVersion!}])).values()];
 if(movementSelections.length&&!v.contract)throw orderError('This selection requires movement-aware drafting. Use a compatible planner.',409);
 const result=await saveTripDraftInTransaction(tx,requested,v.tripId,{contract:movementSelections.length?'linehaul-onward-draft.v1':'linehaul-route-draft.v1',...(movementSelections.length?{movementSelections}:{}),operationId:v.operationId,expectedVersion:v.expectedVersion,routeMode:v.warehouseIds.length===2?'direct':'multiple',warehouseIds:v.warehouseIds,driverMembershipId:v.driverMembershipId,vehicleId:v.vehicleId,plannedDepartureAt:v.plannedDepartureAt,departureTimezone:v.departureTimezone,entries,routeSelections:selections},v.create);
 return handlingReceipt(tx,a,'bulk-draft',v,prior.hash,{...(result as Record<string,unknown>),selectionId:v.selectionId,partition:v.partition,notice:'Saved draft only. No custody changed and no trip was published.'});
}
