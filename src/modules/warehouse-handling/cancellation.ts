import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {uuid,canonicalHash} from '../orders-core/receiving/policy';
import {orderError,type OrderActor} from '../orders-core/shared';
import {loadTrip,tripManifest} from '../linehaul-core/service';
import {mutateTripCargoInTransaction} from '../linehaul-core/custody';
import {preparation,preparationContext} from './batch';
import {handlingOriginal,handlingReceipt,type HandlingTx} from './operations';
/** Cancellation is a separately reviewed offering-holder action. It neither
 * cancels acceptance nor releases allocations, incidents, manifests or assets. */
async function cancellationState(tx:HandlingTx,requested:OrderActor,id:string){
 const c=await preparation(tx,requested,id);if(c.p.status!=='completed'||!['offer-load','offer-unload'].includes(c.p.kind))throw orderError('A confirmed original offering preparation is required',409);
 const receipts=await tx.$queryRaw<{offerId:string}[]>`SELECT DISTINCT op.result->>'offerId' AS "offerId" FROM "HandlingBatchReview" r JOIN "HandlingExecutionUnit" u ON u."reviewId"=r.id AND u."tenantId"=r."tenantId" AND u."companyId"=r."companyId" CROSS JOIN LATERAL jsonb_array_elements(u.intent->'children') child JOIN "WarehouseOperation" op ON op."operationId"=(child->>'operationId')::uuid AND op."tenantId"=u."tenantId" AND op."companyId"=u."companyId" AND op."actorMembershipId"=u."actorMembershipId" WHERE r."preparationId"=${id}::uuid AND r."tenantId"=${c.a.tenantId}::uuid AND r."companyId"=${c.a.companyId}::uuid AND op.kind=${c.p.kind} AND op.result->>'offerId' IS NOT NULL`;
 const members=await tx.$queryRaw<{parcelId:string}[]>`SELECT "parcelId" FROM "HandlingPreparationParcel" WHERE "preparationId"=${id}::uuid AND "removedAt" IS NULL`;
 const all=(await tripManifest(tx,c.a,c.p.tripId)).filter(e=>members.some(m=>m.parcelId===e.parcelId)),pending=all.filter(e=>receipts.some(r=>r.offerId===e.pendingOfferId));
 const basis={contract:'handling-offer-cancellation.v1',preparationId:id,version:c.p.version,tripId:c.p.tripId,stopId:c.p.stopId,tripVersion:c.trip.version,kind:c.p.kind,originalOffers:receipts.map(r=>r.offerId).sort(),all};
 return{...c,all,pending,basis,basisHash:canonicalHash(basis)};
}
export async function reviewOfferCancellation(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const v=z.object({operationId:uuid,preparationId:uuid,expectedVersion:z.number().int().min(0),reason:z.string().trim().min(10).max(500)}).strict().parse(raw),s=await cancellationState(tx,requested,v.preparationId),prior=await handlingOriginal(tx,s.a,'batch-cancel-review',v);if(prior.result)return prior.result;
 await preparationContext(tx,requested,s.p,true);if(s.p.version!==v.expectedVersion||!s.pending.length)throw orderError('No unchanged outstanding original offers remain to cancel; inspect the exact outcomes',409);
 const reviewId=randomUUID();await tx.$executeRaw`INSERT INTO "HandlingBatchReview"(id,"tenantId","companyId","preparationId","preparationVersion","actorMembershipId","basisHash",basis,"operationId") VALUES(${reviewId}::uuid,${s.a.tenantId}::uuid,${s.a.companyId}::uuid,${s.p.id}::uuid,${s.p.version},${s.a.companyMembershipId}::uuid,${s.basisHash},${JSON.stringify({...s.basis,reason:v.reason})}::jsonb,${v.operationId}::uuid)`;
 return handlingReceipt(tx,s.a,'batch-cancel-review',v,prior.hash,{preparationId:s.p.id,tripId:s.p.tripId,reviewId,basisHash:s.basisHash,outstandingParcels:s.pending.length,notInRemainder:s.all.length-s.pending.length,custodyChanged:false});
}
export async function confirmOfferCancellation(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const v=z.object({operationId:uuid,reviewId:uuid,basisHash:z.string().regex(/^[a-f0-9]{64}$/),confirmedCancellation:z.literal(true)}).strict().parse(raw);
 if(!requested.tenantId||!requested.companyId||!requested.companyMembershipId)throw orderError('Current membership required',403);
 const head=(await tx.$queryRaw<{preparationId:string;basisHash:string;basis:{contract?:string}}[]>`SELECT "preparationId","basisHash",basis FROM "HandlingBatchReview" WHERE id=${v.reviewId}::uuid AND "tenantId"=${requested.tenantId}::uuid AND "companyId"=${requested.companyId}::uuid AND "actorMembershipId"=${requested.companyMembershipId}::uuid`)[0];if(head?.basis.contract!=='handling-offer-cancellation.v1')throw orderError('Exact reviewed cancellation required',404);
 const hint=await cancellationState(tx,requested,head.preparationId),prior=await handlingOriginal(tx,hint.a,'batch-cancel-confirm',v);if(prior.result)return prior.result;
 for(const orderId of [...new Set(hint.all.map(e=>e.orderId))].sort())await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${orderId}::uuid AND "tenantId"=${hint.a.tenantId}::uuid AND "ownerOrgId"=${hint.a.companyId}::uuid FOR UPDATE`;
 await loadTrip(tx,hint.a,hint.p.tripId,true);await preparation(tx,requested,hint.p.id,true);const s=await cancellationState(tx,requested,hint.p.id);await preparationContext(tx,requested,s.p,true);
 if(!s.pending.length||s.basisHash!==v.basisHash||head.basisHash!==v.basisHash)throw orderError('Acceptance or outstanding offers changed; explicitly review the remainder again',409);
 const groups=new Map<string,typeof s.pending>();for(const e of s.pending){const key=e.orderId+':'+e.pendingOfferId;(groups.get(key)??(groups.set(key,[]),groups.get(key)!)).push(e);}const offsets=new Map<string,number>();
 const children=[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([,entries])=>{const e=entries[0],offset=offsets.get(e.orderId)??0;offsets.set(e.orderId,offset+1);return{operationId:randomUUID(),kind:'cancel',orderId:e.orderId,parcelIds:entries.map(e=>e.parcelId).sort(),offerId:e.pendingOfferId!,expectedVersion:e.sessionVersion+offset};});
 const intent={contract:'handling-offer-cancellation.v1',tripId:s.p.tripId,stopId:s.p.stopId,children},result={preparationId:s.p.id,tripId:s.p.tripId,state:'cancelled-offer-remainder',parcels:s.pending.length,notInRemainder:s.all.length-s.pending.length,custodyChanged:false,reservationsReleased:false};
 await tx.$executeRaw`INSERT INTO "HandlingExecutionUnit"(id,"tenantId","companyId","reviewId",ordinal,"actorMembershipId","confirmationOperationId","intentHash",intent,result) VALUES(${v.reviewId}::uuid,${s.a.tenantId}::uuid,${s.a.companyId}::uuid,${v.reviewId}::uuid,0,${s.a.companyMembershipId}::uuid,${v.operationId}::uuid,${canonicalHash(intent)},${JSON.stringify(intent)}::jsonb,${JSON.stringify(result)}::jsonb)`;
 for(const child of children)await mutateTripCargoInTransaction(tx,requested,s.p.tripId,s.p.stopId,child.orderId,'cancel',{operationId:child.operationId,expectedVersion:child.expectedVersion,expectedTripVersion:s.trip.version,parcelIds:child.parcelIds,offerId:child.offerId});
 return handlingReceipt(tx,s.a,'batch-cancel-confirm',v,prior.hash,result);
}
