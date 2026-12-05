import {Pool} from 'pg';
import {randomBytes} from 'node:crypto';
import {loadKeys} from '../security/keys';
import {identityDelivery} from '../security/delivery';
import {CompanyControlService} from './service';
import {sendSecuritySmtp} from '../security-mail/smtp';
import {PostgresMailStore} from '../security-mail/store';
import {assertSecurityMailReady} from '../security-mail/readiness';
import {PrivilegedMaintenanceService} from './maintenance';
import {ManagerDelegationService} from './managers';
let runtime:Promise<CompanyControlService>|undefined;
export async function controlRuntime(){
 const mode=process.env.CARGOPILOT_CONTROL_DELIVERY;
 if(process.env.CARGOPILOT_CONTROL_ENABLED!=='true'||!['isolated-sink','smtp'].includes(mode??'')
  ||mode==='smtp'&&process.env.CARGOPILOT_CONTROL_ALLOW_LIVE_DELIVERY!=='true')throw Error('Control plane unavailable');
 if(!runtime)runtime=(async()=>{
  const target=new URL(process.env.CARGOPILOT_CONTROL_DATABASE_URL??''),origin=new URL(process.env.CARGOPILOT_CONTROL_ORIGIN??'');
  const rp=process.env.CARGOPILOT_CONTROL_RP_ID??'',sink=process.env.CARGOPILOT_CONTROL_MAIL_SINK??'';
  if(target.username!=='cp_control_runtime'||origin.protocol!=='https:'||origin.origin!==process.env.CARGOPILOT_CONTROL_ORIGIN
   ||origin.hostname!=='localhost'||rp!=='localhost')throw Error('Isolated control configuration required');
  const pool=new Pool({connectionString:target.toString(),max:5,connectionTimeoutMillis:2000,
   options:'-c statement_timeout=5000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=7000'});
  try{
   const schema=(await pool.query('SELECT version FROM company_control.schema_version')).rows;
   const managers=process.env.CARGOPILOT_MANAGER_DELEGATION_ENABLED==='true';
   if(schema.length!==1||![2,3].includes(schema[0].version)||managers&&schema[0].version!==3)throw Error('Control schema unavailable');
   if(mode==='smtp'){
    const business=new URL(process.env.DATABASE_URL??'');
    if(business.hostname!==target.hostname||business.port!==target.port||business.pathname!==target.pathname)throw Error('Mail consumer ledger context mismatch');
   }
   const live=mode==='smtp'?{send:(mail:{id:string;to:string;subject:string;text:string})=>sendSecuritySmtp({host:process.env.SECURITY_SMTP_HOST??'',
    port:Number(process.env.SECURITY_SMTP_PORT),user:process.env.SECURITY_SMTP_USER??'',pass:process.env.SECURITY_SMTP_PASSWORD??'',
    from:process.env.SECURITY_SMTP_FROM??'',replyTo:process.env.SECURITY_SMTP_REPLY_TO},mail,{store:new PostgresMailStore(pool),assertReady:assertSecurityMailReady})}:undefined;
   const Implementation=managers?ManagerDelegationService:PrivilegedMaintenanceService;
   return new Implementation(pool,{url:target.toString(),run:'application-control',origin:origin.origin,rp,sink,
    ...identityDelivery(origin.origin,sink,mode==='smtp'?'smtp':'private-sink'),csrfKey:randomBytes(32),keys:await loadKeys(process.env.CARGOPILOT_CONTROL_KEYRING??'')},process.env.CARGOPILOT_CONTROL_REVIEWERS_PATH??'',live);
  }catch(e){await pool.end();throw e;}
 })().catch(e=>{runtime=undefined;throw e;});return runtime;
}
