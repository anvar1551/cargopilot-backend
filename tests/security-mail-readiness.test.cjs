const{test}=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{randomUUID}=require('node:crypto');require('ts-node/register/transpile-only');
const{assertSecurityMailReady,databaseBinding}=require('../src/modules/identity-access/application/security-mail/readiness');
test('default SMTP and producer readiness fail closed for missing/stale/context/permissions/process state',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cp-mail-ready-'));fs.chmodSync(dir,0o700);const old={...process.env};
 try{
  process.env.DATABASE_URL='postgresql://fixture@127.0.0.1:62238/test';const id=randomUUID(),binding=databaseBinding(process.env.DATABASE_URL),file=path.join(dir,'health.json'),cfg=path.join(dir,'config.json');
  const health={state:'HEALTHY',contextId:id,databaseBinding:binding,pid:process.pid,updatedAt:new Date().toISOString()};
  const write=v=>{fs.writeFileSync(file,JSON.stringify(v),{mode:0o600});fs.chmodSync(file,0o600);};
  fs.writeFileSync(cfg,JSON.stringify({healthFile:file,contextId:id,databaseBinding:binding}),{mode:0o600});process.env.SECURITY_MAIL_READINESS_CONFIG=cfg;write(health);a.doesNotThrow(assertSecurityMailReady);
  a.equal(binding,databaseBinding('postgresql://other:private@127.0.0.1:62238/test'));
  for(const patch of [{contextId:randomUUID()},{databaseBinding:'0'.repeat(64)},{state:'READY'},{state:'STOPPED'},{reason:'processing'},{pid:2147483647},{updatedAt:new Date(Date.now()-61000).toISOString()},{updatedAt:new Date(Date.now()+5000).toISOString()}]){write({...health,...patch});a.throws(assertSecurityMailReady,/CONSUMER_UNAVAILABLE/);}
  write(health);fs.chmodSync(file,0o644);a.throws(assertSecurityMailReady);fs.chmodSync(file,0o600);process.env.DATABASE_URL='postgresql://fixture@127.0.0.1:62238/wrong';a.throws(assertSecurityMailReady);
  delete process.env.SECURITY_MAIL_READINESS_CONFIG;let sends=0,reserves=0;
  const{sendSecuritySmtp}=require('../src/modules/identity-access/application/security-mail/smtp');await a.rejects(sendSecuritySmtp({}, {id:randomUUID(),to:'fixture@example.invalid',subject:'test',text:'test'},{store:{reserve:async()=>{reserves++;return'reserved';}},createTransport:()=>{sends++;}}));a.equal(sends,0);a.equal(reserves,0);
 }finally{for(const k of Object.keys(process.env))if(!(k in old))delete process.env[k];Object.assign(process.env,old);fs.rmSync(dir,{recursive:true});}
});
