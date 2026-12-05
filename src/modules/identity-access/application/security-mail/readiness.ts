import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {z} from 'zod';
export function privateJson(file:string){
 if(!path.isAbsolute(file))throw Error('Security mail private configuration unavailable');
 const s=fs.lstatSync(file);
 if(!s.isFile()||s.isSymbolicLink()||s.uid!==process.getuid?.()||(s.mode&0o077)!==0||s.size>32768)throw Error('Security mail private configuration unavailable');
 return JSON.parse(fs.readFileSync(file,'utf8')) as unknown;
}
export function databaseBinding(value:string){
 const u=new URL(value);if(!['postgres:','postgresql:'].includes(u.protocol))throw Error('Mail database context unavailable');
 return createHash('sha256').update(JSON.stringify([u.hostname,u.port||'5432',u.pathname])).digest('hex');
}
const context=z.object({contextId:z.uuid(),databaseBinding:z.string().regex(/^[a-f0-9]{64}$/)});
const policy=context.extend({healthFile:z.string()}).strict();
export function assertSecurityMailReady(){
 try{
  const c=policy.parse(privateJson(process.env.SECURITY_MAIL_READINESS_CONFIG??''));
  if(c.databaseBinding!==databaseBinding(process.env.DATABASE_URL??''))throw Error();
  const h=context.extend({state:z.literal('HEALTHY'),pid:z.number().int().positive(),updatedAt:z.string(),reason:z.undefined().optional()}).passthrough().parse(privateJson(c.healthFile));
  const age=Date.now()-Date.parse(h.updatedAt);
  if(h.contextId!==c.contextId||h.databaseBinding!==c.databaseBinding||!Number.isFinite(age)||age< -1000||age>60000)throw Error();
  process.kill(h.pid,0);
 }catch{throw Error('SECURITY_MAIL_CONSUMER_UNAVAILABLE');}
}
const acceptance=context.extend({recipient:z.email().max(254),maximumAttempts:z.number().int().min(1).max(8)}).strict();
export function acceptancePolicy(){
 const file=process.env.SECURITY_MAIL_ACCEPTANCE_CONFIG;if(!file)return undefined;
 const p=acceptance.parse(privateJson(file));
 if(process.env.NODE_ENV!=='test'||p.databaseBinding!==databaseBinding(process.env.DATABASE_URL??''))throw Error('Mail acceptance context unavailable');
 return p;
}
