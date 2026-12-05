import { z } from "zod";
import { canonicalHash, uuid } from "../orders-core/receiving/policy";
import { orderError } from "../orders-core/shared";

/** Initial supported bounds. Changing trip capacity requires separate measured activation. */
export const HANDLING_LIMITS = Object.freeze({
  selectionParcels: 10000, loadParcels: 250, unitParcels: 250,
  unitOrders: 100, page: 50, scanQueue: 20,
});
export const SEALED_RECEIPT_DECLARATION =
  "Received against the sealed manifest; enclosed parcels were not individually inspected.";
export const closureSchema = z.discriminatedUnion("closureMethod", [
  z.object({ closureMethod: z.literal("serialized-tamper-evident"),
    sealNumber: z.string().trim().min(1).max(100).regex(/^[^\u0000-\u001f\u007f]+$/) }).strict(),
  z.object({ closureMethod: z.literal("unsealed"), sealNumber: z.null() }).strict(),
]);
export type Closure = z.infer<typeof closureSchema>;
export type ExactMember = { parcelId: string; orderId: string; routeBasis: unknown };
export function manifestHash(members: ExactMember[]) {
  if (!members.length || members.length > HANDLING_LIMITS.loadParcels ||
      new Set(members.map(m => m.parcelId)).size !== members.length)
    throw orderError("Choose a nonempty unique manifest within the supported load limit", 400);
  return canonicalHash(members.map(({parcelId,orderId,routeBasis})=>({parcelId,orderId,routeBasis})).sort((a,b) => a.parcelId.localeCompare(b.parcelId)));
}
/** Compare ASCII letter case only. Digits, punctuation and leading zeros retain identity. */
function comparableSeal(value:string){
  return value.trim().replace(/[a-z]/g,letter=>letter.toUpperCase());
}
export function sealVerificationProblem(closure:Closure,observed:{sealNumber?:string;intact:boolean}):string|null {
  const value=closureSchema.parse(closure);
  if(value.closureMethod==='unsealed')return 'Unsealed load: individually inspect every exact member before receipt.';
  const entered=observed.sealNumber?.trim();
  if(!entered)return 'Enter the observed seal number. Expected seal: '+value.sealNumber+'.';
  if(comparableSeal(entered)!==comparableSeal(value.sealNumber))return 'Seal number mismatch. Expected "'+value.sealNumber+'" but observed "'+entered+'". Check every character, including leading zeros.';
  if(!observed.intact)return 'Seal condition is not confirmed intact. A broken or mismatched seal requires an exact parcel inspection.';
  return null;
}
export function verifySeal(closure:Closure,observed:{sealNumber?:string;intact:boolean}){
  return sealVerificationProblem(closure,observed)===null;
}
export type ScanUnit = { id: string; kind: "load" | "parcel";
  parcelIds: string[]; evidence: "sealed-manifest" | "individual" | "unchecked" };
/** A scan unit and its members are not interchangeable; duplicates never increase totals. */
export function addScanUnit(units: ScanUnit[], next: ScanUnit) {
  uuid.parse(next.id);
  if (!next.parcelIds.length || new Set(next.parcelIds).size !== next.parcelIds.length ||
      next.parcelIds.length > HANDLING_LIMITS.loadParcels ||
      (next.kind === "parcel" && next.parcelIds.length !== 1))
    throw orderError("Exact bounded scan-unit membership required", 400);
  next.parcelIds.forEach(id => uuid.parse(id));
  if (units.some(u => u.id === next.id)) return { units, duplicate: true };
  const present = new Set(units.flatMap(u => u.parcelIds));
  if (next.parcelIds.some(id => present.has(id)))
    throw orderError("Already included through another scan unit; review before replacing it", 409);
  if (present.size + next.parcelIds.length > HANDLING_LIMITS.selectionParcels)
    throw orderError("Preparation limit reached; review this batch before scanning more", 400);
  return { units: [...units, next], duplicate: false };
}
export function scanTotals(units: ScanUnit[]) {
  const parcels = new Set(units.flatMap(u => u.parcelIds));
  if (parcels.size !== units.reduce((n,u) => n+u.parcelIds.length,0))
    throw orderError("Overlapping scan units require review",409);
  return { scanUnits: units.length, parcels: parcels.size,
    individuallyChecked: units.filter(u => u.evidence === "individual").reduce((n,u)=>n+u.parcelIds.length,0),
    sealedManifest: units.filter(u => u.evidence === "sealed-manifest").reduce((n,u)=>n+u.parcelIds.length,0),
    unchecked: units.filter(u=>u.evidence === "unchecked").reduce((n,u)=>n+u.parcelIds.length,0) };
}

type RoutedItem={orderId:string;parcelId:string;nextUnloadWarehouseId?:string;pathWarehouseIds?:string[]};
/** A deterministic compatible stop order, never an instruction to unload at
 * intermediate stops. Null means chosen path prefixes cannot share one trip. */
export function proposedStopOrder(items:RoutedItem[]):string[]|null{
 const routed=items.filter(p=>p.pathWarehouseIds?.length);if(!routed.length)return[];
 if(routed.length!==items.length)throw orderError('Exact route paths required for every partition member',409);
 const nodes=new Set<string>(),edges=new Map<string,Set<string>>(),degree=new Map<string,number>();let origin:string|undefined;
 for(const p of routed){const path=p.pathWarehouseIds!,end=path.indexOf(p.nextUnloadWarehouseId!);if(end<1||origin&&path[0]!==origin)throw orderError('Reviewed route prefix and holding origin required',409);origin=path[0];
  for(let i=0;i<=end;i++){nodes.add(path[i]);if(!degree.has(path[i]))degree.set(path[i],0);if(i&&!(edges.get(path[i-1])?.has(path[i]))){if(!edges.has(path[i-1]))edges.set(path[i-1],new Set());edges.get(path[i-1])!.add(path[i]);degree.set(path[i],(degree.get(path[i])??0)+1);}}
 }
 const result:string[]=[],ready=[...nodes].filter(id=>degree.get(id)===0).sort();
 while(ready.length){const id=ready.shift()!;result.push(id);for(const next of edges.get(id)??[]){degree.set(next,degree.get(next)!-1);if(degree.get(next)===0){ready.push(next);ready.sort();}}}
 return result.length===nodes.size?result:null;
}
/** Explicit proposals only. Frozen containers remain indivisible. Path-prefix
 * incompatibility or any capacity bound starts another reviewable partition. */
export function proposePartitions<T extends RoutedItem>(groups:T[][],limits:{orders:number;parcels:number;stops?:number}){
 const units:T[][]=[];let current:T[]=[];if(limits.orders<1||limits.parcels<1||limits.stops!==undefined&&limits.stops<2)throw orderError('Valid trip bounds required',400);
 const fits=(items:T[])=>{const stops=proposedStopOrder(items);return stops!==null&&items.length<=limits.parcels&&new Set(items.map(p=>p.orderId)).size<=limits.orders&&(stops.length||1+new Set(items.flatMap(p=>p.nextUnloadWarehouseId?[p.nextUnloadWarehouseId]:[])).size)<=(limits.stops??Infinity);};
 const seen=new Set<string>();for(const group of groups){if(!group.length)continue;for(const p of group){if(seen.has(p.parcelId))throw orderError('Duplicate parcel in partition proposal',409);seen.add(p.parcelId);}if(!fits(group))throw orderError('An indivisible load exceeds capacity or has incompatible path choices; review/repack before planning',409);if(current.length&&!fits([...current,...group])){units.push(current);current=[];}current.push(...group);}
 if(current.length)units.push(current);return units;
}
