import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {requireTripActor,tripWarehouseScope,type TripActor} from "../linehaul-core/access";
import {requireInitialWarehouseProvenance} from "../linehaul-core/origin";
import {requireTenantBoundOrderCompanyAuthority} from "../orders-core/domain/company-authority";
import {orderError,type OrderActor} from "../orders-core/shared";
import {requireConnectionInstalled} from "./access";
import {connectionHash,type NetworkEdge,NETWORK_LIMITS} from "./contracts";
import {findWarehousePaths} from "./path-policy";
type Tx=Prisma.TransactionClient;
/** Evaluation accepts a pre-authorized scoped actor; public preview still requires accepted planner access. */
export type RouteEvaluationActor=OrderActor & {warehouseIds:string[]};
export const routePreviewSchema=z.object({orderId:z.uuid(),parcelIds:z.array(z.uuid()).min(1).max(250).refine(v=>new Set(v).size===v.length),originWarehouseId:z.uuid(),simulation:z.boolean().default(false),transportMode:z.string().max(30).default("road"),selectedRevisionIds:z.array(z.uuid()).min(1).max(19).optional()}).strict();
export const routeSelectionSchema=routePreviewSchema.omit({simulation:true,transportMode:true}).extend({selectedRevisionIds:z.array(z.uuid()).min(1).max(19),networkBasisHash:z.string().regex(/^[a-f0-9]{64}$/),basisHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export type RouteSelectionInput=z.infer<typeof routeSelectionSchema>;
export type ParcelBasis={id:string;warehouseId:string|null;holderMembershipId:string|null;pendingOfferId:string|null;dispatchHeld:boolean;reserved:boolean;predecessorEdgeId:string|null;stateVersion:number};
export async function scopedNetwork(tx:Tx,a:RouteEvaluationActor){
 // Scope filtering precedes graph sizing/search: hidden links cannot alter
 // counts, alternatives, hashes, error categories or limit outcomes.
 const edges=await tx.$queryRaw<NetworkEdge[]>`SELECT r.id,r."connectionId",r."fromWarehouseId",r."toWarehouseId",r."serviceTypes",r."transportMode" FROM "WarehouseConnection" c JOIN "WarehouseConnectionRevision" r ON r.id=c."activeRevisionId" AND r."connectionId"=c.id AND r."tenantId"=c."tenantId" AND r."companyId"=c."companyId" JOIN "Warehouse" f ON f.id=r."fromWarehouseId" AND f."tenantId"=r."tenantId" JOIN "Warehouse" t ON t.id=r."toWarehouseId" AND t."tenantId"=r."tenantId" WHERE c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid AND r.action='publish' AND r."fromWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND r."toWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND f.type='warehouse' AND t.type='warehouse' ORDER BY r.id LIMIT 2001`;
 return{edges,hash:connectionHash("scoped-network",edges)};
}
async function historicalDiagnostic(tx:Tx,a:RouteEvaluationActor,ids:string[]|undefined,origin:string,final:string,service:string,transport:string,current:NetworkEdge[],labels:Map<string,string>){
 if(!ids)return undefined;
 const rows=await tx.$queryRaw<NetworkEdge[]>`SELECT id,"connectionId","fromWarehouseId","toWarehouseId","serviceTypes","transportMode" FROM "WarehouseConnectionRevision" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND id=ANY(${ids}::uuid[]) AND action='publish' AND "fromWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND "toWarehouseId"=ANY(${a.warehouseIds}::uuid[])`;
 if(rows.length!==ids.length||new Set(ids).size!==ids.length||rows.some(r=>r.transportMode!==transport||!r.serviceTypes.includes(service)))return undefined;const ordered=ids.map(id=>rows.find(r=>r.id===id)!);
 if(ordered[0].fromWarehouseId!==origin||ordered[ordered.length-1].toWarehouseId!==final||ordered.some((r,i)=>i>0&&ordered[i-1].toWarehouseId!==r.fromWarehouseId)||ordered.some(r=>!labels.has(r.fromWarehouseId)||!labels.has(r.toWarehouseId)))return undefined;
 const missing=ordered.filter(r=>!current.some(e=>e.id===r.id)).map(r=>({from:r.fromWarehouseId,to:r.toWarehouseId}));if(!missing.length)return undefined;
 return{warehouses:[origin,...ordered.map(r=>r.toWarehouseId)].map(id=>({id,name:labels.get(id)!})),missingEdges:missing,notice:"This previously published path is no longer eligible. The highlighted links are evidence for this path, not a diagnosis of every possible connection."};
}
export async function routeParcelBases(tx:Tx,a:RouteEvaluationActor,orderIds:string[],ids:string[]):Promise<(ParcelBasis&{orderId:string})[]>{
 return tx.$queryRaw<(ParcelBasis&{orderId:string})[]>`SELECT p.id,p."orderId",CASE WHEN ps."parcelId" IS NOT NULL THEN ps."warehouseId" WHEN o.status='at_warehouse' THEN o."currentWarehouseId" END AS "warehouseId",ps."holderMembershipId",ps."pendingOfferId",COALESCE(s.version,0) AS "stateVersion",
 EXISTS(SELECT 1 FROM "WarehouseIncident" i WHERE i."tenantId"=o."tenantId" AND i."companyId"=o."ownerOrgId" AND i."orderId"=o.id AND i."parcelId"=p.id AND i."dispatchHold") AS "dispatchHeld",
 EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."tenantId"=o."tenantId" AND m."companyId"=o."ownerOrgId" AND m."orderId"=o.id AND m."parcelId"=p.id AND m."publishedAt" IS NOT NULL AND m."allocationClosedAt" IS NULL AND m."unloadedOperationId" IS NULL AND m."removedAt" IS NULL) AS reserved,
 (SELECT m."journeyEdgeId" FROM "LinehaulManifestParcel" m JOIN "LinehaulTripStop" u ON u.id=m."unloadStopId" AND u."tripId"=m."tripId" WHERE m."tenantId"=o."tenantId" AND m."companyId"=o."ownerOrgId" AND m."orderId"=o.id AND m."parcelId"=p.id AND m."publishedAt" IS NOT NULL AND m."unloadedOperationId" IS NOT NULL AND m."removedAt" IS NULL AND u."warehouseId"=ps."warehouseId" ORDER BY m."publishedAt" DESC,m.id DESC LIMIT 1) AS "predecessorEdgeId"
 FROM "Parcel" p JOIN "Order" o ON o.id=p."orderId" LEFT JOIN LATERAL(SELECT id,version FROM "WarehouseReceiptSession" s WHERE s."orderId"=o.id AND s."tenantId"=o."tenantId" AND s."companyId"=o."ownerOrgId" ORDER BY s."createdAt" DESC,s.id DESC LIMIT 1) s ON true LEFT JOIN "WarehouseParcelState" ps ON ps."sessionId"=s.id AND ps."parcelId"=p.id
 WHERE o.id=ANY(${orderIds}::uuid[]) AND o."tenantId"=${a.tenantId}::uuid AND o."ownerOrgId"=${a.companyId}::uuid AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=${a.companyId}::uuid) AND p.id=ANY(${ids}::uuid[]) ORDER BY p.id`;
}
export async function routeParcelBasis(tx:Tx,a:RouteEvaluationActor,orderId:string,ids:string[]):Promise<ParcelBasis[]>{
 return (await routeParcelBases(tx,a,[orderId],ids)).map(({orderId:_orderId,...p})=>p);
}
type RoutingOrder={id:string;orderNumber:string;status:string;serviceType:string|null;dropoffLng:number|null;dropoffLat:number|null};
type CoverageRead={id:string;orderId:string;basis:unknown;result:unknown};
type RoutingReads={orders:Map<string,RoutingOrder>;parcels:Map<string,ParcelBasis[]>;decisions:Map<string,CoverageRead>;initial:Map<string,boolean>};
// Only this module can install database-derived reads. The weak key is an exact
// transaction-local environment, never a caller-supplied or shared cache key.
const routingReads=new WeakMap<object,RoutingReads>();
export async function preloadRoutingReads(tx:Tx,a:RouteEvaluationActor,environment:Awaited<ReturnType<typeof routingEnvironment>>,orderIds:string[],parcelIds:string[],origin:string){
 if(environment.transaction!==tx||environment.key!==routingEnvironmentKey(a))throw orderError('Routing read scope changed',403);
 tripWarehouseScope(a,[origin]);
 if(orderIds.length>1000||parcelIds.length>10000)throw orderError('Routing read set exceeds supported bounds',400);
 const orders=await tx.order.findMany({where:{id:{in:orderIds},tenantId:a.tenantId!,ownerOrgId:a.companyId!,OR:[{assignedOrgId:null},{assignedOrgId:a.companyId!}]},select:{id:true,orderNumber:true,status:true,serviceType:true,dropoffLng:true,dropoffLat:true}});
 const allowed=orders.map(o=>o.id),parcels=await routeParcelBases(tx,a,allowed,parcelIds);
 const decisions=await tx.$queryRaw<CoverageRead[]>`SELECT id,"orderId",basis,result FROM "OrderDeliveryCoverageDecision" WHERE "orderId"=ANY(${allowed}::uuid[]) AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 // Same first-journey invariant as requireInitialWarehouseProvenance: latest
 // canonical warehouse event, full exact expected identities (not counts alone),
 // <=100 parcels, no order-wide hold or unfinished non-linehaul intake.
 const initial=await tx.$queryRaw<{id:string;ok:boolean}[]>`SELECT o.id,COALESCE(o.status='at_warehouse' AND o."currentWarehouseId"=${origin}::uuid AND c.phase='warehouse' AND c."warehouseId"=${origin}::uuid
 AND (SELECT count(*) FROM "Parcel" p WHERE p."orderId"=o.id) BETWEEN 1 AND 100
 AND NOT EXISTS(SELECT 1 FROM "Parcel" p WHERE p."orderId"=o.id AND NOT EXISTS(SELECT 1 FROM "OrderCustodyParcel" l WHERE l."actionId"=c.id AND l."orderId"=o.id AND l."parcelId"=p.id))
 AND NOT EXISTS(SELECT 1 FROM "OrderCustodyParcel" l WHERE l."actionId"=c.id AND l."orderId"=o.id AND NOT EXISTS(SELECT 1 FROM "Parcel" p WHERE p.id=l."parcelId" AND p."orderId"=o.id))
 AND NOT EXISTS(SELECT 1 FROM "WarehouseIncident" i WHERE i."tenantId"=o."tenantId" AND i."companyId"=o."ownerOrgId" AND i."orderId"=o.id AND i."dispatchHold")
 AND NOT EXISTS(SELECT 1 FROM "WarehouseReceiptSession" s WHERE s."tenantId"=o."tenantId" AND s."companyId"=o."ownerOrgId" AND s."orderId"=o.id AND NOT s.completed AND NOT s.linehaul),false) AS ok
 FROM "Order" o LEFT JOIN LATERAL(SELECT id,phase,"warehouseId" FROM "OrderCustodyAction" c WHERE c."orderId"=o.id AND c."tenantId"=o."tenantId" AND c."companyId"=o."ownerOrgId" ORDER BY sequence DESC LIMIT 1)c ON true
 WHERE o.id=ANY(${allowed}::uuid[]) AND o."tenantId"=${a.tenantId}::uuid AND o."ownerOrgId"=${a.companyId}::uuid AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=${a.companyId}::uuid)`;
 const byOrder=new Map<string,ParcelBasis[]>();for(const {orderId,...p}of parcels){const group=byOrder.get(orderId)??[];group.push(p);byOrder.set(orderId,group);}
 routingReads.set(environment,{orders:new Map(orders.map(o=>[o.id,o])),parcels:byOrder,decisions:new Map(decisions.map(d=>[d.orderId,d])),initial:new Map(initial.map(r=>[r.id,r.ok]))});
 await requireConnectionInstalled(tx);
 return byOrder;
}
const decisionResult=z.object({status:z.string(),matches:z.array(z.object({zoneId:z.uuid(),revisionId:z.uuid(),name:z.string().max(100),warehouseId:z.uuid()}))}).passthrough();

function routingEnvironmentKey(a:RouteEvaluationActor){return connectionHash('routing-read-scope',{tenantId:a.tenantId,companyId:a.companyId,membershipId:a.companyMembershipId,warehouseIds:[...a.warehouseIds].sort()});}
/** Transaction-local reuse only. Never cache across actors, scopes or requests. */
export async function routingEnvironment(tx:Tx,a:RouteEvaluationActor){return{transaction:tx,key:routingEnvironmentKey(a),network:await scopedNetwork(tx,a),warehouses:await tx.warehouse.findMany({where:{tenantId:a.tenantId!,id:{in:a.warehouseIds},type:'warehouse'},select:{id:true,name:true}})};}
export async function evaluateRoute(tx:Tx,a:RouteEvaluationActor,raw:unknown,environment?:Awaited<ReturnType<typeof routingEnvironment>>){
 if(environment&&(environment.transaction!==tx||environment.key!==routingEnvironmentKey(a)))throw orderError('Routing read scope changed',403);
 const v=routePreviewSchema.parse(raw);tripWarehouseScope(a,[v.originWarehouseId]);
 const reads=environment?routingReads.get(environment):undefined;
 const order=reads?reads.orders.get(v.orderId):await tx.order.findFirst({where:{id:v.orderId,tenantId:a.tenantId!,ownerOrgId:a.companyId!,OR:[{assignedOrgId:null},{assignedOrgId:a.companyId!}]},select:{id:true,orderNumber:true,status:true,serviceType:true,dropoffLng:true,dropoffLat:true}});
 if(!order)throw orderError("Shipment unavailable in your current planning scope",404);
 const wanted=new Set(v.parcelIds),parcels=reads?(reads.parcels.get(order.id)??[]).filter(p=>wanted.has(p.id)):await routeParcelBasis(tx,a,order.id,[...v.parcelIds].sort());if(parcels.length!==v.parcelIds.length)throw orderError("Exact shipment parcels unavailable",404);
 if(parcels.some(p=>p.warehouseId&&!a.warehouseIds.includes(p.warehouseId)))throw orderError("Selected shipment context is unavailable in your current scope",403);
 if(!reads)await requireConnectionInstalled(tx);
 const decisions=reads?(reads.decisions.has(order.id)?[reads.decisions.get(order.id)!]:[]):await tx.$queryRaw<{id:string;basis:unknown;result:unknown}[]>`SELECT id,basis,result FROM "OrderDeliveryCoverageDecision" WHERE "orderId"=${order.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`,d=decisions[0];
 const base={order:{id:order.id,reference:order.orderNumber,serviceType:order.serviceType},advisory:true,simulation:v.simulation,policy:"fewest_transfers" as const};
 if(!d)return{...base,status:"coverage_missing" as const,message:"This order has no saved delivery coverage decision. Preview cannot choose its destination. Use existing manual planning where eligible; authorized coverage reassessment is a separate workflow."};
 const basis={longitude:order.dropoffLng,latitude:order.dropoffLat,serviceType:order.serviceType??""};
 if(connectionHash("coverage-basis",basis)!==connectionHash("coverage-basis",d.basis))return{...base,status:"coverage_stale" as const,message:"The saved delivery decision no longer matches this order's location or service. No replacement was generated. Review the order; use a separately authorized reassessment when available."};
 const decision=decisionResult.parse(d.result);if(decision.status!=="matched"||decision.matches.length!==1){
 const messages:Record<string,string>={outside_coverage:"The saved decision recorded this delivery location outside coverage. Later zone changes do not replace it. Use a separately authorized reassessment when available, or existing manual planning where eligible.",missing_location:"The saved decision had no delivery coordinates. Review the delivery location; changing it does not automatically create a new decision. Authorized reassessment is a separate workflow.",not_configured:"Coverage was not configured when this decision was saved. Current zone publication does not silently replace the historical decision. Authorized reassessment is a separate workflow.",conflict:"The saved decision found ambiguous delivery coverage. It cannot establish one final serving warehouse. Resolve configuration and use a separately authorized reassessment when available.",unsupported_service:"The saved decision records an unsupported delivery service. Internal preview supports Door-to-door and Point-to-door only; it cannot infer a point-delivery destination."};
 return{...base,status:(decision.status==="matched"?"coverage_conflict":"coverage_"+decision.status),message:messages[decision.status==="matched"?"conflict":decision.status]??"The saved coverage decision does not identify one final serving warehouse. No new coverage evaluation was performed."};}
 const match=decision.matches[0];tripWarehouseScope(a,[match.warehouseId]);
 const warehouses=environment?.warehouses??await tx.warehouse.findMany({where:{tenantId:a.tenantId!,id:{in:a.warehouseIds},type:"warehouse"},select:{id:true,name:true}}),labels=new Map(warehouses.map(w=>[w.id,w.name]));
 if(!labels.has(v.originWarehouseId)||!labels.has(match.warehouseId))throw orderError("Selected shipment context is unavailable in your current scope",403);
 const coverage={status:"matched" as const,decisionId:d.id,zoneName:match.name,revisionId:match.revisionId,finalWarehouse:{id:match.warehouseId,name:labels.get(match.warehouseId)!},notice:"Saved decision; later zone changes do not automatically change this destination."};
 const network=environment?.network??await scopedNetwork(tx,a),paths=findWarehousePaths(network.edges,v.originWarehouseId,match.warehouseId,order.serviceType??"",v.transportMode),reasons:string[]=[];
 if(["delivered","cancelled","returned"].includes(order.status))reasons.push("Terminal order status requires authorized reconciliation; no new journey is inferred from stale warehouse state.");
 if(parcels.some(p=>p.warehouseId!==v.originWarehouseId||p.holderMembershipId))reasons.push("Selected parcels are not all confirmed in warehouse custody at this origin.");
 if(parcels.some(p=>p.pendingOfferId))reasons.push("A selected parcel has an outstanding handover.");
 if(parcels.some(p=>p.dispatchHeld))reasons.push("A selected parcel has an active cargo hold.");
 if(parcels.some(p=>p.reserved))reasons.push("A selected parcel is allocated to published work.");
 if(!v.simulation&&parcels.some(p=>!p.predecessorEdgeId))try{if(reads){if(!reads.initial.get(order.id))throw orderError('Initial warehouse provenance unavailable',409);}else await requireInitialWarehouseProvenance(tx,a,order.id,v.originWarehouseId);}catch(e){if((e as {statusCode?:number}).statusCode!==409)throw e;reasons.push("Initial warehouse receipt or parcel provenance is incomplete; no legacy custody repair is performed.");}
 const operational={status:v.simulation?"simulation" as const:reasons.length?"blocked" as const:"ready" as const,reasons,parcelCount:parcels.length};
 const origin={id:v.originWarehouseId,name:labels.get(v.originWarehouseId)!};
 if(paths.status!=="available")return{...base,coverage,origin,operational,status:paths.status,...(paths.status==='no_path'?{diagnostic:await historicalDiagnostic(tx,a,v.selectedRevisionIds,v.originWarehouseId,match.warehouseId,order.serviceType??"",v.transportMode,network.edges,labels)}:{}),message:paths.status==="no_path"?"No complete eligible directed path is available within your authorized warehouse scope. This does not describe the wider network.":paths.status==="alternative_limit"?"More than ten equally eligible paths exist within your scope. No incomplete alternatives list is shown. Use manual planning or narrow the planning context.":paths.status==="search_limit"?"The network search exceeds the initial supported limits. No incomplete route result is shown.":paths.status==="no_linehaul_required"?"This is already the final serving warehouse. No linehaul is required.":"This service or transport mode is not supported by internal connection preview."};
 const alternatives=paths.paths.map(path=>({revisionIds:path.map(e=>e.id),warehouses:[path[0].fromWarehouseId,...path.map(e=>e.toWarehouseId)].map(id=>({id,name:labels.get(id)!})),connectionCount:path.length}));
 let selected=v.selectedRevisionIds?alternatives.find(p=>JSON.stringify(p.revisionIds)===JSON.stringify(v.selectedRevisionIds)):alternatives.length===1?alternatives[0]:undefined;
 if(v.selectedRevisionIds&&!selected)throw orderError("Selected path changed or is no longer eligible. Check the route again.",409);
 const internalBasis={coverageDecisionId:d.id,coverageBasis:basis,networkBasisHash:network.hash,parcels,originWarehouseId:v.originWarehouseId,serviceType:order.serviceType,simulation:v.simulation};
 const basisHash=connectionHash("route-basis",internalBasis);
 const selection=selected?{orderId:order.id,parcelIds:parcels.map(p=>p.id),originWarehouseId:v.originWarehouseId,selectedRevisionIds:selected.revisionIds,networkBasisHash:network.hash,basisHash}:null;
 return{...base,status:"available" as const,coverage,origin,operational,alternatives,selection,nextUnload:selected?.warehouses[1]??null,limits:NETWORK_LIMITS,message:alternatives.length>1&&!selected?"Choose one of the equally eligible paths. None is selected automatically.":"Suggested path · Not assigned to a trip",_internal:{parcels,internalBasis}};
}
export async function previewRoute(tx:Tx,actor:OrderActor,raw:unknown){const a=await requireTripActor(tx,actor,"linehaul.trip.plan"),r=await evaluateRoute(tx,a,raw);let canManageConnections=false;try{await requireTenantBoundOrderCompanyAuthority(tx,a,"warehouseConnection.edit");canManageConnections=true;}catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;}
 const {_internal,...visible}=r as typeof r&{_internal?:unknown};return{...visible,canManageConnections};}
export async function validateRouteSelection(tx:Tx,a:RouteEvaluationActor,raw:unknown){const v=routeSelectionSchema.parse(raw),{basisHash,networkBasisHash,...input}=v,r=await evaluateRoute(tx,a,{...input,simulation:false,transportMode:"road"});
 if(r.status!=="available"||!("selection" in r)||!r.selection||r.operational.status!=="ready"||r.selection.basisHash!==basisHash||r.selection.networkBasisHash!==networkBasisHash)throw orderError("Route selection needs review: coverage, connections, custody, allocation, holds or access changed. Check the route again; existing published work is unchanged.",409);
 return r;
}
