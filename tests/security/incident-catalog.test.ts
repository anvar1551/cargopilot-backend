jest.mock('../../src/config/prismaClient',()=>({__esModule:true,default:require('./fixtures').database}));
import {database as db,databaseCalls} from './fixtures';
import {seedSystemPermissions} from '../../src/modules/identity-access/application/iam.service';
import {INCIDENT_PERMISSION_KEYS} from '../../src/modules/identity-access/application/warehouse-incident-profiles';
beforeEach(()=>{jest.resetAllMocks();databaseCalls.length=0;db.permission.upsert.mockResolvedValue({});});
test('narrow catalog sync registers exactly three definitions without grants',async()=>{
 await seedSystemPermissions(INCIDENT_PERMISSION_KEYS);
 expect(db.permission.upsert.mock.calls.map((c:any)=>c[0].where.key).sort()).toEqual([...INCIDENT_PERMISSION_KEYS].sort());
 expect(databaseCalls.every(c=>c.model==='permission'&&c.method==='upsert')).toBe(true);
});
test.each([{keys:[]},{keys:['unknown.capability']},{keys:['warehouse.incident.report','warehouse.incident.report']}])('invalid catalog requests write nothing: %j',async ({keys:input})=>{
 await expect(seedSystemPermissions(input)).rejects.toThrow();expect(db.permission.upsert).not.toHaveBeenCalled();
});
