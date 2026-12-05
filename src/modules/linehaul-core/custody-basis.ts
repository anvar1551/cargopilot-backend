import {canonicalHash} from '../orders-core/receiving/policy';
/** A read-consistency marker, not permission or mutation authority. */
export function tripCustodyBasis(version:number,entries:{parcelId:string;pendingOfferId:string|null;holderMembershipId:string|null;warehouseId:string|null;loadedOperationId:string|null;unloadedOperationId:string|null;dispatchHeld:boolean;sessionVersion:number}[]){
 return canonicalHash({version,entries:entries.map(e=>({parcelId:e.parcelId,pendingOfferId:e.pendingOfferId,holderMembershipId:e.holderMembershipId,warehouseId:e.warehouseId,loadedOperationId:e.loadedOperationId,unloadedOperationId:e.unloadedOperationId,dispatchHeld:e.dispatchHeld,sessionVersion:e.sessionVersion})).sort((a,b)=>a.parcelId.localeCompare(b.parcelId))});
}
