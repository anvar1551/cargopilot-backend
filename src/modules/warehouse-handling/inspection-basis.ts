
import {z} from 'zod';
import {uuid} from '../orders-core/receiving/policy';
import {type OrderActor} from '../orders-core/shared';
import {requireHandlingActor,handlingWarehouseScope} from './access';
import type {HandlingTx} from './operations';
export const findingSchema=z.object({observationId:uuid,parcelId:uuid,orderId:uuid,found:z.boolean(),damaged:z.boolean(),placement:z.enum(['inside-load','removed-at-receiving-area','not-found']),notes:z.string().max(500),evidenceIds:z.array(uuid).max(5)}).strict();
export type InspectionFinding=z.infer<typeof findingSchema>;
export async function inspectionBasis(tx:HandlingTx,a:OrderActor,preparationId:string,scanId:string,warehouseId:string){
 const rows=await tx.$queryRaw<{id:string;findings:unknown;createdAt:Date;basisHash:string;version:number}[]>`SELECT r.id,r.findings,r."createdAt",r."basisHash",r.version FROM "HandlingInspection" i JOIN "HandlingInspectionReview" r ON r."inspectionId"=i.id AND r.version=i.version AND r."tenantId"=i."tenantId" AND r."companyId"=i."companyId" WHERE i."preparationId"=${preparationId}::uuid AND i."scanId"=${scanId}::uuid AND i."tenantId"=${a.tenantId}::uuid AND i."companyId"=${a.companyId}::uuid AND i."actorMembershipId"=${a.companyMembershipId}::uuid ORDER BY r.version DESC LIMIT 1`;
 if(!rows[0])return null;
 let authorized=true;try{const current=await requireHandlingActor(tx,a,'warehouse.container.inspect');handlingWarehouseScope(current,[warehouseId]);}catch(e){if((e as {statusCode?:number}).statusCode===403)authorized=false;else throw e;}
 return {...rows[0],authorized,fresh:Date.now()-rows[0].createdAt.getTime()<=300000,findings:z.array(findingSchema).min(1).max(250).parse(rows[0].findings)};
}
