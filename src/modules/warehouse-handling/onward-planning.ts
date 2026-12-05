import type {Prisma} from '@prisma/client';
import type {OrderActor} from '../orders-core/shared';
import {onwardInstalled,onwardLoad} from './onward-context';
export async function transitionTripMovements(tx:Prisma.TransactionClient,a:OrderActor,tripId:string,to:'published'|'cancelled'|'received'){
 if(!await onwardInstalled(tx))return;
 const rows=await tx.$queryRaw<{id:string;loadId:string}[]>`SELECT id,"loadId" FROM "PackedLoadMovement" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND status IN ('draft','published') ORDER BY "loadId"`;
 for(const m of rows){await onwardLoad(tx,a,m.loadId,true);await tx.$queryRaw`SELECT id FROM "PackedLoadMovement" WHERE id=${m.id}::uuid FOR UPDATE`;
  if(to==='received'){
   const complete=(await tx.$queryRaw<{ok:boolean}[]>`SELECT NOT EXISTS(SELECT 1 FROM "PackedLoadRevisionParcel" p JOIN "PackedLoadMovement" v ON v."revisionId"=p."revisionId" AND v."tenantId"=p."tenantId" AND v."companyId"=p."companyId" WHERE v.id=${m.id}::uuid AND NOT EXISTS(SELECT 1 FROM "LinehaulManifestParcel" x WHERE x."tripId"=v."tripId" AND x."parcelId"=p."parcelId" AND x."orderId"=p."orderId" AND x."tenantId"=p."tenantId" AND x."companyId"=p."companyId" AND x."unloadedOperationId" IS NOT NULL AND x."removedAt" IS NULL)) AS ok`)[0]?.ok;
   if(!complete)continue;
  }
  await tx.$executeRaw`UPDATE "PackedLoadMovement" SET status=${to},version=version+1 WHERE id=${m.id}::uuid AND status=${to==='published'?'draft':'published'}`;
 }
}
