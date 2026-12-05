import {randomUUID} from "crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {orderError,type OrderActor} from "../orders-core/shared";
import {requireTenantBoundOrderCompanyAuthority} from "../orders-core/domain/company-authority";
import {connectionActor,connectionEndpoints,type ConnectionActor} from "./access";
import {connectionHash,saveConnectionSchema,reviewConnectionSchema,publishConnectionSchema,type ConnectionDraft} from "./contracts";
type Tx=Prisma.TransactionClient;
export async function lockConnectionCatalog(tx:Tx,a:{tenantId:string;companyId:string},create=false){
 await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`warehouse-network:${a.tenantId}:${a.companyId}`},0))::text`;
 if(create)await tx.$executeRaw`INSERT INTO "WarehouseConnectionCatalog"("tenantId","companyId") VALUES(${a.tenantId}::uuid,${a.companyId}::uuid) ON CONFLICT DO NOTHING`;
 return(await tx.$queryRaw<{generation:number}[]>`SELECT generation FROM "WarehouseConnectionCatalog" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`)[0]?.generation??0;
}
async function receipt(tx:Tx,a:ConnectionActor,id:string,kind:string,hash:string){
 await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`warehouse-connection-operation:${id}`},0))::text`;
 const r=(await tx.$queryRaw<{tenantId:string;companyId:string;actorMembershipId:string;kind:string;intentHash:string;result:unknown}[]>`SELECT "tenantId","companyId","actorMembershipId",kind,"intentHash",result FROM "WarehouseConnectionOperation" WHERE id=${id}::uuid`)[0];
 if(!r)return null;if(r.tenantId!==a.tenantId||r.companyId!==a.companyId||r.actorMembershipId!==a.membershipId||r.kind!==kind||r.intentHash!==hash)throw orderError("Original connection request has different content or context",409);await authorizeConnectionReceipt(tx,a,r.result);return{result:r.result,replayed:true};
}
export async function authorizeConnectionReceipt(tx:Tx,a:ConnectionActor,result:unknown){
 const value=result as {connectionId?:string;revisionId?:string;candidate?:ConnectionDraft},id=value.connectionId??value.candidate?.connectionId;if(!id)throw orderError("Connection receipt unavailable",404);await connectionDraft(tx,a,id);
 if(value.candidate)await connectionEndpoints(tx,a,[value.candidate.fromWarehouseId,value.candidate.toWarehouseId]);
 if(value.revisionId){const revision=(await tx.$queryRaw<{fromWarehouseId:string;toWarehouseId:string}[]>`SELECT "fromWarehouseId","toWarehouseId" FROM "WarehouseConnectionRevision" WHERE id=${value.revisionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0];if(!revision)throw orderError("Connection receipt unavailable",404);await connectionEndpoints(tx,a,[revision.fromWarehouseId,revision.toWarehouseId]);}
}
async function record(tx:Tx,a:ConnectionActor,id:string,connectionId:string,kind:string,hash:string,result:object){
 await tx.$executeRaw`INSERT INTO "WarehouseConnectionOperation"(id,"tenantId","companyId","actorMembershipId",kind,"intentHash",result) VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.membershipId}::uuid,${kind},${hash},${JSON.stringify(result)}::jsonb)`;
 await tx.$executeRaw`INSERT INTO "WarehouseConnectionEvent"(id,"tenantId","companyId","connectionId","operationId","actorMembershipId",kind,content) VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${connectionId}::uuid,${id}::uuid,${a.membershipId}::uuid,${kind},${JSON.stringify(result)}::jsonb)`;
 return{result,replayed:false};
}
export async function connectionDraft(tx:Tx,a:ConnectionActor,id:string){
 const d=(await tx.$queryRaw<ConnectionDraft[]>`SELECT "connectionId",version,"baseRevisionId",action,"fromWarehouseId","toWarehouseId","serviceTypes","transportMode",reason FROM "WarehouseConnectionDraft" WHERE "connectionId"=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0];
 if(!d)throw orderError("Connection unavailable",404);await connectionEndpoints(tx,a,[d.fromWarehouseId,d.toWarehouseId]);
 const active=(await tx.$queryRaw<{fromWarehouseId:string;toWarehouseId:string}[]>`SELECT r."fromWarehouseId",r."toWarehouseId" FROM "WarehouseConnection" c JOIN "WarehouseConnectionRevision" r ON r.id=c."activeRevisionId" WHERE c.id=${id}::uuid AND c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid`)[0];
 if(active)await connectionEndpoints(tx,a,[active.fromWarehouseId,active.toWarehouseId]);return d;
}
async function validate(tx:Tx,a:ConnectionActor,d:ConnectionDraft){
 await connectionEndpoints(tx,a,[d.fromWarehouseId,d.toWarehouseId]);const head=(await tx.$queryRaw<{activeRevisionId:string|null;action:string|null}[]>`SELECT c."activeRevisionId",r.action FROM "WarehouseConnection" c LEFT JOIN "WarehouseConnectionRevision" r ON r.id=c."activeRevisionId" WHERE c.id=${d.connectionId}::uuid AND c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid`)[0];
 if(!head||head.activeRevisionId!==d.baseRevisionId)throw orderError("Published connection changed; reload and review",409);
 if(d.action==="retire"&&head.action!=="publish")throw orderError("Only active connections can be retired",409);
 if(d.action==="publish"){
 const conflict=await tx.$queryRaw<{id:string}[]>`SELECT c.id FROM "WarehouseConnection" c JOIN "WarehouseConnectionRevision" r ON r.id=c."activeRevisionId" AND r."tenantId"=c."tenantId" AND r."companyId"=c."companyId" AND r."connectionId"=c.id WHERE c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid AND c.id<>${d.connectionId}::uuid AND r.action='publish' AND r."fromWarehouseId"=${d.fromWarehouseId}::uuid AND r."toWarehouseId"=${d.toWarehouseId}::uuid AND r."transportMode"=${d.transportMode}::"TransportMode" AND r."serviceTypes"&&${d.serviceTypes}::text[] LIMIT 1`;
 if(conflict.length)throw orderError("An effective connection already covers these directed endpoints and services",409);
 }
}
async function impact(tx:Tx,a:ConnectionActor,d:ConnectionDraft){
 // Counts only: connection authority never grants shipment identities/details.
 const rows=await tx.$queryRaw<{draftSelections:number;publishedTripsRetained:number}[]>`SELECT count(DISTINCT s.id) FILTER(WHERE t.status='draft' AND t.version=s."tripVersion")::int AS "draftSelections",count(DISTINCT t.id) FILTER(WHERE t.status<>'draft')::int AS "publishedTripsRetained" FROM "LinehaulRouteSelection" s JOIN "LinehaulTrip" t ON t.id=s."tripId" AND t."tenantId"=s."tenantId" AND t."companyId"=s."companyId" JOIN "LinehaulRouteSelectionEdge" e ON e."selectionId"=s.id AND e."tenantId"=s."tenantId" AND e."companyId"=s."companyId" JOIN "WarehouseConnectionRevision" r ON r.id=e."revisionId" AND r."tenantId"=s."tenantId" AND r."companyId"=s."companyId" WHERE s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid AND r."connectionId"=${d.connectionId}::uuid`;
 return{...rows[0],automaticReassignment:false,notice:"Unpublished selections must be checked again. Published manifests, custody and cargo holds are unchanged."};
}
export async function saveConnection(tx:Tx,actor:OrderActor,raw:unknown){
 const a=await connectionActor(tx,actor,"warehouseConnection.edit"),v=saveConnectionSchema.parse(raw),normalized={...v,serviceTypes:[...v.serviceTypes].sort()},hash=connectionHash("save",normalized),old=await receipt(tx,a,v.operationId,"save",hash);if(old)return old;
 await connectionEndpoints(tx,a,[v.fromWarehouseId,v.toWarehouseId]);await lockConnectionCatalog(tx,a,true);
 const head=(await tx.$queryRaw<{activeRevisionId:string|null}[]>`SELECT "activeRevisionId" FROM "WarehouseConnection" WHERE id=${v.connectionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`)[0];
 if(!head){if(v.expectedVersion!==0||v.baseRevisionId!==null||v.action!=="publish")throw orderError("New connection draft context changed",409);const capacity=(await tx.$queryRaw<{count:number}[]>`SELECT count(*)::int AS count FROM "WarehouseConnection" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0].count;if(capacity>=2000)throw orderError("Initial supported limit: 2,000 connection records per company",422);await tx.$executeRaw`INSERT INTO "WarehouseConnection"(id,"tenantId","companyId") VALUES(${v.connectionId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid)`;
 }else{const d=await connectionDraft(tx,a,v.connectionId);if(d.version!==v.expectedVersion||head.activeRevisionId!==v.baseRevisionId)throw orderError("Connection draft or publication changed; reload",409);}
 const version=v.expectedVersion+1;
 await tx.$executeRaw`INSERT INTO "WarehouseConnectionDraft"("connectionId","tenantId","companyId",version,"baseRevisionId",action,"fromWarehouseId","toWarehouseId","serviceTypes","transportMode",reason,"actorMembershipId") VALUES(${v.connectionId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${version},${v.baseRevisionId}::uuid,${v.action},${v.fromWarehouseId}::uuid,${v.toWarehouseId}::uuid,${normalized.serviceTypes}::text[],${v.transportMode}::"TransportMode",${v.reason},${a.membershipId}::uuid) ON CONFLICT("connectionId") DO UPDATE SET version=EXCLUDED.version,"baseRevisionId"=EXCLUDED."baseRevisionId",action=EXCLUDED.action,"fromWarehouseId"=EXCLUDED."fromWarehouseId","toWarehouseId"=EXCLUDED."toWarehouseId","serviceTypes"=EXCLUDED."serviceTypes","transportMode"=EXCLUDED."transportMode",reason=EXCLUDED.reason,"actorMembershipId"=EXCLUDED."actorMembershipId","updatedAt"=clock_timestamp()`;
 return record(tx,a,v.operationId,v.connectionId,"save",hash,{connectionId:v.connectionId,version});
}
export async function reviewConnection(tx:Tx,actor:OrderActor,raw:unknown){
 const a=await connectionActor(tx,actor,"warehouseConnection.read");try{await requireTenantBoundOrderCompanyAuthority(tx,actor,"warehouseConnection.edit");}catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;await requireTenantBoundOrderCompanyAuthority(tx,actor,"warehouseConnection.publish");}
 const v=reviewConnectionSchema.parse(raw),hash=connectionHash("review",v),old=await receipt(tx,a,v.operationId,"review",hash);if(old)return old;
 const generation=await lockConnectionCatalog(tx,a),d=await connectionDraft(tx,a,v.connectionId);if(d.version!==v.expectedVersion)throw orderError("Connection draft changed; review again",409);await validate(tx,a,d);
 const summary=await impact(tx,a,d),basisHash=connectionHash("review-basis",{d,generation,summary}),id=randomUUID();
 await tx.$executeRaw`INSERT INTO "WarehouseConnectionReview"(id,"tenantId","companyId","connectionId","draftVersion",generation,"baseRevisionId",candidate,"basisHash",summary,"actorMembershipId","operationId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${d.connectionId}::uuid,${d.version},${generation},${d.baseRevisionId}::uuid,${JSON.stringify(d)}::jsonb,${basisHash},${JSON.stringify(summary)}::jsonb,${a.membershipId}::uuid,${v.operationId}::uuid)`;
 return record(tx,a,v.operationId,d.connectionId,"review",hash,{id,basisHash,candidate:d,summary});
}
export async function publishConnection(tx:Tx,actor:OrderActor,raw:unknown){
 const a=await connectionActor(tx,actor,"warehouseConnection.publish"),v=publishConnectionSchema.parse(raw),hash=connectionHash("publish",v),old=await receipt(tx,a,v.operationId,"publish",hash);if(old)return old;
 const generation=await lockConnectionCatalog(tx,a),review=(await tx.$queryRaw<{connectionId:string;draftVersion:number;generation:number;basisHash:string}[]>`SELECT "connectionId","draftVersion",generation,"basisHash" FROM "WarehouseConnectionReview" WHERE id=${v.reviewId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0];
 if(!review||review.basisHash!==v.basisHash||review.generation!==generation)throw orderError("Connection review is stale or unavailable; review again",409);
 const d=await connectionDraft(tx,a,review.connectionId);if(d.version!==review.draftVersion)throw orderError("Draft changed after review",409);await validate(tx,a,d);const summary=await impact(tx,a,d);if(connectionHash("review-basis",{d,generation,summary})!==review.basisHash)throw orderError("Connection impact changed; review again",409);
 const id=randomUUID(),next=generation+1;
 await tx.$executeRaw`INSERT INTO "WarehouseConnectionRevision"(id,"tenantId","companyId","connectionId",generation,action,"fromWarehouseId","toWarehouseId","serviceTypes","transportMode",reason,"reviewId","operationId","actorMembershipId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${d.connectionId}::uuid,${next},${d.action},${d.fromWarehouseId}::uuid,${d.toWarehouseId}::uuid,${d.serviceTypes}::text[],${d.transportMode}::"TransportMode",${d.reason},${v.reviewId}::uuid,${v.operationId}::uuid,${a.membershipId}::uuid)`;
 await tx.$executeRaw`UPDATE "WarehouseConnection" SET "activeRevisionId"=${id}::uuid WHERE id=${d.connectionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 await tx.$executeRaw`UPDATE "WarehouseConnectionCatalog" SET generation=${next},"updatedAt"=clock_timestamp() WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 await tx.$executeRaw`UPDATE "WarehouseConnectionDraft" SET "baseRevisionId"=${id}::uuid,version=version+1,"updatedAt"=clock_timestamp() WHERE "connectionId"=${d.connectionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 return record(tx,a,v.operationId,d.connectionId,"publish",hash,{connectionId:d.connectionId,revisionId:id,action:d.action,version:d.version+1});
}
export const connectionPageSchema=z.object({after:z.uuid().optional(),search:z.string().trim().max(100).optional(),connectionId:z.uuid().optional(),view:z.enum(['all','active','draft','retired']).default('all')}).strict();
