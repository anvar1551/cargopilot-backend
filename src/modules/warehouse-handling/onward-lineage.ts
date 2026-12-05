import type {OrderActor} from '../orders-core/shared';
import type {HandlingTx} from './operations';
import {onwardInstalled} from './onward-context';
/** New packing cites an actual prior removal, never a guessed old membership. */
export async function appendPackingLineage(tx:HandlingTx,a:OrderActor,input:{memberId:string;loadId:string;parcelId:string;orderId:string;operationId:string;warehouseId:string}){
 if(!await onwardInstalled(tx))return;
 const source=(await tx.$queryRaw<{openingId:string;revisionId:string;observationId:string}[]>`
 SELECT o.id AS "openingId",o."revisionId",f.id AS "observationId" FROM "PackedLoadOpening" o
 JOIN "PackedLoadOpeningObservation" f ON f."openingId"=o.id AND f."tenantId"=o."tenantId" AND f."companyId"=o."companyId" AND f."parcelId"=${input.parcelId}::uuid AND f."orderId"=${input.orderId}::uuid AND f.found AND f.placement='removed-at-receiving-area'
 JOIN "PackedLoadRevisionParcel" r ON r."revisionId"=o."revisionId" AND r."tenantId"=o."tenantId" AND r."companyId"=o."companyId" AND r."parcelId"=f."parcelId" AND r."orderId"=f."orderId"
 JOIN "PackedLoadMember" m ON m.id=r."memberId" AND m."tenantId"=r."tenantId" AND m."companyId"=r."companyId" AND m."removedAt" IS NOT NULL AND m."removedOperationId"=f."operationId"
 WHERE o."tenantId"=${a.tenantId}::uuid AND o."companyId"=${a.companyId}::uuid AND o."warehouseId"=${input.warehouseId}::uuid ORDER BY f."createdAt" DESC,f.id DESC LIMIT 1`)[0];
 if(!source)return;
 await tx.$executeRaw`INSERT INTO "PackedLoadParcelLineage"("memberId","tenantId","companyId","sourceOpeningId","sourceRevisionId","sourceObservationId","targetLoadId","orderId","parcelId","operationId") VALUES(${input.memberId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${source.openingId}::uuid,${source.revisionId}::uuid,${source.observationId}::uuid,${input.loadId}::uuid,${input.orderId}::uuid,${input.parcelId}::uuid,${input.operationId}::uuid)`;
}
