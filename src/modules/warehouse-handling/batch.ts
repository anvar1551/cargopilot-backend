import {tripCustodyBasis} from '../linehaul-core/custody-basis';
import {handoverProjection} from './handover-projection';
import {onwardInstalled,requireOnward,ONWARD_CONTRACT,PHYSICAL_EVIDENCE_MS} from './onward-context';
import {assignedMovement,tripHasOnwardMovement,lockBatchLoads} from './onward-batch';
import {transitionTripMovements} from './onward-planning';
import {randomUUID} from "node:crypto";
import {Prisma} from "@prisma/client";
import {z} from "zod";
import {uuid,canonicalHash} from "../orders-core/receiving/policy";
import {orderError,type OrderActor} from "../orders-core/shared";
import {requireCustodyActor} from "../orders-core/domain/custody-access";
import {requireTripActor,tripWarehouseScope} from "../linehaul-core/access";
import {loadTrip,tripManifest} from "../linehaul-core/service";
import {mutateTripCargoInTransaction} from "../linehaul-core/custody";
import {receivingMutationInTransaction} from "../orders-core/receiving/service";
import {handlingOriginal,handlingReceipt,type HandlingTx} from "./operations";
import {inspectionBasis} from './inspection-basis';
import {scanEligibility} from './scan-eligibility';
import {HANDLING_LIMITS,verifySeal,sealVerificationProblem,SEALED_RECEIPT_DECLARATION,scanTotals,type ScanUnit} from "./policy";
type BatchKind='offer-load'|'accept-load'|'offer-unload'|'receive';
type Preparation={id:string;actorMembershipId:string;tripId:string;stopId:string;kind:BatchKind;version:number;status:string;movementAware?:boolean};
const identity=z.object({operationId:uuid,preparationId:uuid,expectedVersion:z.number().int().min(0),contract:z.literal(ONWARD_CONTRACT).optional()});
const create=identity.extend({tripId:uuid,stopId:uuid,kind:z.enum(['offer-load','accept-load','offer-unload','receive'])}).strict();
const scan=identity.extend({barcode:z.string().trim().min(1).max(120)}).strict();
const remove=identity.extend({scanId:uuid}).strict();
const save=identity.extend({seals:z.array(z.object({scanId:uuid,observedSeal:z.string().trim().max(100).nullable(),condition:z.enum(['intact','broken','mismatched','unsealed'])})).max(250).refine(v=>new Set(v.map(s=>s.scanId)).size===v.length)}).strict();
const review=identity.strict();
export async function preparationContext(tx:HandlingTx,requested:OrderActor,p:Pick<Preparation,'tripId'|'stopId'|'kind'>,execution=false){
 const warehouse=p.kind==='offer-load'||p.kind==='receive',a=await requireTripActor(tx,requested,warehouse?'linehaul.trip.view':'linehaul.trip.progress');
 if(warehouse){if(a.profile!=='linehaul-warehouse.v1')throw orderError('Current scoped warehouse handling membership required',403);await requireCustodyActor(requested,p.kind==='receive'?'shipment.custody.receive':'shipment.custody.dispatch');}
 else if(a.profile!=='linehaul-driver.v1')throw orderError('Exact assigned driver required',403);
 const {trip,stops}=await loadTrip(tx,a,p.tripId),stop=stops.find(s=>s.id===p.stopId);if(!stop)throw orderError('Exact trip stop required',404);tripWarehouseScope(a,[stop.warehouseId]);
 if(execution&&(!['accepted','in_progress'].includes(trip.status)||!stop.arrivedAt||stop.departedAt||stops.find(s=>!s.departedAt)?.id!==stop.id))throw orderError('Arrived current stop required before this handover',409);
 return{a,trip,stop,stops};
}
export async function preparation(tx:HandlingTx,requested:OrderActor,id:string,lock=false){
 if(!requested.tenantId||!requested.companyId||!requested.companyMembershipId)throw orderError('Selected membership required',403);
 const schema=await onwardInstalled(tx);
 const rows=await tx.$queryRaw<Preparation[]>`SELECT id,"actorMembershipId","tripId","stopId",kind,version,status ${schema?Prisma.sql`,"movementAware"`:Prisma.empty} FROM "HandlingPreparation" WHERE id=${uuid.parse(id)}::uuid AND "tenantId"=${requested.tenantId}::uuid AND "companyId"=${requested.companyId}::uuid AND "actorMembershipId"=${requested.companyMembershipId}::uuid ${lock?Prisma.sql`FOR UPDATE`:Prisma.empty}`;
 if(!rows[0])throw orderError('Preparation unavailable in your current context',404);const context=await preparationContext(tx,requested,rows[0]);return{p:rows[0],...context};
}
async function preparedState(tx:HandlingTx,requested:OrderActor,id:string){
 const context=await preparation(tx,requested,id),{p,a}=context,entries=await tripManifest(tx,a,p.tripId);
 const units=await tx.$queryRaw<{id:string;loadRevisionId:string|null;looseParcelId:string|null;barcode:string;loadId:string|null;closureMethod:'serialized-tamper-evident'|'unsealed'|null;sealNumber:string|null;manifestHash:string|null;loadStatus:string|null;currentRevisionId:string|null}[]>`SELECT s.id,s."loadRevisionId",s."looseParcelId",COALESCE(l.barcode,parcel."parcelCode") barcode,l.id AS "loadId",r."closureMethod",r."sealNumber",r."manifestHash",l.status AS "loadStatus",l."revisionId" AS "currentRevisionId" FROM "HandlingPreparationScan" s LEFT JOIN "PackedLoadRevision" r ON r.id=s."loadRevisionId" AND r."tenantId"=s."tenantId" AND r."companyId"=s."companyId" LEFT JOIN "PackedLoad" l ON l.id=r."loadId" AND l."tenantId"=s."tenantId" AND l."companyId"=s."companyId" LEFT JOIN "Parcel" parcel ON parcel.id=s."looseParcelId" AND parcel."orderId"=s."looseOrderId" WHERE s."preparationId"=${p.id}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid AND s."removedAt" IS NULL ORDER BY s.id LIMIT 251`;
 const movementBasis=p.movementAware?await tx.$queryRaw<{scanId:string;movementId:string|null;version:number|null;status:string|null;originWarehouseId:string|null;nextUnloadWarehouseId:string|null}[]>`SELECT s.id AS "scanId",s."movementId",m.version,m.status,m."originWarehouseId",m."nextUnloadWarehouseId" FROM "HandlingPreparationScan" s LEFT JOIN "PackedLoadMovement" m ON m.id=s."movementId" AND m."revisionId"=s."loadRevisionId" AND m."tenantId"=s."tenantId" AND m."companyId"=s."companyId" AND m."tripId"=${p.tripId}::uuid WHERE s."preparationId"=${p.id}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid AND s."removedAt" IS NULL ORDER BY s.id`:[];
 const members=await tx.$queryRaw<{scanId:string;parcelId:string;orderId:string}[]>`SELECT "scanId","parcelId","orderId" FROM "HandlingPreparationParcel" WHERE "preparationId"=${p.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "removedAt" IS NULL ORDER BY "parcelId" LIMIT 251`;
 if(units.length>250||members.length>HANDLING_LIMITS.unitParcels)throw orderError('Current batch exceeds its supported exact-parcel execution bound',409);
 const observations=await tx.$queryRaw<{scanId:string;observedSeal:string|null;condition:string}[]>`SELECT DISTINCT ON("scanId") "scanId","observedSeal",condition FROM "HandlingSealObservation" WHERE "preparationId"=${p.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "scanId","preparationVersion" DESC`;

 const individualChecks=await tx.$queryRaw<{scanId:string;parcelId:string;createdAt:Date}[]>`SELECT DISTINCT ON("scanId","parcelId") "scanId","parcelId","createdAt" FROM "HandlingPreparedMemberCheck" WHERE "preparationId"=${p.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "scanId","parcelId","createdAt" DESC`;
 const issues:{scanId?:string;parcelId?:string;message:string}[]=[],normalized:ScanUnit[]=[],eligibleMembers:typeof members=[],presentMembers:typeof members=[],inspectionRefs:{scanId:string;id:string;version:number;basisHash:string}[]=[];
 const damage=members.length?await tx.$queryRaw<{parcelId:string;revision:number;authorizedRevision:number|null}[]>`SELECT "parcelId",revision,"authorizedRevision" FROM "WarehouseIncident" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "parcelId"=ANY(${members.map(m=>m.parcelId)}::uuid[]) AND kind='damage' AND status='open' ORDER BY id`:[];
 const sealTimes=p.movementAware?await tx.$queryRaw<{scanId:string;createdAt:Date}[]>`SELECT DISTINCT ON("scanId") "scanId","createdAt" FROM "HandlingSealObservation" WHERE "preparationId"=${p.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "scanId","preparationVersion" DESC`:[];
 if(p.status!=='completed')for(const m of movementBasis){if(m.movementId&&(m.status!=='published'||(p.kind==='receive'||p.kind==='offer-unload'?m.nextUnloadWarehouseId:m.originWarehouseId)!==context.stop.warehouseId))issues.push({scanId:m.scanId,message:'Assigned container movement changed. Reconcile the saved trip before handover.'});if(m.movementId&&!sealTimes.some(o=>o.scanId===m.scanId&&Date.now()-o.createdAt.getTime()<PHYSICAL_EVIDENCE_MS))issues.push({scanId:m.scanId,message:'Record a current seal and physical-presence check before this movement handover.'});}
 let missing=0,awaitingDamage=0;
 const canReceive=(id:string)=>!damage.some(d=>d.parcelId===id&&d.authorizedRevision!==d.revision);
 for(const u of units){
  const own=members.filter(m=>m.scanId===u.id),active=own.filter(m=>!entries.find(e=>e.parcelId===m.parcelId)?.unloadedOperationId),observation=observations.find(o=>o.scanId===u.id);
  const inspected=p.kind==='receive'&&u.loadRevisionId?await inspectionBasis(tx,a,p.id,u.id,context.stop.warehouseId):null;
  if(inspected){
   inspectionRefs.push({scanId:u.id,id:inspected.id,version:inspected.version,basisHash:inspected.basisHash});
   if(p.status!=='completed'&&(!inspected.fresh||!inspected.authorized))issues.push({scanId:u.id,message:!inspected.authorized?'Current inspector authority is required before reusing this physical check.':'Inspection physical confirmation expired. Save a current physical recheck before receipt.'});
   if(u.currentRevisionId!==u.loadRevisionId||!['closed','opened'].includes(u.loadStatus??''))issues.push({scanId:u.id,message:'Frozen load identity changed. Reconcile the exact original manifest.'});
   const found=active.filter(m=>inspected.findings.some(f=>f.parcelId===m.parcelId&&f.found));
   missing+=active.length-found.length;
   for(const m of found){const f=inspected.findings.find(f=>f.parcelId===m.parcelId)!;if(f.damaged&&!damage.some(d=>d.parcelId===m.parcelId))issues.push({parcelId:m.parcelId,message:'A found damaged parcel requires its separate damage case before receipt.'});}
   presentMembers.push(...found);const eligible=found.filter(m=>canReceive(m.parcelId));awaitingDamage+=found.length-eligible.length;eligibleMembers.push(...eligible);
   normalized.push({id:u.id,kind:'load',parcelIds:eligible.map(m=>m.parcelId),evidence:'individual'});
  }else{
   const individuallyVerified=u.closureMethod==='unsealed'&&p.kind!=='receive'&&active.every(m=>individualChecks.some(check=>check.scanId===u.id&&check.parcelId===m.parcelId&&(p.status==='completed'||Date.now()-check.createdAt.getTime()<300000)));
   const verified=individuallyVerified||u.closureMethod&&verifySeal({closureMethod:u.closureMethod,sealNumber:u.sealNumber} as Parameters<typeof verifySeal>[0],{intact:observation?.condition==='intact',sealNumber:observation?.observedSeal??undefined});
   if(p.status!=='completed'&&u.loadRevisionId&&(u.loadStatus!=='closed'||u.currentRevisionId!==u.loadRevisionId||active.length!==own.length))issues.push({scanId:u.id,message:'Opened or split container requires an exact current inspection.'});
   if(p.status!=='completed'&&u.loadRevisionId&&!verified)issues.push({scanId:u.id,message:sealVerificationProblem({closureMethod:u.closureMethod,sealNumber:u.sealNumber} as Parameters<typeof sealVerificationProblem>[0],{intact:observation?.condition==='intact',sealNumber:observation?.observedSeal??undefined})!});
   const eligible=p.kind==='receive'?active.filter(m=>canReceive(m.parcelId)):active;
   // A sealed unit cannot be divided because one enclosed member needs review.
   if(u.loadRevisionId&&eligible.length!==active.length)issues.push({scanId:u.id,message:'An intact sealed unit is indivisible. Open inspection before a partial receipt.'});
   presentMembers.push(...active);eligibleMembers.push(...eligible);awaitingDamage+=active.length-eligible.length;
   normalized.push({id:u.id,kind:u.loadRevisionId?'load':'parcel',parcelIds:eligible.map(m=>m.parcelId),evidence:u.loadRevisionId?individuallyVerified?'individual':verified?'sealed-manifest':'unchecked':'individual'});
  }
  for(const m of active){const e=entries.find(e=>e.parcelId===m.parcelId&&e.orderId===m.orderId);if(!e||(p.kind==='receive'||p.kind==='offer-unload'?e.unloadStopId:e.loadStopId)!==p.stopId)issues.push({parcelId:m.parcelId,message:'Exact manifest membership changed; review the prepared cargo.'});else if(p.status!=='completed'){const problem=scanEligibility(p.kind,e,context.stop.warehouseId,a.companyMembershipId!);if(problem)issues.push({parcelId:m.parcelId,message:problem});}}
 }
 if(members.length&&!eligibleMembers.length&&p.status!=='completed')issues.push({message:'No currently authorized parcels are ready. Missing and damaged items remain unresolved.'});
 const basis={...(p.movementAware?{movementBasis}:{}),contract:'handling-batch.v1',preparationId:p.id,preparationVersion:p.version,tripId:p.tripId,stopId:p.stopId,tripVersion:context.trip.version,kind:p.kind,units:units.map(u=>({...u,observation:observations.find(o=>o.scanId===u.id)??null})),members:members.map(m=>({...m,entry:entries.find(e=>e.parcelId===m.parcelId)})),inspectionRefs,individualChecks,damage,eligibleParcelIds:eligibleMembers.map(m=>m.parcelId),presentParcelIds:presentMembers.map(m=>m.parcelId),issues};
 return{...context,units,members,eligibleMembers,presentMembers,entries,normalized,issues,basis,basisHash:canonicalHash(basis),totals:{...scanTotals(normalized),missing,awaitingDamage,expected:members.length}};
}
export async function readPreparation(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({preparationId:uuid}).strict().parse(raw),s=await preparedState(tx,requested,q.preparationId);
 const member=await tx.companyMembership.findFirst({where:{id:s.a.companyMembershipId!,tenantId:s.a.tenantId!,companyId:s.a.companyId!,userId:s.a.id},select:{user:{select:{name:true}}}});
 const units=await tx.$queryRaw<{ordinal:number;result:unknown}[]>`SELECT u.ordinal,u.result FROM "HandlingExecutionUnit" u JOIN "HandlingBatchReview" r ON r.id=u."reviewId" AND r."tenantId"=u."tenantId" AND r."companyId"=u."companyId" WHERE r."preparationId"=${q.preparationId}::uuid AND u."tenantId"=${s.a.tenantId}::uuid AND u."companyId"=${s.a.companyId}::uuid AND u."actorMembershipId"=${s.a.companyMembershipId}::uuid ORDER BY r."createdAt",u.ordinal`;
 const driver=s.trip.driverMembershipId?await tx.companyMembership.findFirst({where:{id:s.trip.driverMembershipId,tenantId:s.a.tenantId!,companyId:s.a.companyId!},select:{user:{select:{name:true}}}}):null;
 const sourceIds=new Set(s.entries.filter(e=>s.members.some(m=>m.parcelId===e.parcelId)).map(e=>e.loadStopId));
 const sources=s.stops.filter(stop=>sourceIds.has(stop.id)&&s.a.warehouseIds.includes(stop.warehouseId)).map(stop=>({id:stop.warehouseId,name:stop.name}));
 const offers=await tx.$queryRaw<{offerId:string}[]>`SELECT DISTINCT op.result->>'offerId' AS "offerId" FROM "HandlingBatchReview" r JOIN "HandlingExecutionUnit" u ON u."reviewId"=r.id AND u."tenantId"=r."tenantId" AND u."companyId"=r."companyId" CROSS JOIN LATERAL jsonb_array_elements(u.intent->'children') child JOIN "WarehouseOperation" op ON op."operationId"=(child->>'operationId')::uuid AND op."tenantId"=u."tenantId" AND op."companyId"=u."companyId" AND op."actorMembershipId"=u."actorMembershipId" WHERE r."preparationId"=${s.p.id}::uuid AND r."tenantId"=${s.a.tenantId}::uuid AND r."companyId"=${s.a.companyId}::uuid AND op.kind IN ('offer-load','offer-unload') AND op.result->>'offerId' IS NOT NULL`;
 const events=offers.length?await tx.$queryRaw<{parcelId:string;kind:string;operationId:string;offerId:string|null}[]>`SELECT e."parcelId",e.kind,e."operationId",e."beforeState"->>'pendingOfferId' AS "offerId" FROM "WarehouseParcelEvent" e JOIN "WarehouseReceiptSession" r ON r.id=e."sessionId" WHERE r."tenantId"=${s.a.tenantId}::uuid AND r."companyId"=${s.a.companyId}::uuid AND e."parcelId"=ANY(${s.members.map(m=>m.parcelId)}::uuid[]) AND e."beforeState"->>'pendingOfferId'=ANY(${offers.map(o=>o.offerId)}::text[]) AND e.kind IN ('receipt','accept-load','cancel') ORDER BY e."createdAt",e.id`:[];
 const handover=handoverProjection({parcelIds:s.members.map(m=>m.parcelId),entries:s.entries,offerIds:offers.map(o=>o.offerId),events,kind:s.p.kind,executed:units.some(u=>(u.result as {kind?:string})?.kind===s.p.kind)});
 return{handover,sources,driver:driver?.user.name??null,preparation:s.p,trip:{id:s.trip.id,reference:s.trip.reference,version:s.trip.version,custodyBasisHash:tripCustodyBasis(s.trip.version,s.entries)},warehouse:{id:s.stop.warehouseId,name:s.stop.name},currentActor:member?.user.name??'Current member',units:s.units.map(u=>({...u,observation:s.basis.units.find(v=>v.id===u.id)?.observation,evidence:s.normalized.find(v=>v.id===u.id)?.evidence,parcels:s.members.filter(m=>m.scanId===u.id).length,eligibleParcels:s.eligibleMembers.filter(m=>m.scanId===u.id).length,inspectionReviewed:s.basis.inspectionRefs.some(r=>r.scanId===u.id)})),totals:{...s.totals,blocking:s.issues.length},issues:s.issues,basisHash:s.basisHash,outcomes:units};
}
/** Preparation mutations only: no offers, custody changes or incident resolution. */
export async function mutatePreparation(tx:HandlingTx,requested:OrderActor,kind:'create'|'scan'|'remove'|'save'|'review'|'cancel',raw:unknown){
 if(kind==='create'){
  const v=create.parse(raw),c=await preparationContext(tx,requested,v),prior=await handlingOriginal(tx,c.a,'batch-create',v);if(prior.result){await preparation(tx,requested,v.preparationId);return prior.result;}
  if(v.contract)await requireOnward(tx);
  if(await tripHasOnwardMovement(tx,c.a,v.tripId)&&!v.contract)throw orderError('This trip requires movement-aware container handling. Use a compatible client.',409);
  await preparationContext(tx,requested,v,true);
  if(v.expectedVersion!==0)throw orderError('New preparation starts at version zero',409);
  await tx.$executeRaw`INSERT INTO "HandlingPreparation"(id,"tenantId","companyId","actorMembershipId","tripId","stopId",kind${v.contract?Prisma.sql`,"movementAware"`:Prisma.empty}) VALUES(${v.preparationId}::uuid,${c.a.tenantId}::uuid,${c.a.companyId}::uuid,${c.a.companyMembershipId}::uuid,${v.tripId}::uuid,${v.stopId}::uuid,${v.kind}${v.contract?Prisma.sql`,true`:Prisma.empty})`;
  return handlingReceipt(tx,c.a,'batch-create',v,prior.hash,{preparationId:v.preparationId,version:0,tripId:v.tripId});
 }
 const v=({scan,remove,save,review,cancel:review}[kind]).parse(raw),hint=await preparation(tx,requested,v.preparationId),prior=await handlingOriginal(tx,hint.a,'batch-'+kind,v);if(prior.result)return prior.result;
 if(hint.p.movementAware&&!v.contract)throw orderError('Use movement-aware handling for this original preparation. Its request was not reinterpreted.',409);
 const {p,a,trip,stop}=await preparation(tx,requested,v.preparationId,true);await preparationContext(tx,requested,p,true);
 if(p.version!==v.expectedVersion||['completed','cancelled'].includes(p.status))throw orderError('Preparation changed; review its saved exact contents',409);
 if(kind==='cancel'){
  await tx.$executeRaw`UPDATE "HandlingPreparation" SET status='cancelled',version=version+1 WHERE id=${p.id}::uuid`;
  return handlingReceipt(tx,a,'batch-cancel',v,prior.hash,{preparationId:p.id,tripId:trip.id,version:p.version+1,state:'cancelled',custodyChanged:false,offersCancelled:false,declaration:'Only this unexecuted preparation was cancelled. Existing offers, reservations, incidents and custody are unchanged.'});
 }else if(kind==='scan'){
  const x=scan.parse(v),entries=(await tripManifest(tx,a,p.tripId)).filter(e=>(p.kind==='receive'||p.kind==='offer-unload'?e.unloadStopId:e.loadStopId)===p.stopId);
  const loads=await tx.$queryRaw<{id:string;revisionId:string|null;originWarehouseId:string;nextUnloadWarehouseId:string}[]>`SELECT id,"revisionId","originWarehouseId","nextUnloadWarehouseId" FROM "PackedLoad" WHERE barcode=${x.barcode} AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND status IN ('closed','opened')`;
  const load=loads[0],parcel=entries.find(e=>e.parcelCode===x.barcode),members=load?.revisionId?await tx.$queryRaw<{parcelId:string;orderId:string}[]>`SELECT "parcelId","orderId" FROM "PackedLoadRevisionParcel" WHERE "revisionId"=${load.revisionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "parcelId"`:parcel?[{parcelId:parcel.parcelId,orderId:parcel.orderId}]:[];
  const movement=load?.revisionId?await assignedMovement(tx,a,trip.id,trip.version,load.id,load.revisionId):null;
  if(movement&&(!p.movementAware||!v.contract))throw orderError('This bag belongs to an assigned onward movement. Use a compatible client.',409);
  if(movement&&movement.status!=='published')throw orderError('Assigned movement is no longer open for handover',409);
  if(!members.length||members.some(m=>!entries.some(e=>e.parcelId===m.parcelId&&e.orderId===m.orderId))||load&&(p.kind==='receive'||p.kind==='offer-unload'?movement?.nextUnloadWarehouseId??load.nextUnloadWarehouseId:movement?.originWarehouseId??load.originWarehouseId)!==stop.warehouseId)throw orderError('No eligible exact cargo at this authorized trip stop matches the barcode',404);
  const existing=await tx.$queryRaw<{parcelId:string;scanId:string}[]>`SELECT "parcelId","scanId" FROM "HandlingPreparationParcel" WHERE "preparationId"=${p.id}::uuid AND "removedAt" IS NULL`;

  if(!load&&p.kind!=='receive'&&existing.some(e=>e.parcelId===members[0].parcelId)){
   const current=existing.find(e=>e.parcelId===members[0].parcelId)!,revision=(await tx.$queryRaw<{closureMethod:string}[]>`SELECT r."closureMethod" FROM "HandlingPreparationScan" s JOIN "PackedLoadRevision" r ON r.id=s."loadRevisionId" WHERE s.id=${current.scanId}::uuid AND s."preparationId"=${p.id}::uuid`)[0];
   if(revision?.closureMethod==='unsealed'){
    const e=entries.find(e=>e.parcelId===members[0].parcelId)!,problem=scanEligibility(p.kind,e,stop.warehouseId,a.companyMembershipId!);if(problem)throw orderError(problem,409);
    await tx.$executeRaw`INSERT INTO "HandlingPreparedMemberCheck"(id,"tenantId","companyId","preparationId","scanId","parcelId","orderId","actorMembershipId","operationId") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${p.id}::uuid,${current.scanId}::uuid,${members[0].parcelId}::uuid,${members[0].orderId}::uuid,${a.companyMembershipId}::uuid,${v.operationId}::uuid)`;
    await tx.$executeRaw`UPDATE "HandlingPreparation" SET status='open',version=version+1 WHERE id=${p.id}::uuid`;
    return handlingReceipt(tx,a,'batch-scan',v,prior.hash,{preparationId:p.id,version:p.version+1,tripId:trip.id,memberVerified:true,duplicate:false,countsUnchanged:true});
   }
  }
  if(members.some(m=>existing.some(e=>e.parcelId===m.parcelId))){if(members.every(m=>existing.some(e=>e.parcelId===m.parcelId)))return handlingReceipt(tx,a,'batch-scan',v,prior.hash,{preparationId:p.id,version:p.version,tripId:trip.id,duplicate:true});throw orderError('Overlapping loose/container scans need explicit review; counts were not changed',409);}
  if(!load&&(await tx.$queryRaw<{id:string}[]>`SELECT id FROM "PackedLoadMember" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "parcelId"=${members[0].parcelId}::uuid AND "removedAt" IS NULL`).length)throw orderError('This parcel belongs to a container. Scan its load barcode or use explicit inspection; it was not added twice.',409);
  for(const m of members){const e=entries.find(e=>e.parcelId===m.parcelId)!;if(load&&e.unloadedOperationId)continue;const problem=scanEligibility(p.kind,e,stop.warehouseId,a.companyMembershipId!);if(problem)throw orderError(problem,409);}
  if(existing.length+members.length>HANDLING_LIMITS.unitParcels)throw orderError('Current batch limit reached. Review this preparation before adding more cargo.',400);
  const id=randomUUID();await tx.$executeRaw`INSERT INTO "HandlingPreparationScan"(id,"tenantId","companyId","preparationId","loadRevisionId","looseParcelId","looseOrderId","addedOperationId"${movement?Prisma.sql`,"movementId"`:Prisma.empty}) VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${p.id}::uuid,${load?.revisionId??null}::uuid,${load?null:members[0].parcelId}::uuid,${load?null:members[0].orderId}::uuid,${v.operationId}::uuid${movement?Prisma.sql`,${movement.id}::uuid`:Prisma.empty})`;
  for(const m of members)await tx.$executeRaw`INSERT INTO "HandlingPreparationParcel"("preparationId","scanId","tenantId","companyId","orderId","parcelId","addedOperationId") VALUES(${p.id}::uuid,${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${m.orderId}::uuid,${m.parcelId}::uuid,${v.operationId}::uuid)`;
 }else if(kind==='remove'){
  const x=remove.parse(v),rows=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "HandlingPreparationScan" WHERE id=${x.scanId}::uuid AND "preparationId"=${p.id}::uuid AND "removedAt" IS NULL`;if(!rows.length)throw orderError('Exact prepared scan unit required',404);
  await tx.$executeRaw`UPDATE "HandlingPreparationScan" SET "removedAt"=clock_timestamp(),"removedOperationId"=${v.operationId}::uuid WHERE id=${x.scanId}::uuid`;
  await tx.$executeRaw`UPDATE "HandlingPreparationParcel" SET "removedAt"=clock_timestamp(),"removedOperationId"=${v.operationId}::uuid WHERE "scanId"=${x.scanId}::uuid AND "removedAt" IS NULL`;
 }else if(kind==='save'){
  const x=save.parse(v);for(const seal of x.seals){const units=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "HandlingPreparationScan" WHERE id=${seal.scanId}::uuid AND "preparationId"=${p.id}::uuid AND "loadRevisionId" IS NOT NULL AND "removedAt" IS NULL`;if(!units.length)throw orderError('Exact prepared load required for seal observation',404);
   await tx.$executeRaw`INSERT INTO "HandlingSealObservation"(id,"tenantId","companyId","preparationId","scanId","preparationVersion","observedSeal",condition,"actorMembershipId","operationId") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${p.id}::uuid,${seal.scanId}::uuid,${p.version+1},${seal.observedSeal},${seal.condition},${a.companyMembershipId}::uuid,${v.operationId}::uuid)`;}
 }else{
  const snapshot=await preparedState(tx,requested,p.id);if(!snapshot.members.length)throw orderError('Scan exact cargo before reviewing a handover',400);
  const basis={...snapshot.basis,preparationVersion:p.version+1},hash=canonicalHash(basis);
  const id=randomUUID();await tx.$executeRaw`INSERT INTO "HandlingBatchReview"(id,"tenantId","companyId","preparationId","preparationVersion","actorMembershipId","basisHash",basis,"operationId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${p.id}::uuid,${p.version+1},${a.companyMembershipId}::uuid,${hash},${JSON.stringify(basis)}::jsonb,${v.operationId}::uuid)`;
  await tx.$executeRaw`UPDATE "HandlingPreparation" SET status='reviewed',version=version+1 WHERE id=${p.id}::uuid`;
  return handlingReceipt(tx,a,'batch-review',v,prior.hash,{preparationId:p.id,tripId:trip.id,version:p.version+1,reviewId:id,basisHash:hash,ready:!snapshot.issues.length,issues:snapshot.issues,totals:snapshot.totals,executionUnits:[{ordinal:0,state:'not-attempted',parcels:snapshot.eligibleMembers.length}]});
 }
 await tx.$executeRaw`UPDATE "HandlingPreparation" SET status='open',version=version+1 WHERE id=${p.id}::uuid`;
 return handlingReceipt(tx,a,'batch-'+kind,v,prior.hash,{preparationId:p.id,tripId:trip.id,version:p.version+1});
}
const confirm=z.object({operationId:uuid,reviewId:uuid,basisHash:z.string().regex(/^[a-f0-9]{64}$/),contract:z.literal(ONWARD_CONTRACT).optional(),confirmedPhysicalPresence:z.literal(true),shortage:z.object({reason:z.string().trim().min(10).max(500),ownerMembershipId:uuid,fallbackMembershipId:uuid,followUpAt:z.string().datetime()}).strict().optional()}).strict();
/** Initial supported trip size fits one bounded unit. It is atomic across all
 * canonical per-order operations, including every member of each intact load.
 * Capacity is not raised here; multi-unit activation requires measured review. */
export async function confirmPreparation(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const v=confirm.parse(raw);
 if(!requested.tenantId||!requested.companyId||!requested.companyMembershipId)throw orderError('Selected membership required',403);
 const reviews=await tx.$queryRaw<{preparationId:string;preparationVersion:number;basisHash:string}[]>`SELECT "preparationId","preparationVersion","basisHash" FROM "HandlingBatchReview" WHERE id=${v.reviewId}::uuid AND "tenantId"=${requested.tenantId}::uuid AND "companyId"=${requested.companyId}::uuid AND "actorMembershipId"=${requested.companyMembershipId}::uuid`;
 if(!reviews[0])throw orderError('Exact reviewed preparation unavailable',404);
 const head=reviews[0],context=await preparation(tx,requested,head.preparationId),prior=await handlingOriginal(tx,context.a,'batch-confirm',v);if(prior.result)return prior.result;
 // Shared deterministic order locks precede trip/preparation locks. Re-read all
 // projections after locking, rather than treating a prior review as authority.
 const hints=await tx.$queryRaw<{orderId:string}[]>`SELECT DISTINCT "orderId" FROM "HandlingPreparationParcel" WHERE "preparationId"=${head.preparationId}::uuid AND "removedAt" IS NULL ORDER BY "orderId"`;
 for(const {orderId} of hints)await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${orderId}::uuid AND "tenantId"=${context.a.tenantId}::uuid AND "ownerOrgId"=${context.a.companyId}::uuid FOR UPDATE`;
 await loadTrip(tx,context.a,context.p.tripId,true);
 await lockBatchLoads(tx,context.a,head.preparationId);
 const {p}=await preparation(tx,requested,head.preparationId,true),s=await preparedState(tx,requested,p.id);
 if(p.movementAware&&!v.contract)throw orderError('This original review requires movement-aware confirmation.',409);
 await preparationContext(tx,requested,p,true);
 if(p.status!=='reviewed'||p.version!==head.preparationVersion||head.basisHash!==v.basisHash||s.basisHash!==v.basisHash)throw orderError('Reviewed routing, cargo, offers, holds or preparation changed; explicitly review again',409);
 if(s.issues.length)throw orderError('Resolve blocking seal/manifest issues through inspection before handover',409);
 if(!s.eligibleMembers.length||s.eligibleMembers.length>HANDLING_LIMITS.unitParcels||new Set(s.eligibleMembers.map(m=>m.orderId)).size>HANDLING_LIMITS.unitOrders)throw orderError('Review a bounded execution unit within current supported limits',409);
 const groups=new Map<string,typeof s.entries>();
 for(const m of s.eligibleMembers){const e=s.entries.find(e=>e.parcelId===m.parcelId)!;const key=p.kind==='receive'?e.orderId:e.orderId+':'+e.orderLegId+(p.kind==='accept-load'?':'+e.pendingOfferId:'');(groups.get(key)??(groups.set(key,[]),groups.get(key)!)).push(e);}
 const increments=new Map<string,number>();
 const children=[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([,entries])=>{const orderId=entries[0].orderId,offset=increments.get(orderId)??0;increments.set(orderId,offset+1);return{operationId:randomUUID(),orderId,kind:p.kind,parcelIds:entries.map(e=>e.parcelId).sort(),presentParcelIds:s.presentMembers.filter(m=>m.orderId===orderId).map(m=>m.parcelId).sort(),expectedVersion:entries[0].sessionVersion+offset,offerId:p.kind==='accept-load'?entries[0].pendingOfferId:null};});
 const intent={contract:'handling-execution.v1',tripId:p.tripId,stopId:p.stopId,reviewId:v.reviewId,confirmationOperationId:v.operationId,children};
 const result={state:s.totals.missing||s.totals.awaitingDamage?'partially-confirmed':'confirmed',kind:p.kind,tripId:p.tripId,preparationId:p.id,parcels:s.eligibleMembers.length,remainingMissing:s.totals.missing,damageAwaitingReview:s.totals.awaitingDamage,scanUnits:s.units.length,childOperationIds:children.map(c=>c.operationId),custodyChanged:p.kind==='accept-load'||p.kind==='receive',declaration:s.totals.sealedManifest?(p.kind==='receive'?SEALED_RECEIPT_DECLARATION:p.kind==='accept-load'?'Driver acceptance confirmed against the sealed manifest; enclosed parcels were not individually inspected.':'Offered against the sealed manifest; acceptance remains separate and enclosed parcels were not individually inspected.'):'The exact listed parcels were individually checked and their physical presence was confirmed.'};
 await tx.$executeRaw`INSERT INTO "HandlingExecutionUnit"(id,"tenantId","companyId","reviewId",ordinal,"actorMembershipId","confirmationOperationId","intentHash",intent,result) VALUES(${v.reviewId}::uuid,${s.a.tenantId}::uuid,${s.a.companyId}::uuid,${v.reviewId}::uuid,0,${s.a.companyMembershipId}::uuid,${v.operationId}::uuid,${canonicalHash(intent)},${JSON.stringify(intent)}::jsonb,${JSON.stringify(result)}::jsonb)`;
 for(const c of children){
  if(p.kind==='receive'){
   const evidenceId=randomUUID(),parcelModes=c.presentParcelIds.map(parcelId=>{const m=s.members.find(m=>m.parcelId===parcelId)!,u=s.units.find(u=>u.id===m.scanId)!,mode=s.normalized.find(n=>n.id===m.scanId)!.evidence;return{parcelId,mode,revisionId:u.loadRevisionId};});
   await tx.$executeRaw`INSERT INTO "HandlingReceiptEvidence"(id,"tenantId","companyId","unitId","orderId","warehouseId","actorMembershipId","sessionVersion","parcelModes",declaration) VALUES(${evidenceId}::uuid,${s.a.tenantId}::uuid,${s.a.companyId}::uuid,${v.reviewId}::uuid,${c.orderId}::uuid,${s.stop.warehouseId}::uuid,${s.a.companyMembershipId}::uuid,${c.expectedVersion},${JSON.stringify(parcelModes)}::jsonb,${result.declaration})`;
   await receivingMutationInTransaction(tx,requested,c.orderId,'receive',{contract:'handling-receipt.v1',operationId:c.operationId,expectedVersion:c.expectedVersion,warehouseId:s.stop.warehouseId,parcelIds:c.parcelIds,physicalCheckId:null,handlingEvidenceId:evidenceId,...(v.shortage??{})});
  }else await mutateTripCargoInTransaction(tx,requested,p.tripId,p.stopId,c.orderId,p.kind,{operationId:c.operationId,expectedVersion:c.expectedVersion,expectedTripVersion:s.trip.version,parcelIds:c.parcelIds,...(c.offerId?{offerId:c.offerId}:{})});
 }
 await tx.$executeRaw`UPDATE "HandlingPreparation" SET status='completed',version=version+1 WHERE id=${p.id}::uuid`;
 if(p.kind==='receive')await transitionTripMovements(tx,s.a,p.tripId,'received');
 return handlingReceipt(tx,s.a,'batch-confirm',v,prior.hash,{...result,executionUnits:[{ordinal:0,state:'confirmed',parcels:s.eligibleMembers.length}],version:p.version+1});
}
export async function batchOperation(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({operationId:uuid}).strict().parse(raw);
 if(!requested.tenantId||!requested.companyId||!requested.companyMembershipId)throw orderError('Selected membership required',403);
 const rows=await tx.$queryRaw<{result:{preparationId?:string}}[]>`SELECT result FROM "HandlingOperation" WHERE id=${q.operationId}::uuid AND "tenantId"=${requested.tenantId}::uuid AND "companyId"=${requested.companyId}::uuid AND "actorMembershipId"=${requested.companyMembershipId}::uuid AND kind LIKE 'batch-%'`;
 if(!rows[0])return{result:null};if(!rows[0].result.preparationId)throw orderError('Exact batch receipt required',409);
 await preparation(tx,requested,rows[0].result.preparationId);return{result:rows[0].result};
}
