import {scanEligibility} from '../../src/modules/warehouse-handling/scan-eligibility';
const cargo={loadedOperationId:null,unloadedOperationId:null,pendingOfferId:null,warehouseId:'origin',holderMembershipId:null,dispatchHeld:false};
test('loading requires current warehouse custody and separates offering from acceptance',()=>{
 expect(scanEligibility('offer-load',cargo,'origin','warehouse')).toBeNull();
 expect(scanEligibility('accept-load',cargo,'origin','driver')).toMatch(/explicitly offer/);
 const offered={...cargo,pendingOfferId:'offer'};
 expect(scanEligibility('offer-load',offered,'origin','warehouse')).toMatch(/already outstanding/);
 expect(scanEligibility('accept-load',offered,'origin','driver')).toBeNull();
 expect(scanEligibility('offer-load',{...cargo,warehouseId:'other'},'origin','warehouse')).toMatch(/not currently held/);
 expect(scanEligibility('offer-load',{...cargo,dispatchHeld:true},'origin','warehouse')).toMatch(/hold/);
});
test('unloading requires explicit driver-held offer, while warehouse cargo damage holds do not prevent receipt',()=>{
 const aboard={...cargo,warehouseId:null,holderMembershipId:'driver',loadedOperationId:'loaded',dispatchHeld:true};
 expect(scanEligibility('offer-unload',aboard,'destination','driver')).toBeNull();
 expect(scanEligibility('offer-unload',aboard,'destination','other')).toMatch(/recorded trip driver/);
 expect(scanEligibility('receive',aboard,'destination','warehouse')).toMatch(/explicitly offer/);
 expect(scanEligibility('receive',{...aboard,pendingOfferId:'offer'},'destination','warehouse')).toBeNull();
 expect(scanEligibility('receive',{...aboard,pendingOfferId:'offer',unloadedOperationId:'accepted'},'destination','warehouse')).toMatch(/Already accepted/);
});
