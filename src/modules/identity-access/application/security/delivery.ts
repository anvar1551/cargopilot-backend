import {assertSecurityMailReady} from '../security-mail/readiness';
import {sendSecuritySmtp} from '../security-mail/smtp';
import {checkPrivateMailbox} from '../password-recovery/mail';
import {validateRecoveryConfig,type RecoveryConfig} from '../password-recovery/config';
import type {Config} from './config';
export function identityDelivery(origin:string,sink:string,mode=process.env.CARGOPILOT_IDENTITY_DELIVERY_MODE??'private-sink'):Pick<Config,'deliverVerification'|'deliverNotification'|'requireMailReady'>{
 if(mode==='private-sink'){
  if(new URL(origin).hostname!=='localhost'||!sink)throw Error('Private identity delivery unavailable');checkPrivateMailbox(sink);return {};
 }
 if(mode!=='smtp')throw Error('Identity delivery unavailable');
 const config:RecoveryConfig={mode:'smtp',appUrl:origin+'/',smtp:{host:process.env.SECURITY_SMTP_HOST??'',port:Number(process.env.SECURITY_SMTP_PORT),
  user:process.env.SECURITY_SMTP_USER??'',pass:process.env.SECURITY_SMTP_PASSWORD??'',from:process.env.SECURITY_SMTP_FROM??'',replyTo:process.env.SECURITY_SMTP_REPLY_TO}};
 validateRecoveryConfig(config);
 async function send(id:string,to:string,subject:string,text:string){
  await sendSecuritySmtp(config.smtp!,{id,to,subject,text});
 }
 return {requireMailReady:assertSecurityMailReady,deliverVerification:mail=>send(mail.id,mail.to,'Verify your CargoPilot security email',
   `Enter this email-verification code only in CargoPilot. It expires in five minutes and can be used once.\n\n${mail.code}`),
  deliverNotification:mail=>send(mail.id,mail.to,'CargoPilot security notification',`${mail.event}\nRecorded at ${mail.at}. Reference ${mail.referenceId}.\nIf this was not you, use your verified recovery path. No authentication secret is included.`)};
}
