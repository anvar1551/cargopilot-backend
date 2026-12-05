const fs=require('node:fs/promises'),path=require('node:path'),{Pool}=require('pg');
(async()=>{const task=process.env.CP_CONTROL_PRIVATE_TASK,f=JSON.parse(await fs.readFile(path.join(task,'fixture-context.private.json'),'utf8'));
 if(!/^\/cp_control_[a-f0-9]{12}$/.test(new URL(f.adminUrl).pathname))throw Error('Fixture required');
 const pool=new Pool({connectionString:f.adminUrl});try{
  const keys=(await pool.query('SELECT public_key FROM identity_security.authenticator WHERE user_id=$1 AND enabled ORDER BY id',[f.operator.user])).rows;
  if(keys.length!==2)throw Error('Two virtual fixture credentials required');
  const pins=keys.map(k=>require('node:crypto').createHash('sha256').update(k.public_key.toString('base64')).digest('hex'));
  await pool.query('UPDATE company_control.installation SET hardware_keys=$1 WHERE singleton AND completed_at IS NULL',[JSON.stringify(pins)]);
  await pool.query('INSERT INTO company_control.hardware_review(reference,authorization_id,credential_digests) SELECT $1,authorization_id,$2 FROM company_control.installation WHERE completed_at IS NULL',[require('node:crypto').randomUUID(),JSON.stringify(pins)]);
  console.log('Virtual fixture review pins installed; no physical hardware claim.');
 }finally{await pool.end();}})().catch(()=>{console.error('Fixture pin preparation failed');process.exitCode=1;});

