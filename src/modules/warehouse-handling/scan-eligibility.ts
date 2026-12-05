type Cargo = {
 loadedOperationId: string | null; unloadedOperationId: string | null;
 pendingOfferId: string | null; warehouseId: string | null;
 holderMembershipId: string | null; dispatchHeld: boolean;
};
/** Feedback uses the same current manifest projection as review. Canonical
 * mutations still revalidate ownership, offers, holds and exact membership. */
export function scanEligibility(kind:'offer-load'|'accept-load'|'offer-unload'|'receive',cargo:Cargo,warehouseId:string,actorMembershipId:string):string|null {
 if(cargo.unloadedOperationId)return 'Already accepted by the unloading warehouse; this parcel was not added.';
 if(kind==='offer-load'||kind==='accept-load'){
  if(cargo.loadedOperationId)return 'Already accepted by the driver; this parcel was not added.';
  if(cargo.dispatchHeld)return 'Cargo has an active dispatch hold; it cannot be loaded.';
  if(cargo.warehouseId!==warehouseId||cargo.holderMembershipId)return 'Cargo is not currently held at this loading warehouse.';
  if(kind==='offer-load'&&cargo.pendingOfferId)return 'A handover offer is already outstanding. Reconcile it before offering again.';
  if(kind==='accept-load'&&!cargo.pendingOfferId)return 'The warehouse must explicitly offer this exact cargo before driver acceptance.';
 }else{
  if(!cargo.loadedOperationId||!cargo.holderMembershipId)return 'This cargo is not currently held by the trip driver.';
  if(kind==='offer-unload'&&cargo.holderMembershipId!==actorMembershipId)return 'Only the recorded trip driver may offer this cargo.';
  if(kind==='offer-unload'&&cargo.pendingOfferId)return 'A warehouse handover offer is already outstanding. Reconcile it first.';
  if(kind==='receive'&&!cargo.pendingOfferId)return 'The driver must explicitly offer this exact cargo before warehouse receipt.';
 }
 return null;
}
