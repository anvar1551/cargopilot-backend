import nodemailer from 'nodemailer';
import {assertSecurityMailReady} from './readiness';
import {mailStore, type MailStore} from './store';

export type SmtpConfig={host:string;port:number;user:string;pass:string;from:string;replyTo?:string};
export class MailUnconfirmed extends Error { constructor(){super('SECURITY_MAIL_DELIVERY_UNCONFIRMED');} }
export function validatedReplyTo(value:string|undefined){
 if(value===undefined||value==='')return undefined;
 if(value.length>254||!/^[-a-zA-Z0-9.!#$%&'*+/=?^_`{|}~]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z]{2,63}$/.test(value))throw Error('Invalid security Reply-To');
 return value;
}
/** A durable reservation precedes SMTP. Unknown outcomes never cause another SMTP transaction. */
export async function sendSecuritySmtp(config:SmtpConfig,mail:{id:string;to:string;subject:string;text:string},
 dependencies?:{store:MailStore;createTransport?:typeof nodemailer.createTransport;assertReady?:()=>void}){
 const ready=dependencies?.assertReady??assertSecurityMailReady;ready();
 const replyTo=validatedReplyTo(config.replyTo),store=dependencies?.store??mailStore();
 const prior=await store.reserve(mail.id,mail.to);
 if(prior==='accepted')return; // Lost application response: return the original acceptance without resending.
 if(prior!=='reserved')throw new MailUnconfirmed();
 const transport=(dependencies?.createTransport??nodemailer.createTransport)({host:config.host,port:config.port,secure:config.port===465,
  requireTLS:true,auth:{user:config.user,pass:config.pass},tls:{rejectUnauthorized:true},logger:false,debug:false,
  disableFileAccess:true,disableUrlAccess:true,connectionTimeout:5000,greetingTimeout:5000,socketTimeout:10000});
 try{
  ready();
  const result=await transport.sendMail({from:config.from,to:mail.to,...(replyTo?{replyTo}:{}),subject:mail.subject,text:mail.text});
  // SES assigns its own message ID. Do not use Nodemailer's RFC Message-ID for feedback correlation.
  const id=String(result.response??'').match(/^250\s+Ok\s+([A-Za-z0-9_-]{1,200})\s*$/i)?.[1];
  if(!id||result.rejected?.length||!result.accepted?.some(a=>String(a).toLowerCase()===mail.to.toLowerCase()))throw new MailUnconfirmed();
  await store.accept(mail.id,id);
 }catch{throw new MailUnconfirmed();}finally{transport.close();}
}
