const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),{execFileSync}=require('node:child_process');
require('ts-node/register/transpile-only');const {Pool}=require('pg');
const {runFeedbackBatch,FeedbackInfrastructureUnavailable}=require('../src/modules/identity-access/application/security-mail/feedback-batch');
const {runDevelopmentLoop}=require('../src/modules/identity-access/application/security-mail/development-loop');
const owner=new Pool({connectionString:process.env.MAIL_TEST_DATABASE_URL,max:2,connectionTimeoutMillis:700}),worker=new Pool({connectionString:process.env.MAIL_TEST_FEEDBACK_URL,max:2,connectionTimeoutMillis:700});owner.on('error',()=>{});worker.on('error',()=>{});
const config={region:'eu-central-1',accountId:'111111111111',sender:'security@example.invalid',topicArn:'arn:aws:sns:eu-central-1:111111111111:cargopilot-security-feedback'},arn='arn:aws:sqs:eu-central-1:111111111111:cargopilot-security-feedback';
async function fixture(){const id=randomUUID(),ses='dev-'+randomUUID(),recipient='dev-'+id+'@example.invalid';await owner.query("INSERT INTO security_mail.attempt(id,recipient,state,ses_id,accepted_at) VALUES($1,$2,'accepted',$3,now())",[id,recipient,ses]);const eventId=randomUUID();return{id,eventId,body:JSON.stringify({Type:'Notification',MessageId:eventId,TopicArn:config.topicArn,Message:JSON.stringify({notificationType:'Delivery',mail:{source:config.sender,sendingAccountId:config.accountId,messageId:ses,destination:[recipient]},delivery:{recipients:[recipient]}})})};}
test('manual consumer disposable PostgreSQL and shutdown regressions',async t=>{
 t.after(async()=>{await owner.end();await worker.end();});
 await t.test('actual DB outage pauses receives; recovery commits before acknowledgment and exits cleanly',async()=>{
  const f=await fixture(),abort=new AbortController(),states=[];let receives=0,restarted=false;
  execFileSync(process.env.MAIL_TEST_DOCKER,['stop','--time','1',process.env.MAIL_TEST_CONTAINER],{stdio:'ignore'});
  try{await runDevelopmentLoop({queue:{arn,receive:async()=>{receives++;assert.equal(restarted,true);return[{body:f.body,receipt:'held'}];},acknowledge:async()=>{assert.equal((await owner.query('SELECT count(*)::int n FROM security_mail.feedback WHERE id=$1',[f.eventId])).rows[0].n,1);abort.abort();}},pool:worker,config,signal:abort.signal,credentialValid:()=>true,preflight:async()=>{await worker.query('SELECT 1');},emit:s=>states.push(s),wait:async()=>{assert.equal(receives,0);if(!restarted){execFileSync(process.env.MAIL_TEST_DOCKER,['start',process.env.MAIL_TEST_CONTAINER],{stdio:'ignore'});restarted=true;}for(let i=0;i<50;i++){try{await owner.query('SELECT 1');return;}catch{await new Promise(r=>setTimeout(r,200));}}throw Error('Fixture DB did not recover');}});
  }finally{if(!restarted)execFileSync(process.env.MAIL_TEST_DOCKER,['start',process.env.MAIL_TEST_CONTAINER],{stdio:'ignore'});}
  assert.equal(receives,1);assert.ok(states.some(x=>x.state==='WAITING'&&x.reason==='storage'));assert.equal(states.at(-1).state,'STOPPED');
 });
 await t.test('commit then lost acknowledgment is replayed once with no second feedback row',async()=>{
  const f=await fixture();let acknowledgments=0;const queue={arn,receive:async()=>[{body:f.body,receipt:'held'}],acknowledge:async()=>{throw Error('Simulated lost ack');}};
  await assert.rejects(runFeedbackBatch(queue,worker,config),FeedbackInfrastructureUnavailable);
  assert.equal((await owner.query('SELECT count(*)::int n FROM security_mail.feedback WHERE id=$1',[f.eventId])).rows[0].n,1);
  const result=await runFeedbackBatch({...queue,acknowledge:async()=>{acknowledgments++;}},worker,config);assert.equal(result.processed,1);assert.equal(acknowledgments,1);assert.equal((await owner.query('SELECT count(*)::int n FROM security_mail.feedback WHERE id=$1',[f.eventId])).rows[0].n,1);
 });
 await t.test('abort before receive fetches nothing; retained diagnostic never writes or acknowledges',async()=>{
  const abort=new AbortController();abort.abort();let received=0,ack=0;const queue={arn,receive:async()=>{received++;return[{body:'not business feedback',receipt:'held'}];},acknowledge:async()=>{ack++;}};
  await runFeedbackBatch(queue,worker,config,{signal:abort.signal});assert.equal(received,0);
  await runFeedbackBatch(queue,worker,config,{preserve:async()=>true});assert.equal(received,1);assert.equal(ack,0);
 });
 await t.test('infrastructure failure mid-batch stops processing other held messages',async()=>{
  const f=await fixture();let connects=0,ack=0;const failing={connect:async()=>{connects++;throw Object.assign(Error('fixture'),{code:'ECONNREFUSED'});}};
  await assert.rejects(runFeedbackBatch({arn,receive:async()=>[{body:f.body,receipt:'one'},{body:f.body,receipt:'two'}],acknowledge:async()=>{ack++;}},failing,config),FeedbackInfrastructureUnavailable);assert.equal(connects,1);assert.equal(ack,0);
 });
 await t.test('expired credential stops before queue receive without bypass',async()=>{
  const abort=new AbortController(),states=[];let receives=0;await assert.rejects(runDevelopmentLoop({queue:{arn,receive:async()=>{receives++;return[];},acknowledge:async()=>{}},pool:worker,config,signal:abort.signal,credentialValid:()=>false,preflight:async()=>{},emit:s=>states.push(s),wait:async()=>{}}));assert.equal(receives,0);assert.ok(states.some(x=>x.state==='ACTION_NEEDED'));assert.equal(states.at(-1).state,'STOPPED');
 });
 await t.test('shutdown after a commit leaves acknowledgment for duplicate-safe retry',async()=>{
  const f=await fixture(),abort=new AbortController();let ack=0;const wrapped={connect:async()=>{const c=await worker.connect();return{query:async(...args)=>{const result=await c.query(...args);if(args[0]==='COMMIT')abort.abort();return result;},release:()=>c.release()};}};
  await runFeedbackBatch({arn,receive:async()=>[{body:f.body,receipt:'one'}],acknowledge:async()=>{ack++;}},wrapped,config,{signal:abort.signal});assert.equal(ack,0);assert.equal((await owner.query('SELECT count(*)::int n FROM security_mail.feedback WHERE id=$1',[f.eventId])).rows[0].n,1);
 });
});
