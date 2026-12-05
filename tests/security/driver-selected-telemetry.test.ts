// Superseded Redis presence/storage tests now assert the explicit legacy guard.
import {getDriverPresence,setDriverPresence,ingestDriverTelemetry,ingestDriverLocation,heartbeatDriverPresence} from '../../src/modules/live-map-core/application/selectedDriverTelemetry';
it.each([getDriverPresence,setDriverPresence,ingestDriverTelemetry,ingestDriverLocation,heartbeatDriverPresence])('legacy client never creates a shift or admits an unscoped location',async operation=>{
 for(const actor of [null,{id:'old-driver'},{id:'other-user',companyId:'other-company'}])await expect(operation({actor,body:{enabled:true,lat:0,lng:0},query:{}})).rejects.toMatchObject({statusCode:409,code:'DRIVER_SHIFT_UPGRADE_REQUIRED'});
});
