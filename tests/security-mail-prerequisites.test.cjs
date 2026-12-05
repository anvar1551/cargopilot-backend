const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
require('ts-node/register/transpile-only');
const {sendSecuritySmtp:rawSendSecuritySmtp,validatedReplyTo}=require('../src/modules/identity-access/application/security-mail/smtp');
const sendSecuritySmtp=(c,m,d)=>rawSendSecuritySmtp(c,m,{...d,assertReady:()=>{}});
const config={host:'email-smtp.eu-central-1.amazonaws.com',port:587,user:'fixture',pass:'fixture',from:'Security <security@example.invalid>',replyTo:'monitored@example.invalid'};
const mail=()=>({id:randomUUID(),to:'test@example.invalid',subject:'fixture',text:'harmless fixture'});
function ledger(){const rows=new Map();return{rows,reserve:async(id,to)=>{const old=rows.get(id);if(old)return old.state;rows.set(id,{state:'uncertain',to});return'reserved';},accept:async(id,ses)=>{rows.get(id).state='accepted';rows.get(id).ses=ses;}};}
test('Reply-To accepts only a single plain address; CRLF/list/display-name injection denied',()=>{
 assert.equal(validatedReplyTo('monitored@example.invalid'),'monitored@example.invalid');assert.equal(validatedReplyTo(undefined),undefined);
 for(const value of ['a@b.com\r\nBcc:c@d.com','a@b.com,c@d.com','Name <a@b.com>','bad', 'a'.repeat(255)])assert.throws(()=>validatedReplyTo(value));
});
test('shared SMTP preserves TLS and Reply-To; concurrent/lost-response retries send once',async()=>{
 const store=ledger(),m=mail();let sent=0;
 const createTransport=options=>{assert.equal(options.requireTLS,true);assert.equal(options.secure,false);assert.equal(options.tls.rejectUnauthorized,true);assert.equal(options.logger,false);assert.equal(options.debug,false);
  return{close(){},async sendMail(payload){sent++;assert.equal(payload.replyTo,config.replyTo);await new Promise(r=>setTimeout(r,10));return{accepted:[m.to],rejected:[],response:'250 Ok ses-fixture-1'};}};};
 await Promise.allSettled([sendSecuritySmtp(config,m,{store,createTransport}),sendSecuritySmtp(config,m,{store,createTransport})]);
 await sendSecuritySmtp(config,m,{store,createTransport});assert.equal(sent,1);assert.equal(store.rows.get(m.id).state,'accepted');
});
test('ambiguous SMTP error, suppressed recipient, missing ledger and lost DB acceptance never cause resend',async()=>{
 for(const scenario of ['smtp','persistence','missing-id']){
  const store=ledger(),m=mail();let sent=0;if(scenario==='persistence')store.accept=async()=>{throw Error('fixture DB failure');};
  const createTransport=()=>({close(){},async sendMail(){sent++;if(scenario==='smtp')throw Error('fixture sensitive error must not escape');return{accepted:[m.to],rejected:[],response:scenario==='missing-id'?'250 unexpected':'250 Ok fixture-ses'};}});
  await assert.rejects(sendSecuritySmtp(config,m,{store,createTransport}),/SECURITY_MAIL_DELIVERY_UNCONFIRMED/);
  await assert.rejects(sendSecuritySmtp(config,m,{store,createTransport}),/SECURITY_MAIL_DELIVERY_UNCONFIRMED/);assert.equal(sent,1);
 }
 let sent=0;const createTransport=()=>{sent++;throw Error('must not construct transport');};
 await assert.rejects(sendSecuritySmtp(config,mail(),{store:{reserve:async()=> 'suppressed'},createTransport}));assert.equal(sent,0);
 await assert.rejects(sendSecuritySmtp(config,mail(),{store:{reserve:async()=>{throw Error('unavailable');}},createTransport}));assert.equal(sent,0);
});
test('SQS adapter pins queue/region, bounded receive and exact acknowledgment; no AWS calls',async()=>{
 const {AwsFeedbackQueue}=require('../src/modules/identity-access/application/security-mail/aws-queue');let command;
 const fake={send:async c=>{command=c;return{Messages:[{Body:'fixture',ReceiptHandle:'fixture-receipt'}]};},destroy(){}};
 const config={region:'eu-central-1',accountId:'111111111111',sender:'security@example.invalid',topicArn:'arn:aws:sns:eu-central-1:111111111111:cargopilot-security-feedback'};
 const q=new AwsFeedbackQueue(config,fake);assert.equal((await q.receive({maxMessages:5,waitSeconds:20,visibilitySeconds:60})).length,1);
 assert.equal(command.input.MaxNumberOfMessages,5);assert.equal(command.input.WaitTimeSeconds,20);assert.equal(command.input.VisibilityTimeout,60);assert.match(command.input.QueueUrl,/^https:\/\/sqs.eu-central-1.amazonaws.com\/111111111111\/cargopilot-security-feedback$/);
 await q.acknowledge('fixture-receipt');assert.equal(command.input.ReceiptHandle,'fixture-receipt');q.close();
 assert.throws(()=>new AwsFeedbackQueue({...config,region:'us-east-1'},fake));
 await assert.rejects(new AwsFeedbackQueue(config,{...fake,send:async()=>({Messages:[{}]})}).receive({maxMessages:5,waitSeconds:20,visibilitySeconds:60}));
});
