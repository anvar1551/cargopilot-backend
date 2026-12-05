import {projectHandoverHistory} from '../../src/modules/linehaul-core/handover-history';
const row=(id:string,operationId:string,kind:string,parcelCode='TEST-1/2',at:string|null='2026-11-05T12:00:00Z')=>({id,operationId,kind,parcelCode,parcelId:parcelCode,createdAt:at?new Date(at):null,warehouseName:'Authorized warehouse',driverName:'Authorized driver',mode:kind==='receipt'?'sealed-manifest':null});
describe('recorded native handover history',()=>{
 it('orders actual attempts oldest first with event-ID tie-breaker, preserving cancellation',()=>{
  const r=projectHandoverHistory([row('d','second','offer-unload'),row('e','receipt','receipt'),row('b','first','offer-unload'),row('c','cancel','cancel'),row('a','load','accept-load')]);
  expect(r.map(e=>e.kind)).toEqual(['accept-load','offer-unload','cancel','offer-unload','receipt']);
  expect(r.filter(e=>e.receipt)).toHaveLength(2);
 });
 it('deduplicates retries/exact parcels and keeps partial receipt subsets distinct',()=>{
  const offer=row('a','offer','offer-unload'),accepted=row('c','receipt','receipt');
  const r=projectHandoverHistory([offer,{...offer,id:'b',parcelCode:'TEST-2/2'},accepted,accepted]);
  expect(r.map(e=>e.quantity)).toEqual([2,1]);expect(r[1].sealedParcelCodes).toEqual(['TEST-1/2']);
 });
 it('retains genuinely missing time and masked participants without raw state or identifiers as labels',()=>{
  const r=projectHandoverHistory([{...row('a','op','receipt','TEST-1/1',null),warehouseName:null,driverName:null}]);
  expect(r[0]).toMatchObject({at:null,warehouse:null,driver:null,quantity:1});
  expect(r[0]).not.toHaveProperty('operationId');expect(r[0]).not.toHaveProperty('id');
 });
});
