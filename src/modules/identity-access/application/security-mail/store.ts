import {Pool} from 'pg';
import {z} from 'zod';
import {acceptancePolicy} from './readiness';
export interface MailStore{reserve(id:string,recipient:string):Promise<'reserved'|'accepted'|'uncertain'|'suppressed'>;accept(id:string,sesId:string):Promise<void>}
export class PostgresMailStore implements MailStore{
 constructor(readonly pool:Pool){}
 async reserve(id:string,recipient:string){
  z.uuid().parse(id);recipient=z.email().max(254).parse(recipient).toLowerCase();
  const budget=acceptancePolicy();if(budget&&recipient!==budget.recipient.toLowerCase())throw Error('Mail acceptance recipient denied');
   const c=await this.pool.connect();try{await c.query('BEGIN');
   if(budget)await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['mail-acceptance-budget-v1']);
   // Serializes suppression and new sending admission for one recipient, without storing approvals.
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[recipient]);
   const old=(await c.query('SELECT recipient,state FROM security_mail.attempt WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(old){if(old.recipient!==recipient)throw Error('Mail attempt context changed');await c.query('COMMIT');return old.state==='accepted'?'accepted' as const:'uncertain' as const;}
   if(budget){const count=await c.query('SELECT count(*)::int AS n FROM security_mail.attempt');if(count.rows[0].n>=budget.maximumAttempts)throw Error('Mail acceptance budget exhausted');}
   const blocked=(await c.query('SELECT 1 FROM security_mail.suppression WHERE recipient=$1',[recipient])).rowCount;
   await c.query('INSERT INTO security_mail.attempt(id,recipient,state) VALUES($1,$2,$3)',[id,recipient,blocked?'suppressed':'uncertain']);
   await c.query('COMMIT');return blocked?'suppressed' as const:'reserved' as const;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
 async accept(id:string,sesId:string){
  const r=await this.pool.query(`UPDATE security_mail.attempt SET state='accepted',ses_id=$2,accepted_at=clock_timestamp() WHERE id=$1 AND state='uncertain'`,[id,sesId]);
  if(r.rowCount!==1)throw Error('Mail acceptance persistence unavailable');
 }
}
let configured:PostgresMailStore|undefined;
export function mailStore(){
 if(process.env.SECURITY_MAIL_FEEDBACK_MODE!=='postgres')throw Error('Security mail feedback prerequisite unavailable');
 if(!configured)configured=new PostgresMailStore(new Pool({connectionString:process.env.DATABASE_URL,max:2,connectionTimeoutMillis:2000,
  options:'-c statement_timeout=5000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=7000'}));
 return configured;
}
export type FeedbackConfig={topicArn:string;accountId:string;region:string;sender:string};
const addr=z.email().max(254),recipient=z.object({emailAddress:addr}),mail=z.object({messageId:z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
 source:z.string().max(320),sendingAccountId:z.string().regex(/^\d{12}$/),destination:z.array(addr).min(1).max(50)});
const event=z.object({notificationType:z.enum(['Bounce','Complaint','Delivery']),mail,
 bounce:z.object({bounceType:z.enum(['Permanent','Transient','Undetermined']),bouncedRecipients:z.array(recipient).min(1).max(50)}).optional(),
 complaint:z.object({complainedRecipients:z.array(recipient).min(1).max(50)}).optional(),
 delivery:z.object({recipients:z.array(addr).min(1).max(50)}).optional()});
/** Only call for a message received from the exact IAM-restricted SQS queue, never an HTTP body. */
export async function consumeTrustedSqsFeedback(pool:Pool,body:string,config:FeedbackConfig){
 if(Buffer.byteLength(body)>262144)throw Error('Feedback size bound');
 const envelope=z.object({Type:z.literal('Notification'),MessageId:z.uuid(),TopicArn:z.literal(config.topicArn),Message:z.string().max(262144)}).parse(JSON.parse(body));
 if(config.topicArn!==`arn:aws:sns:${config.region}:${config.accountId}:cargopilot-security-feedback`)throw Error('Feedback source configuration');
 const data=event.parse(JSON.parse(envelope.Message));
 const source=data.mail.source.match(/<([^<>]+)>$/)?.[1]??data.mail.source;
 if(data.mail.sendingAccountId!==config.accountId||source.toLowerCase()!==config.sender.toLowerCase())throw Error('Feedback source rejected');
 const recipients=data.notificationType==='Bounce'?data.bounce?.bouncedRecipients.map(r=>r.emailAddress):data.notificationType==='Complaint'?data.complaint?.complainedRecipients.map(r=>r.emailAddress):data.delivery?.recipients;
 if(!recipients||!recipients.length||recipients.some(r=>!data.mail.destination.some(d=>d.toLowerCase()===r.toLowerCase())))throw Error('Feedback recipient context');
 const c=await pool.connect();try{await c.query('BEGIN');
  const prior=await c.query('SELECT 1 FROM security_mail.feedback WHERE id=$1',[envelope.MessageId]);if(prior.rowCount){await c.query('COMMIT');return 'duplicate';}
  const attempt=(await c.query('SELECT id,recipient FROM security_mail.attempt WHERE ses_id=$1',[data.mail.messageId])).rows[0];
  if(!attempt)throw Error('Feedback awaiting correlated acceptance'); // Retry only feedback delivery, never resend mail.
  if(recipients.length!==1||recipients[0].toLowerCase()!==attempt.recipient)throw Error('Feedback attempt context');
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[attempt.recipient]);
  const kind=data.notificationType==='Bounce'?(data.bounce!.bounceType==='Permanent'?'hard-bounce':'soft-bounce'):data.notificationType.toLowerCase();
  await c.query('INSERT INTO security_mail.feedback(id,attempt_id,kind) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[envelope.MessageId,attempt.id,kind]);
  if(kind==='hard-bounce'||kind==='complaint'){
   await c.query(`INSERT INTO security_mail.suppression(recipient,reason) VALUES($1,$2) ON CONFLICT(recipient) DO UPDATE SET reason=CASE WHEN excluded.reason='complaint' THEN 'complaint' ELSE security_mail.suppression.reason END`,[attempt.recipient,kind]);
  }
  await c.query('COMMIT');return kind;
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
