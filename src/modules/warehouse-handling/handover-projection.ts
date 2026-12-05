/** Read projection only. Counts are sets of parcel identities, never sums of attempts. */
export function handoverProjection(input: {
  parcelIds: string[];
  entries: {parcelId:string;parcelCode?:string;pendingOfferId:string|null;warehouseId:string|null;holderMembershipId:string|null;loadedOperationId:string|null;unloadedOperationId:string|null}[];
  offerIds: string[];
  events: {parcelId:string;kind:string;operationId:string;offerId:string|null}[];
  kind: string;
  executed: boolean;
}) {
  const ids=[...new Set(input.parcelIds)], offers=new Set(input.offerIds);
  const parcels=ids.map(parcelId=>{
    const e=input.entries.find(e=>e.parcelId===parcelId);
    const history=input.events.filter(v=>v.parcelId===parcelId&&v.offerId&&offers.has(v.offerId));
    const receipt=history.find(v=>v.kind==='receipt'||v.kind==='accept-load');
    const pending=!!e?.pendingOfferId&&offers.has(e.pendingOfferId);
    const accepted=offers.size>0?!!receipt:input.executed&&!!(input.kind==='accept-load'?e?.loadedOperationId:e?.unloadedOperationId);
    const cancelled=!accepted&&!pending&&history.some(v=>v.kind==='cancel');
    return {parcelId,parcelCode:e?.parcelCode??null,state:accepted?'accepted':pending?'offered':cancelled?'cancelled':e?'prepared':'unavailable',
      warehouseId:e?.warehouseId??null,holderMembershipId:e?.holderMembershipId??null,
      receiptOperationId:receipt?.operationId??(accepted?(input.kind==='accept-load'?e?.loadedOperationId:e?.unloadedOperationId):null)??null};
  });
  const accepted=parcels.filter(p=>p.state==='accepted').length,outstanding=parcels.filter(p=>p.state==='offered').length,cancelled=parcels.filter(p=>p.state==='cancelled').length;
  return {contract:'exact-handover.v1',expected:ids.length,accepted,outstanding,cancelled,
    state:parcels.some(p=>p.state==='unavailable')?'unavailable':accepted===ids.length&&ids.length>0?'accepted':accepted>0?'partially-accepted':outstanding>0?'offered':cancelled===ids.length&&ids.length>0?'cancelled':'preparation',parcels};
}
