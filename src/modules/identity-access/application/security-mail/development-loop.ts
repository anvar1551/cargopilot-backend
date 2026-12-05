import type {Pool} from 'pg';
import type {FeedbackConfig} from './store';
import {runFeedbackBatch,type FeedbackQueue,type BatchOptions} from './feedback-batch';
export type DevelopmentStatus={state:'READY'|'HEALTHY'|'WAITING'|'STOPPED'|'ACTION_NEEDED';polls:number;processed:number;unconfirmed:number;updatedAt:string;reason?:'storage'|'transport'|'credential_expiry'|'processing';backoffSeconds?:number};
export async function runDevelopmentLoop(d:{queue:FeedbackQueue;pool:Pool;config:FeedbackConfig;signal:AbortSignal;preflight:()=>Promise<void>;credentialValid:()=>boolean;emit:(s:DevelopmentStatus)=>void;preserve?:BatchOptions['preserve'];wait:(ms:number,signal:AbortSignal)=>Promise<void>;maxPolls?:number}){
 let polls=0,processed=0,unconfirmed=0,failures=0,ready=false;const status=(state:DevelopmentStatus['state'],extra:Partial<DevelopmentStatus>={})=>d.emit({state,polls,processed,unconfirmed,updatedAt:new Date().toISOString(),...extra});
 try{while(!d.signal.aborted&&polls<(d.maxPolls??Infinity)){
  if(!d.credentialValid()){status('ACTION_NEEDED',{reason:'credential_expiry'});throw Error('Development credential expired');}
  try{await d.preflight();}catch{failures++;const delay=Math.min(60,5*2**Math.min(failures-1,4));status('WAITING',{reason:'storage',backoffSeconds:delay});await d.wait(delay*1000,d.signal);continue;}
  if(d.signal.aborted)break;if(!ready){status('READY');ready=true;}
  const deadline=new AbortController(),timeout=setTimeout(()=>deadline.abort(),120000),signal=AbortSignal.any([d.signal,deadline.signal]);
  try{const result=await runFeedbackBatch(d.queue,d.pool,d.config,{signal,preserve:d.preserve});polls++;processed+=result.processed;unconfirmed+=result.unconfirmed;failures=0;
   status('HEALTHY',result.unconfirmed?{reason:'processing'}:{});
   if(result.unconfirmed)await d.wait(5000,d.signal);
  }catch{if(d.signal.aborted)break;failures++;const delay=Math.min(60,5*2**Math.min(failures-1,4));status('WAITING',{reason:'transport',backoffSeconds:delay});await d.wait(delay*1000,d.signal);}
  finally{clearTimeout(timeout);}
 }}finally{status('STOPPED');}
}
