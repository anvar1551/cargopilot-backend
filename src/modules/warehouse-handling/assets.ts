import {z} from "zod";
import {uuid} from "../orders-core/receiving/policy";
import {orderError,type OrderActor} from "../orders-core/shared";
import {requireHandlingActor,handlingWarehouseScope} from "./access";
import {handlingOriginal,handlingReceipt,type HandlingTx} from "./operations";
export async function handlingAssets(tx:HandlingTx,actor:OrderActor,raw:unknown){
 const q=z.object({warehouseId:uuid,after:uuid.optional(),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict().parse(raw),a=await requireHandlingActor(tx,actor,'warehouse.container.read');handlingWarehouseScope(a,[q.warehouseId]);
 const items=await tx.$queryRaw<{id:string;barcode:string;kind:string;label:string;active:boolean;version:number;inUse:boolean}[]>`SELECT a.id,a.barcode,a.kind,a.label,a.active,a.version,EXISTS(SELECT 1 FROM "PackedLoad" l WHERE l."assetId"=a.id AND l."tenantId"=a."tenantId" AND l."companyId"=a."companyId" AND l."assetReleasedAt" IS NULL) AS "inUse" FROM "HandlingAsset" a WHERE a."tenantId"=${a.tenantId}::uuid AND a."companyId"=${a.companyId}::uuid AND a."managingWarehouseId"=${q.warehouseId}::uuid AND (${q.after??null}::uuid IS NULL OR a.id>${q.after??null}::uuid) ORDER BY a.id LIMIT ${q.limit+1}`;
 return{items:items.slice(0,q.limit),nextCursor:items.length>q.limit?items[q.limit-1].id:null,notice:'Reusable reference only. Managing warehouse is an access scope, not live asset tracking or cargo custody.'};
}
export async function saveHandlingAsset(tx:HandlingTx,actor:OrderActor,raw:unknown){
 const v=z.object({operationId:uuid,assetId:uuid,expectedVersion:z.number().int().min(0),create:z.boolean(),warehouseId:uuid,kind:z.enum(['bag','cage','pallet']),label:z.string().trim().min(1).max(160),active:z.boolean()}).strict().parse(raw),a=await requireHandlingActor(tx,actor,'warehouse.container.asset.manage');handlingWarehouseScope(a,[v.warehouseId]);
 if(!await tx.warehouse.findFirst({where:{id:v.warehouseId,tenantId:a.tenantId!,type:'warehouse'},select:{id:true}}))throw orderError('Owned managing warehouse required',403);
 const prior=await handlingOriginal(tx,a,'asset',v);if(prior.result)return prior.result;
 const barcode='CPASSET-'+v.assetId.toUpperCase();
 if(v.create){if(v.expectedVersion!==0)throw orderError('New asset starts at version zero',409);await tx.$executeRaw`INSERT INTO "HandlingAsset"(id,"tenantId","companyId","managingWarehouseId",barcode,kind,label,active) VALUES(${v.assetId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${v.warehouseId}::uuid,${barcode},${v.kind},${v.label},${v.active})`;}
 else{
  const rows=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "HandlingAsset" WHERE id=${v.assetId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "managingWarehouseId"=${v.warehouseId}::uuid AND version=${v.expectedVersion} AND kind=${v.kind} FOR UPDATE`;
  if(!rows.length)throw orderError('Asset changed or is unavailable in your current scope',409);
  if(!v.active&&(await tx.$queryRaw<{id:string}[]>`SELECT id FROM "PackedLoad" WHERE "assetId"=${v.assetId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "assetReleasedAt" IS NULL LIMIT 1`).length)throw orderError('Resolve active or missing load use before retiring this asset',409);
  await tx.$executeRaw`UPDATE "HandlingAsset" SET label=${v.label},active=${v.active},version=version+1 WHERE id=${v.assetId}::uuid`;
 }
 return handlingReceipt(tx,a,'asset',v,prior.hash,{assetId:v.assetId,barcode,version:v.create?0:v.expectedVersion+1});
}
