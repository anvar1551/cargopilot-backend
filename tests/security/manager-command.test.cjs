const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),{createHash,randomUUID}=require('node:crypto'),ts=require('typescript');
const root=path.resolve(__dirname,'../..'),compiled=path.join(root,'candidate-build/src/modules/identity-access/application');
const {employeeCommandFingerprint}=require(compiled+'/manager-access');
const {securityActionSchema,actionFingerprint}=require(compiled+'/security/actions');
const source=fs.readFileSync(path.join(root,'../cargopilot-frontend/lib/manager-stepup.ts'),'utf8'),exportsObject={};
vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports:exportsObject,require:()=>({})});
test('browser and backend bind the same normalized invite/change/revoke/cancel action',()=>{
 const base={operationId:randomUUID(),reason:'Exact synthetic review'},ids=[randomUUID(),randomUUID()];
 for(const [kind,v] of [['invite',{...base,email:'employee@example.invalid',profileRevision:'operational-warehouse.v1',warehouseIds:ids}],['grant',{...base,membershipId:randomUUID(),action:'grant',profileRevision:'operational-clerk.v1',warehouseIds:[],expectedAuthorizationVersion:3}],['grant',{...base,membershipId:randomUUID(),action:'revoke',profileRevision:'operational-warehouse.v1',warehouseIds:ids,expectedAuthorizationVersion:4}],['cancel',{...base,invitationId:randomUUID()}]]){
  const hash=v=>createHash('sha256').update(exportsObject.managerCommandCanonical(kind,v)).digest('hex');assert.equal(hash(v),employeeCommandFingerprint(kind,v));assert.notEqual(hash({...v,reason:'Different exact reason'}),employeeCommandFingerprint(kind,v));
 }
});
test('business approvals cannot be unbound or reused as a factor-management approval',()=>{
 const action={kind:'business.delegate',operationId:randomUUID(),expectedVersion:7,targetId:'a'.repeat(64)};
 assert.equal(securityActionSchema.safeParse(action).success,true);assert.equal(securityActionSchema.safeParse({...action,targetId:undefined}).success,false);assert.equal(securityActionSchema.safeParse({...action,factorType:'passkey'}).success,false);
 assert.notEqual(actionFingerprint(action),actionFingerprint({...action,expectedVersion:8}));assert.notEqual(actionFingerprint(action),actionFingerprint({operationId:action.operationId,kind:'codes.regenerate',expectedVersion:7}));
});
