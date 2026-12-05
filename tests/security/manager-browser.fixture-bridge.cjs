/* Local test bridge. No HTTP fixture endpoint and no normal URLs or real recipients. */
const fs=require('node:fs/promises'),path=require('node:path'),{Pool}=require('pg'),{randomUUID}=require('node:crypto');
(async()=>{const task=process.env.CP_CONTROL_PRIVATE_TASK,f=JSON.parse(await fs.readFile(path.join(task,'fixture-context.private.json'),'utf8')),u=new URL(f.adminUrl);if(u.hostname!=='127.0.0.1'||!/^\/cp_control_[a-f0-9]{12}$/.test(u.pathname)||u.port==='62137')throw Error('Disposable fixture required');
 if(process.argv[2]==='prepare'){
  const p=new Pool({connectionString:f.adminUrl});try{const owner=(await p.query('SELECT o.company_id,o.tenant_id,c.name FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id WHERE o.user_id=$1',[f.owner.user])).rows[0];if(!owner)throw Error('Synthetic accepted owner required');
   const ids=[randomUUID(),randomUUID()];for(let n=0;n<ids.length;n++)await p.query('INSERT INTO public."Warehouse"(id,name,location,"tenantId") VALUES($1,$2,\'No coordinates\',$3)',[ids[n],n===0?'Synthetic origin warehouse':'Synthetic second warehouse',owner.tenant_id]);
   f.managerCompany=owner;f.managerWarehouses=ids;await fs.writeFile(path.join(task,'fixture-context.private.json'),JSON.stringify(f),{mode:0o600});console.log('Synthetic warehouse fixture prepared; no authority or grants changed.');
  }finally{await p.end();}
 }else if(process.argv[2]==='accept-employee'){
  const env=JSON.parse(await fs.readFile(path.join(task,'browser-api-env.private.json'),'utf8'));Object.assign(process.env,env);delete process.env.PRISMA_ACCELERATE_URL;
  const input=JSON.parse(await fs.readFile(path.join(task,'browser-employee.private.json'),'utf8'));if(!input.email.endsWith('@example.invalid'))throw Error('Synthetic employee only');
  const root='../../candidate-build/src',prisma=require(root+'/config/prismaClient').default;try{const r=await require(root+'/modules/identity-access/application/company-delegation').acceptCompanyInvitation(prisma,{token:input.token,operationId:randomUUID(),name:input.name,password:input.password});await fs.writeFile(path.join(task,'browser-employee-result.private.json'),JSON.stringify(r),{mode:0o600});console.log('Existing operational recipient acceptance completed in disposable application code.');}finally{await prisma.$disconnect();}
 }else throw Error('Unsupported test bridge operation');
})().catch(e=>{console.error('Manager browser fixture stopped:',e.name);process.exitCode=1;});
