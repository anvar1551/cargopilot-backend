// Explicit deployment phase, never an application startup side effect. Defaults to read-only.
const {Client}=require('pg');
const functionProfiles=Object.freeze({'delivery-zones.v1':Object.freeze([
 'st_geomfromgeojson(text)','st_setsrid(geometry,integer)','st_isvalid(geometry)','st_isempty(geometry)','st_area(geometry)','st_isvalidreason(geometry)',
 'st_asgeojson(geometry,integer,integer)','st_covers(geometry,geometry)','st_makepoint(double precision,double precision)',
 'st_relate(geometry,geometry,text)','st_intersection(geometry,geometry,double precision)','st_equals(geometry,geometry)','geometry_overlaps(geometry,geometry)',
])});
const profiles=Object.freeze({
 'location-control.v1':Object.freeze({LocationControlOutbox:['nextAttemptAt','claimToken','leaseUntil','attempts','deliveredAt','lastErrorCode']}),
 'manager-location.v1':Object.freeze({LocationDelegationCeiling:null,LocationAccessAction:[],LocationAccessGrant:['revokedAt']}),
 'live-map-foundation.v1':Object.freeze({
  DriverTrackingShift:['endedAt'],DriverTrackingOperation:[],
  DriverTrackingState:['heartbeatAt','sampleId','sequence','observedAt','receivedAt','lat','lng','accuracyM'],
  MapUsageAction:[],RoadRouteExecution:['finishedAt'],MapUsageEvidence:[],
 }),
 'container-onward.v1':Object.freeze({
  PackedLoadMovementReview:[],PackedLoadMovement:['status','version','tripId'],
  PackedLoadOpening:['status','version'],PackedLoadOpeningObservation:[],PackedLoadParcelLineage:[],
 }),
 'warehouse-handling.v1':Object.freeze({
  HandlingAsset:['label','active','version'],HandlingOperation:[],PackedLoad:['status','version','revisionId','successorId','assetReleasedAt'],PackedLoadMember:['removedAt','removedOperationId'],PackedLoadRevision:[],PackedLoadRevisionParcel:[],HandlingEvent:[],
  HandlingDelegationCeiling:null,HandlingAccessAction:[],HandlingAccessGrant:['revokedAt'],
  BulkPlanningSelection:[],BulkPlanningSelectionRoute:[],BulkPlanningSelectionParcel:[],LinehaulPackedLoadSelection:[],
  HandlingPreparation:['status','version'],HandlingPreparationScan:['removedAt','removedOperationId'],HandlingPreparationParcel:['removedAt','removedOperationId'],HandlingBatchReview:[],HandlingSealObservation:[],HandlingExecutionUnit:[],HandlingReceiptEvidence:['consumedBy'],
  HandlingInspection:['version'],HandlingInspectionObservation:[],HandlingInspectionReview:[],HandlingPreparedMemberCheck:[],
 }),
 'warehouse-connections.v1':Object.freeze({
  WarehouseConnectionCatalog:['generation','updatedAt'],WarehouseConnection:['activeRevisionId'],
  WarehouseConnectionDraft:['version','baseRevisionId','action','fromWarehouseId','toWarehouseId','serviceTypes','transportMode','reason','actorMembershipId','updatedAt'],
  WarehouseConnectionReview:[],WarehouseConnectionRevision:[],WarehouseConnectionOperation:[],WarehouseConnectionEvent:[],
  LinehaulRouteSelection:[],LinehaulRouteSelectionEdge:[],LinehaulRouteSelectionParcel:[],WarehouseConnectionDelegationCeiling:null,
 }),
 'delivery-zones.v1':Object.freeze({
  DeliveryCoverageCatalog:['generation','updatedAt'],
  DeliveryZone:['activeRevisionId'],
  DeliveryZoneDraft:['version','baseRevisionId','action','name','warehouseId','serviceTypes','boundary','reason','actorMembershipId','updatedAt'],
  DeliveryZoneRevision:[],DeliveryCoverageReview:[],DeliveryCoverageReviewItem:[],DeliveryCoverageOperation:[],DeliveryCoverageEvent:[],OrderDeliveryCoverageDecision:[],
  DeliveryZoneDelegationCeiling:null,
 }),
 'password-recovery.v1':Object.freeze({
  UserSecurityEmail:null,
  SecurityMailOutbox:['state','attempts','availableAt','leaseUntil','lastErrorCode','sentAt'],
  PasswordRecoveryToken:['consumedAt','invalidatedAt'],
  PasswordRecoveryAudit:[],
 }),
 'internal-linehaul.v1':Object.freeze({
  LinehaulVehicle:['registrationRef','label','active','version'],
  LinehaulTrip:['status','version','routeMode','driverMembershipId','vehicleId','plannedDepartureAt','departureTimezone','publishedAt'],
  LinehaulTripStop:['removedAt'],
  OrderLegParcel:[],
  LinehaulManifestParcel:['journeyEdgeId','orderLegId','publishedAt','allocationClosedAt','removedAt','loadedOperationId','unloadedOperationId'],
  LinehaulTripOperation:[],LinehaulTripEvent:[],
  LinehaulStopProgress:['departedAt','version'],LinehaulNumberCounter:['nextValue'],
  LinehaulDelegationCeiling:null,LinehaulAccessAction:[],LinehaulAccessGrant:['revokedAt'],
  WarehouseParcelState:['holderMembershipId','warehouseId','pendingOfferId','currentLegId','currentManifestParcelId'],
 }),
 'warehouse-receiving.v1':Object.freeze({
  WarehouseReceiptSession:['version','completed'], WarehouseReceiptOffer:[], WarehouseReceiptOfferParcel:[],
  WarehouseParcelState:['holderMembershipId','warehouseId','pendingOfferId'],
  WarehouseIncident:['status','dispatchHold','resolvedAt','revision','authorizedRevision','firstOverdueAt','ownerMembershipId','fallbackMembershipId','followUpAt','lastCheckedAt'],
  WarehouseOperation:[],WarehouseIncidentEvent:[],WarehouseParcelEvent:[],WarehousePhysicalCheck:['consumedBy'],WarehouseEvidence:['incidentId'],WarehouseIncidentNotice:[],
 }),
 'warehouse-incident-delegation.v1':Object.freeze({WarehouseIncidentDelegationCeiling:null}),
});
for(const p of Object.values(profiles))for(const c of Object.values(p))if(c)Object.freeze(c);
function identifier(value){if(typeof value!=='string'||!/^[_a-zA-Z][_a-zA-Z0-9]{0,62}$/.test(value))throw Error('Invalid explicit database identifier');return '"'+value+'"';}
function statements(profile,role){const p=profiles[profile];if(!Object.hasOwn(profiles,profile))throw Error('Unknown runtime privilege profile');const target=identifier(role);return [...Object.entries(p).flatMap(([table,columns])=>[
 `GRANT ${columns===null?'SELECT':'SELECT, INSERT'} ON TABLE public.${identifier(table)} TO ${target}`,
 ...(columns?.length?[`GRANT UPDATE (${columns.map(identifier).join(', ')}) ON TABLE public.${identifier(table)} TO ${target}`]:[]),
 ]),...(functionProfiles[profile]??[]).map(signature=>`GRANT EXECUTE ON FUNCTION public.${signature} TO ${target}`),...(profile==='delivery-zones.v1'?[`GRANT USAGE ON TYPE public.geometry TO ${target}`]:[])];}
async function install(client,{profile,role,apply=false}){
 const sql=statements(profile,role), p=profiles[profile];
 const r=(await client.query('SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=$1',[role])).rows[0];
 if(!(await client.query("SELECT has_schema_privilege($1,'public','USAGE') AS usage",[role])).rows[0].usage)throw Error("Existing runtime schema lookup privilege required; no schema grant performed");
 if(!r||Object.values(r).some(Boolean)||(await client.query("SELECT has_schema_privilege($1,'public','CREATE') AS create",[role])).rows[0].create)throw Error('Existing least-privilege runtime role required');
 for(const table of Object.keys(p)){
  const check=(await client.query(`SELECT c.relkind,pg_get_userbyid(c.relowner)=$2 AS owns FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=$1`,[table,role])).rows[0];
  if(!check||check.relkind!=='r'||check.owns)throw Error('Expected owner-separated runtime table unavailable: '+table);
 }
 for(const signature of functionProfiles[profile]??[]){const routine=(await client.query('SELECT p.oid,pg_get_userbyid(p.proowner)=$2 AS owns FROM pg_proc p WHERE p.oid=to_regprocedure($1)',['public.'+signature,role])).rows[0];if(!routine||routine.owns)throw Error('Expected owner-separated spatial function unavailable: '+signature);}
 if(apply)for(const s of sql)await client.query(s);
 const tables=[];
 for(const [table,columns] of Object.entries(p)){
  const name='public.'+identifier(table);
  const grants=(await client.query(`SELECT has_table_privilege($1,$2,'SELECT') AS select,has_table_privilege($1,$2,'INSERT') AS insert,has_table_privilege($1,$2,'DELETE') AS delete,has_table_privilege($1,$2,'TRUNCATE') AS truncate,has_table_privilege($1,$2,'TRIGGER') AS trigger,has_table_privilege($1,$2,'REFERENCES') AS references`,[role,name])).rows[0];
  const updated=(await client.query(`SELECT a.attname FROM pg_attribute a WHERE a.attrelid=$2::regclass AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege($1,a.attrelid,a.attnum,'UPDATE') ORDER BY a.attname`,[role,name])).rows.map(x=>x.attname);
  const missing=[...(!grants.select?['SELECT']:[]),...(columns!==null&&!grants.insert?['INSERT']:[]),...(columns??[]).filter(x=>!updated.includes(x)).map(x=>'UPDATE '+x)];
  const excess=[...['delete','truncate','trigger','references'].filter(x=>grants[x]),...updated.filter(x=>!columns?.includes(x)).map(x=>'UPDATE '+x)];
  if(columns===null&&grants.insert)excess.push('INSERT');
  tables.push({table,missing,excess});
 }
 const functions=[];for(const signature of functionProfiles[profile]??[])functions.push({signature:'public.'+signature,missing:!(await client.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed",[role,'public.'+signature])).rows[0].allowed});
 const geometryType=profile==='delivery-zones.v1'?{signature:'public.geometry',missing:!(await client.query("SELECT has_type_privilege($1,'public.geometry','USAGE') AS allowed",[role])).rows[0].allowed}:null;
 if(apply&&(tables.some(t=>t.excess.length||t.missing.length)||functions.some(f=>f.missing)||geometryType?.missing))throw Error('Runtime privilege verification failed; transaction must roll back');
 return{profile,role,applied:apply,sequences:[],tables,functions,geometryType};
}
async function main(){
 require('dotenv').config({quiet:true});const args=process.argv.slice(2),values={};
 for(let i=0;i<args.length;i++){if(args[i]==='--apply'){values.apply=true;continue;}if(!['--profile','--role','--expect-database','--expect-port'].includes(args[i])||!args[i+1])throw Error('Explicit profile, role, expected database/port required');values[args[i].slice(2)]=args[++i];}
 if(!values.profile||!values.role||!values['expect-database']||!values['expect-port'])throw Error('Missing explicit target');
 const url=new URL(process.env.DIRECT_URL??'');if(!['127.0.0.1','localhost'].includes(url.hostname)||url.pathname.slice(1)!==values['expect-database']||url.port!==values['expect-port'])throw Error('Exact isolated local owner target required');
 const client=new Client({connectionString:url.toString()});await client.connect();try{
  await client.query(values.apply?'BEGIN':'BEGIN READ ONLY');
  await client.query("SET LOCAL lock_timeout='3s'");await client.query("SET LOCAL statement_timeout='10s'");
  const result=await install(client,{profile:values.profile,role:values.role,apply:!!values.apply});await client.query(values.apply?'COMMIT':'ROLLBACK');console.log(JSON.stringify(result));
 }catch(e){await client.query('ROLLBACK');throw e;}finally{await client.end();}
}
module.exports={profiles,functionProfiles,statements,install};
if(require.main===module)main().catch(()=>{console.error('Runtime privilege check/apply failed; no credential or SQL details displayed.');process.exitCode=1;});
