import type {TrackingContext} from '../application/shift-contract';
import {failure} from '../application/shift-contract';
const active=new Set<string>();
/** Reject rather than queue. End/current negotiation do not wait on this limiter. */
export async function trackingSlot<T>(c:TrackingContext,work:()=>Promise<T>):Promise<T>{
 const key=JSON.stringify([c.tenantId,c.companyId,c.companyMembershipId]);
 if(active.size>=32||active.has(key))failure('LOCATION_TRACKING_BUSY',429);
 active.add(key);try{return await work();}finally{active.delete(key);}
}
