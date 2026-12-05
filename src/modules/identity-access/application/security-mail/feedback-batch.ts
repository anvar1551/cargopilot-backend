import type {Pool} from 'pg';
import {consumeTrustedSqsFeedback,type FeedbackConfig} from './store';
export type FeedbackMessage={body:string;receipt:string;id?:string};
export type FeedbackQueue={readonly arn:string;receive(options:{maxMessages:5;waitSeconds:20;visibilitySeconds:60},signal?:AbortSignal):Promise<FeedbackMessage[]>;acknowledge(receipt:string):Promise<void>;changeVisibility?(receipt:string,seconds:number):Promise<void>};
export class FeedbackInfrastructureUnavailable extends Error{constructor(){super('Feedback infrastructure unavailable');this.name='FeedbackInfrastructureUnavailable';}}
export function isStorageFailure(error:unknown){const code=(error as {code?:unknown})?.code;return typeof code==='string'&&(/^[0-9A-Z]{5}$/.test(code)||/^(ECONN|ETIMEDOUT|EPIPE|ENOTFOUND)/.test(code));}
export type BatchOptions={signal?:AbortSignal;preserve?:(message:FeedbackMessage)=>Promise<boolean>;leaseIntervalMs?:number;leaseLimitMs?:number};
export async function runFeedbackBatch(queue:FeedbackQueue,pool:Pool,config:FeedbackConfig,options?:BatchOptions){
 if(queue.arn!==`arn:aws:sqs:${config.region}:${config.accountId}:cargopilot-security-feedback`)throw Error('Feedback queue source rejected');
 if(options?.signal?.aborted)return{received:0,processed:0,unconfirmed:0};
 const messages=await queue.receive({maxMessages:5,waitSeconds:20,visibilitySeconds:60},options?.signal);
 if(messages.length>5)throw Error('Feedback batch bound');
 const result={received:messages.length,processed:0,unconfirmed:0};let leaseFailed=false,renewing:Promise<void>|undefined;
 const held=new Set(messages.map(m=>m.receipt)),started=Date.now();
 const timer=options&&queue.changeVisibility&&messages.length?setInterval(()=>{
  if(renewing||options.signal?.aborted)return;
  if(Date.now()-started>=(options.leaseLimitMs??120000)){leaseFailed=true;return;}
  renewing=(async()=>{for(const receipt of [...held])await queue.changeVisibility!(receipt,60);})().catch(()=>{leaseFailed=true;}).finally(()=>{renewing=undefined;});
 },options.leaseIntervalMs??20000):undefined;
 try{for(const message of messages){
  if(options?.signal?.aborted||leaseFailed)break;
  if(options?.preserve&&await options.preserve(message)){result.unconfirmed++;held.delete(message.receipt);continue;}
  try{await consumeTrustedSqsFeedback(pool,message.body,config);}
  catch(error){result.unconfirmed++;held.delete(message.receipt);if(isStorageFailure(error))throw new FeedbackInfrastructureUnavailable();continue;}
  // A committed event may be replayed; never acknowledge when the lease or shutdown is uncertain.
  if(options?.signal?.aborted||leaseFailed)break;
  try{await queue.acknowledge(message.receipt);result.processed++;held.delete(message.receipt);}
  catch{throw new FeedbackInfrastructureUnavailable();}
 }
 if(leaseFailed)throw new FeedbackInfrastructureUnavailable();return result;
 }finally{if(timer)clearInterval(timer);if(renewing)await renewing;}
}
