/* Starts a separate compatible compiled admission process, with maintenance/control
 * entry points disabled and assurance retained. No service activation or mail worker. */
const fs=require('node:fs/promises'),assert=require('node:assert/strict');
(async()=>{const c=JSON.parse(await fs.readFile(process.argv[2],'utf8')),u=new URL(c.env.DATABASE_URL);if(u.hostname!=='127.0.0.1'||!/^\/cp_control_[a-f0-9]{12}$/.test(u.pathname))throw Error('Disposable rollback context required');
 Object.assign(process.env,c.env,{CARGOPILOT_CONTROL_ENABLED:'false',CARGOPILOT_CONTROL_BOOTSTRAP_ENABLED:'false',CARGOPILOT_IDENTITY_DELIVERY_MODE:'disabled',CARGOPILOT_IDENTITY_SECURITY_ENABLED:'true'});delete process.env.PRISMA_ACCELERATE_URL;
 const root='../../candidate-build/src',prisma=require(root+'/config/prismaClient').default,Fastify=require('fastify'),{fastifyAuth}=require(root+'/modules/identity-access/transport/fastify-auth'),{loginUser}=require(root+'/modules/identity-access/application/auth.service');
 const app=Fastify({logger:false});app.get('/probe',{preHandler:fastifyAuth()},async()=>({ok:true}));
 try{assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+c.revoked.token}})).statusCode,401);assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+c.independent.token}})).statusCode,200);
  await assert.rejects(()=>loginUser({email:c.person.email,password:c.person.password,allowMfa:true}),/maintenance/i);
  const normal=await loginUser({email:c.otherPerson.email,password:c.otherPerson.password});assert.equal((await app.inject({url:'/probe',headers:{authorization:'Bearer '+normal.token}})).statusCode,200);
  console.log('PASS compiled compatible rollback: quarantine/login/old access denied, unrelated user admitted; no revocation/history reset');
 }finally{await app.close();await prisma.$disconnect();}
})().catch(e=>{console.error('Rollback fixture unconfirmed:',e.name);process.exitCode=1;});
