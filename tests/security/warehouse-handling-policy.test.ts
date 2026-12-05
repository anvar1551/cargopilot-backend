import {randomUUID} from "node:crypto";
import {addScanUnit,closureSchema,manifestHash,proposePartitions,proposedStopOrder,scanTotals,verifySeal,sealVerificationProblem,type ScanUnit} from "../../src/modules/warehouse-handling/policy";
const parcel=()=>({parcelId:randomUUID(),orderId:randomUUID(),routeBasis:{version:1}});
describe("warehouse handling exact policy",()=>{
 test("18 sealed members and two loose parcels remain 20 parcels / three units",()=>{
  const bag:ScanUnit={id:randomUUID(),kind:"load",parcelIds:Array.from({length:18},()=>randomUUID()),evidence:"sealed-manifest"};
  let units=addScanUnit([],bag).units;
  units=addScanUnit(units,{id:randomUUID(),kind:"parcel",parcelIds:[randomUUID()],evidence:"individual"}).units;
  units=addScanUnit(units,{id:randomUUID(),kind:"parcel",parcelIds:[randomUUID()],evidence:"individual"}).units;
  expect(scanTotals(units)).toEqual({parcels:20,scanUnits:3,sealedManifest:18,individuallyChecked:2,unchecked:0});
  expect(addScanUnit(units,bag)).toEqual({units,duplicate:true});
  expect(()=>addScanUnit(units,{id:randomUUID(),kind:"parcel",parcelIds:[bag.parcelIds[0]],evidence:"individual"})).toThrow(/Already included/);
 });
 test("loose first, container later cannot silently change evidence or counts",()=>{
  const id=randomUUID(),units:ScanUnit[]=[{id:randomUUID(),kind:"parcel",parcelIds:[id],evidence:"individual"}];
  expect(()=>addScanUnit(units,{id:randomUUID(),kind:"load",parcelIds:[id,randomUUID()],evidence:"unchecked"})).toThrow(/Already included/);
  expect(scanTotals(units).parcels).toBe(1);
 });
 test("sealed fast path needs exact serialized intact closure; unsealed is never verified",()=>{
  expect(closureSchema.safeParse({closureMethod:"serialized-tamper-evident",sealNumber:" "}).success).toBe(false);
  const c={closureMethod:"serialized-tamper-evident" as const,sealNumber:"CP-001"};
  expect(verifySeal(c,{intact:true,sealNumber:"CP-001"})).toBe(true);
  expect(verifySeal(c,{intact:false,sealNumber:"CP-001"})).toBe(false);
  expect(verifySeal(c,{intact:true,sealNumber:"CP-002"})).toBe(false);
  expect(verifySeal({closureMethod:"unsealed",sealNumber:null},{intact:true})).toBe(false);
 });
 test("manifest identity depends on exact members and basis, not insertion order",()=>{
  const a=parcel(),b=parcel();expect(manifestHash([a,b])).toBe(manifestHash([b,a]));
  expect(manifestHash([a,b])).not.toBe(manifestHash([a,{...b,routeBasis:{version:2}}]));
  expect(()=>manifestHash([a,a])).toThrow();expect(()=>manifestHash([])).toThrow();
 });
 test("partition proposal obeys order bounds, preserves indivisible loads and does not drop duplicates",()=>{
  const a=parcel(),b=parcel(),c=parcel();
  expect(proposePartitions([[a,b],[c]],{orders:2,parcels:3})).toEqual([[a,b],[c]]);
  expect(()=>proposePartitions([[a,b]],{orders:1,parcels:3})).toThrow(/indivisible/);
  expect(()=>proposePartitions([[a],[a]],{orders:2,parcels:3})).toThrow(/Duplicate/);
 });
});

test('bulk partitions honor stop capacity as well as orders and parcels',()=>{
 const groups=Array.from({length:21},(_,i)=>[{orderId:'order-'+i,parcelId:'parcel-'+i,nextUnloadWarehouseId:'unload-'+i}]);
 const partitions=proposePartitions(groups,{orders:25,parcels:250,stops:20});
 expect(partitions.map(p=>p.length)).toEqual([19,2]);
 expect(partitions.flat()).toHaveLength(21);
});

test('through containers retain their unloading target and required intermediate stops',()=>{
 const p={orderId:'o',parcelId:'p',nextUnloadWarehouseId:'final',pathWarehouseIds:['origin','hub','final']};
 expect(proposedStopOrder([p])).toEqual(['origin','hub','final']);expect(proposePartitions([[p]],{orders:25,parcels:250,stops:3})).toHaveLength(1);
 expect(()=>proposePartitions([[p]],{orders:25,parcels:250,stops:2})).toThrow(/capacity/);
});
test('incompatible chosen path orders become explicit separate partitions, never a silent substituted route',()=>{
 const a={orderId:'one',parcelId:'one',nextUnloadWarehouseId:'final',pathWarehouseIds:['origin','a','b','final']},b={orderId:'two',parcelId:'two',nextUnloadWarehouseId:'final',pathWarehouseIds:['origin','b','a','final']};
 expect(proposedStopOrder([a,b])).toBeNull();expect(proposePartitions([[a],[b]],{orders:25,parcels:250,stops:20}).map(p=>p.length)).toEqual([1,1]);expect(()=>proposePartitions([[a,b]],{orders:25,parcels:250,stops:20})).toThrow(/incompatible/);
});

test('seal comparison accepts letter case while preserving zeros and every other character',()=>{
 const closure={closureMethod:'serialized-tamper-evident' as const,sealNumber:'SYN-SEAL-018'};
 expect(verifySeal(closure,{intact:true,sealNumber:' syn-seal-018 '})).toBe(true);
 expect(verifySeal(closure,{intact:true,sealNumber:'SYn-SeAl-018'})).toBe(true);
 for(const number of ['SYN-SEAL-18','SYN-SEAL-0018','SYN-SEAL-019','SYN SEAL 018'])expect(verifySeal(closure,{intact:true,sealNumber:number})).toBe(false);
 expect(sealVerificationProblem(closure,{intact:true,sealNumber:'syn-seal-18'})).toContain('Expected "SYN-SEAL-018" but observed "syn-seal-18"');
 expect(sealVerificationProblem(closure,{intact:true,sealNumber:''})).toContain('Enter the observed seal');
 expect(sealVerificationProblem(closure,{intact:false,sealNumber:'syn-seal-018'})).toContain('condition');
 expect(closure.sealNumber).toBe('SYN-SEAL-018');
});
