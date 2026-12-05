import {handoverProjection} from '../../src/modules/warehouse-handling/handover-projection';
const entry=(id:string,pending:string|null=null,accepted=false)=>({parcelId:id,pendingOfferId:pending,warehouseId:accepted?'B':null,holderMembershipId:accepted?null:'driver',loadedOperationId:'load',unloadedOperationId:accepted?'receive':null});
test('cancelled first offer is not attributed the second offer acceptance; retries never add counts',()=>{
 const events=[{parcelId:'p',kind:'cancel',offerId:'first',operationId:'cancel'},{parcelId:'p',kind:'receipt',offerId:'second',operationId:'receive'}];
 const common={parcelIds:['p','p'],entries:[entry('p',null,true)],events,kind:'offer-unload',executed:true};
 expect(handoverProjection({...common,offerIds:['first']})).toMatchObject({accepted:0,outstanding:0,cancelled:1,state:'cancelled'});
 expect(handoverProjection({...common,offerIds:['first','second','second']})).toMatchObject({expected:1,accepted:1,outstanding:0,cancelled:0,state:'accepted'});
});
test('partial acceptance retains exact offered remainder and split holders',()=>{
 const p=handoverProjection({parcelIds:['a','b'],entries:[entry('a',null,true),entry('b','offer')],offerIds:['offer'],events:[{parcelId:'a',kind:'receipt',offerId:'offer',operationId:'receipt'}],kind:'offer-unload',executed:true});
 expect(p).toMatchObject({accepted:1,outstanding:1,state:'partially-accepted'});expect(p.parcels[0].warehouseId).toBe('B');expect(p.parcels[1].holderMembershipId).toBe('driver');
});
test('offering and missing status never prove acceptance',()=>{
 const p=handoverProjection({parcelIds:['p'],entries:[entry('p','offer')],offerIds:['offer'],events:[],kind:'offer-unload',executed:true});expect(p).toMatchObject({accepted:0,outstanding:1,state:'offered'});
 expect(handoverProjection({parcelIds:['p'],entries:[],offerIds:[],events:[],kind:'offer-unload',executed:false}).state).toBe('unavailable');
});
