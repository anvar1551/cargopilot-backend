const {test}=require('node:test'),assert=require('node:assert/strict');
require('ts-node/register/transpile-only');
test('explicit disabled delivery rejects every management/continuation route without constructing runtime or dispatching mail',async()=>{
 const previous={enabled:process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED,mode:process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE};
 process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED='true';process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE='disabled';
 const app=require('fastify')({logger:false});try{
  await app.register(require('../src/modules/identity-access/transport/identity-security.routes').default,{prefix:'/api/auth',rateLimiter:{}});
  for(const path of ['identity/open','identity/enrollment/totp','identity/options','identity/verify','identity/email/begin','identity/totp/add','identity/totp/confirm','identity/codes/generate','identity/recovery/begin','identity/recovery/replace','mfa/totp','mfa/complete']){
   const r=await app.inject({method:'POST',url:'/api/auth/'+path,payload:{}});assert.equal(r.statusCode,503,path);assert.equal(r.json().code,'IDENTITY_SECURITY_UNAVAILABLE');assert.ok(!r.json().token&&!r.json().refreshToken);
  }
  await assert.rejects(()=>require('../src/modules/identity-access/application/mfa-runtime').securityRuntime(),/IDENTITY_SECURITY_MANAGEMENT_UNAVAILABLE/);
 }finally{await app.close();if(previous.enabled===undefined)delete process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED;else process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED=previous.enabled;if(previous.mode===undefined)delete process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE;else process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE=previous.mode;}
});
