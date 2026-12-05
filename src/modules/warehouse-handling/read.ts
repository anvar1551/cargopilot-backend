import {receivedContainer} from './onward-read';
import {onwardLoad} from './onward-context';
import {requireTripActor} from '../linehaul-core/access';
import {requireCustodyActor} from '../orders-core/domain/custody-access';
import {z} from "zod";
import {uuid} from "../orders-core/receiving/policy";
import {orderError,type OrderActor} from "../orders-core/shared";
import {requireHandlingActor,handlingWarehouseScope,HANDLING_PROFILES} from "./access";
import {packedLoad,packedMembers} from "./packing";
import {HANDLING_LIMITS} from "./policy";
import type {HandlingTx} from "./operations";
import {onwardInstalled,ONWARD_CONTRACT} from './onward-context';
export async function handlingAccess(tx:HandlingTx,actor:OrderActor){
 const a=await requireHandlingActor(tx,actor,'warehouse.container.read');
 const capabilityWarehouses:Record<string,string[]>={};
 // The read authority already validated every independent profile under current
 // membership/issuer locks. Derive each capability's own scope from those exact
 // grants without re-querying the same authority chain five times.
 for(const grant of a.authorizedProfiles)for(const permission of HANDLING_PROFILES[grant.profile])capabilityWarehouses[permission]=[...new Set([...(capabilityWarehouses[permission]??[]),...grant.warehouseIds])].sort();
 const capabilities=Object.keys(capabilityWarehouses);
 const warehouses=await tx.warehouse.findMany({where:{tenantId:a.tenantId!,id:{in:a.warehouseIds},type:'warehouse'},select:{id:true,name:true},orderBy:{name:'asc'}});
 const installed=await onwardInstalled(tx);let onwardDispatchWarehouseIds:string[]=[];
 if(installed){try{const dispatch=await requireTripActor(tx,actor,'linehaul.trip.view');if(dispatch.profile==='linehaul-warehouse.v1'){await requireCustodyActor(actor,'shipment.custody.dispatch');onwardDispatchWarehouseIds=dispatch.warehouseIds.filter(id=>a.warehouseIds.includes(id));}}catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;}}
 return{contract:'warehouse-handling.v1',onwardContract:installed?ONWARD_CONTRACT:null,onwardDispatchWarehouseIds,capabilities,capabilityWarehouses,warehouses,limits:HANDLING_LIMITS};
}
export async function handlingLoadList(tx:HandlingTx,actor:OrderActor,raw:unknown){
 const q=z.object({warehouseId:uuid,after:uuid.optional(),status:z.enum(['open','closed','opened','superseded','cancelled']).optional(),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict().parse(raw),a=await requireHandlingActor(tx,actor,'warehouse.container.read');handlingWarehouseScope(a,[q.warehouseId]);
 const rows=await tx.$queryRaw<{id:string;barcode:string;kind:string;status:string;version:number;nextUnloadWarehouseId:string}[]>`SELECT id,barcode,kind,status,version,"nextUnloadWarehouseId" FROM "PackedLoad" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "originWarehouseId"=${q.warehouseId}::uuid AND "nextUnloadWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND (${q.after??null}::uuid IS NULL OR id>${q.after??null}::uuid) AND (${q.status??null}::text IS NULL OR status=${q.status??null}) ORDER BY id LIMIT ${q.limit+1}`;
 return{items:rows.slice(0,q.limit),nextCursor:rows.length>q.limit?rows[q.limit-1].id:null};
}
export async function handlingLoadDetail(tx:HandlingTx,actor:OrderActor,raw:unknown){
 const q=z.object({loadId:uuid,after:uuid.optional(),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict().parse(raw),a=await requireHandlingActor(tx,actor,'warehouse.container.read'),load=await packedLoad(tx,a,q.loadId);
 const members=load.revisionId?await tx.$queryRaw<{id:string;orderId:string;parcelId:string;routeBasis:unknown;parcelCode:string}[]>`SELECT r."memberId" AS id,r."orderId",r."parcelId",r."routeBasis",p."parcelCode" FROM "PackedLoadRevisionParcel" r JOIN "Parcel" p ON p.id=r."parcelId" AND p."orderId"=r."orderId" WHERE r."revisionId"=${load.revisionId}::uuid AND r."tenantId"=${a.tenantId}::uuid AND r."companyId"=${a.companyId}::uuid ORDER BY r."parcelId" LIMIT 251`:await packedMembers(tx,a,load.id);
 const details=members.length?await tx.$queryRaw<{parcelId:string;weightKg:number|null;finalWarehouseId:string|null;finalWarehouseName:string|null}[]>`SELECT p.id AS "parcelId",p."weightKg",w.id AS "finalWarehouseId",w.name AS "finalWarehouseName" FROM "Parcel" p JOIN "Order" o ON o.id=p."orderId" LEFT JOIN "WarehouseConnectionRevision" edge ON edge.id=NULLIF((SELECT m."routeBasis"->'selectedRevisionIds'->>-1 FROM "PackedLoadMember" m WHERE m.id=ANY(${members.map(m=>m.id)}::uuid[]) AND m."parcelId"=p.id AND m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid LIMIT 1),'')::uuid AND edge."tenantId"=o."tenantId" AND edge."companyId"=o."ownerOrgId" AND edge."fromWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND edge."toWarehouseId"=ANY(${a.warehouseIds}::uuid[]) LEFT JOIN "Warehouse" w ON w.id=edge."toWarehouseId" AND w."tenantId"=o."tenantId" AND w.id=ANY(${a.warehouseIds}::uuid[]) WHERE p.id=ANY(${members.map(m=>m.parcelId)}::uuid[]) AND o."tenantId"=${a.tenantId}::uuid AND o."ownerOrgId"=${a.companyId}::uuid`:[];
 const finalDestinations=[...new Set(details.flatMap(d=>d.finalWarehouseId?[d.finalWarehouseId]:[]))].map(id=>({id,name:details.find(d=>d.finalWarehouseId===id)!.finalWarehouseName!}));
 const page=members.filter(m=>!q.after||m.parcelId>q.after).slice(0,q.limit+1),revision=load.revisionId?(await tx.$queryRaw<{id:string;manifestHash:string;parcelCount:number;closureMethod:string;sealNumber:string|null;createdAt:Date}[]>`SELECT id,"manifestHash","parcelCount","closureMethod","sealNumber","createdAt" FROM "PackedLoadRevision" WHERE id=${load.revisionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0]:null;
 const holdings=members.length?await tx.$queryRaw<{warehouseId:string|null;holderMembershipId:string|null;name:string|null}[]>`SELECT CASE WHEN ps."parcelId" IS NOT NULL THEN ps."warehouseId" WHEN o.status='at_warehouse' THEN o."currentWarehouseId" END AS "warehouseId",ps."holderMembershipId",w.name FROM "Parcel" p JOIN "Order" o ON o.id=p."orderId" LEFT JOIN LATERAL(SELECT id FROM "WarehouseReceiptSession" s WHERE s."orderId"=o.id AND s."tenantId"=o."tenantId" AND s."companyId"=o."ownerOrgId" ORDER BY s."createdAt" DESC,s.id DESC LIMIT 1) s ON true LEFT JOIN "WarehouseParcelState" ps ON ps."sessionId"=s.id AND ps."parcelId"=p.id LEFT JOIN "Warehouse" w ON w.id=CASE WHEN ps."parcelId" IS NOT NULL THEN ps."warehouseId" WHEN o.status='at_warehouse' THEN o."currentWarehouseId" END AND w."tenantId"=o."tenantId" AND w.id=ANY(${a.warehouseIds}::uuid[]) WHERE o."tenantId"=${a.tenantId}::uuid AND o."ownerOrgId"=${a.companyId}::uuid AND p.id=ANY(${members.map(m=>m.parcelId)}::uuid[])`:[];
 if(holdings.some(h=>h.warehouseId&&h.holderMembershipId))throw orderError('Canonical parcel custody requires reconciliation before showing a container summary',409);
 const known=holdings.filter(h=>h.warehouseId&&h.name),warehouses=[...new Set(known.map(h=>h.warehouseId!))].map(id=>({id,name:known.find(h=>h.warehouseId===id)!.name!,parcels:known.filter(h=>h.warehouseId===id).length}));
 const custody={warehouses,withRecordedDriver:holdings.filter(h=>h.holderMembershipId).length,unconfirmed:members.length-known.length-holdings.filter(h=>h.holderMembershipId).length};
 return{load,revision,custody,finalDestinations,unavailableFinalDestinations:details.filter(d=>!d.finalWarehouseId).length,totals:{parcels:members.length,orders:new Set(members.map(m=>m.orderId)).size,knownWeightKg:details.reduce((n,d)=>n+(d.weightKg??0),0),missingWeights:details.filter(d=>d.weightKg===null).length},items:page.slice(0,q.limit).map(m=>({id:m.id,parcelId:m.parcelId,orderId:m.orderId,parcelCode:m.parcelCode,weightKg:details.find(d=>d.parcelId===m.parcelId)?.weightKg??null})),nextCursor:page.length>q.limit?page[q.limit-1].parcelId:null};
}
export async function handlingOperation(tx:HandlingTx,actor:OrderActor,raw:unknown){
 const q=z.object({operationId:uuid}).strict().parse(raw),a=await requireHandlingActor(tx,actor,'warehouse.container.read');
 const rows=await tx.$queryRaw<{result:Record<string,unknown>}[]>`SELECT result FROM "HandlingOperation" WHERE id=${q.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid`;
 const r=rows[0]?.result;if(!r)return{result:null};if(typeof r.loadId==='string')await packedLoad(tx,a,r.loadId);else throw orderError('Use the scoped planning receipt for this operation',403);
 return{result:r};
}

/** Reuse the existing label renderer dependency. The barcode contains only the
 * unique packed-load identity, never customer contacts or a public file URL. */
export async function handlingLoadLabel(tx:HandlingTx,actor:OrderActor,raw:unknown){
 const q=z.object({loadId:uuid,warehouseId:uuid.optional()}).strict().parse(raw),a=await requireHandlingActor(tx,actor,'warehouse.container.read');if(q.warehouseId)await receivedContainer(tx,actor,{loadId:q.loadId,warehouseId:q.warehouseId});const load=q.warehouseId?await onwardLoad(tx,a,q.loadId):await packedLoad(tx,a,q.loadId);
 if(!/^CPLOAD-[A-F0-9-]{36}$/.test(load.barcode))throw orderError('Load identification requires reconciliation',409);
 const barcode=require('bwip-js') as {toSVG:(options:Record<string,unknown>)=>string};
 return{barcode:load.barcode,kind:load.kind,status:load.status,svg:barcode.toSVG({bcid:'code128',text:load.barcode,scale:2,height:16,includetext:true,textxalign:'center',paddingwidth:12,paddingheight:6}),notice:'Scan this unique packed-load barcode. The reusable asset barcode is a different identity.'};
}
