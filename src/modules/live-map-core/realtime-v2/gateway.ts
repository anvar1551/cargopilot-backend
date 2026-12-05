import type {FastifyRequest,FastifyReply} from 'fastify';
import jwt from 'jsonwebtoken';
import {createHash} from 'crypto';
import {parseManagerQuery} from '../application/manager-location-projection';
import {managerAdmission,managerPresentation,managerWorkCurrent,managerLive,confirmLiveShifts,managerView,type LiveRead} from '../application/manager-live-read';
import {hasLiveAccessSession,isBoundAccessSession} from '../../identity-access/application/access-session';
import {locationStore,locationV2} from './runtime';
import {locationTickMs,locationAuthMs,locationPresentationMs} from './bounds';
import {LOCATION_LIMITS} from './store';

// Single-flight only, not a timed positive authorization cache. Identical viewers
// share overlapping authoritative work; completed promises are immediately removed.
let pendingAdmissions=0;
const liveConnections=new Set<()=>void>();
export function closeLocationStreams(){for(const close of liveConnections)close();}
const reads=new Map<string,Promise<unknown>>();
export function compareStreamIds(a:string,b:string){const x=a.split('-').map(BigInt),y=b.split('-').map(BigInt);return x[0]===y[0]?(x[1]<y[1]?-1:x[1]>y[1]?1:0):x[0]<y[0]?-1:1;}
export const gatewayStats={connections:0,reconnects:0,authoritativeReads:0,sharedReads:0,resyncs:0,slowClosures:0,events:0};
async function shared<T>(header:string,kind:string,load:()=>Promise<T>):Promise<T>{
 const key=createHash('sha256').update(header+'|'+kind).digest('hex'),existing=reads.get(key);if(existing){gatewayStats.sharedReads++;return existing as Promise<T>;}
 if(reads.size>=32)throw Object.assign(Error('Location admission busy'),{statusCode:429});const work=load();reads.set(key,work);void work.finally(()=>{if(reads.get(key)===work)reads.delete(key);}).catch(()=>{});return work;
}
async function security(actor:any,header:string){return shared(header,'security',async()=>{const started=Date.now();const claims=jwt.verify(header.slice(7),process.env.JWT_SECRET!) as unknown;if(!isBoundAccessSession(claims)||!await hasLiveAccessSession(claims))throw Error('Access unavailable');gatewayStats.authoritativeReads++;const result=await managerAdmission(actor);return {...result,checkedFrom:started};});}
async function bounded<T>(work:Promise<T>,ms:number){let timeout:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([work,new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(Error('Authorization deadline exceeded')),ms);})]);}finally{if(timeout)clearTimeout(timeout);}}
export async function locationStream(req:FastifyRequest,reply:FastifyReply){
 if(!locationV2())return reply.code(404).send({code:'LOCATION_STREAM_NOT_ENABLED'});
 if(gatewayStats.connections+pendingAdmissions>=64)return reply.code(429).send({code:'LOCATION_CONNECTION_LIMIT'});
 pendingAdmissions++;let admitted=false,ownedReader:ReturnType<Awaited<ReturnType<typeof locationStore>>['reader']>|undefined;try{
 const raw={...(req.query as Record<string,unknown>)};const cursor=String(req.headers['last-event-id']??raw.cursor??'');delete raw.cursor;if(cursor.length>128)throw Object.assign(Error('Invalid cursor'),{statusCode:400});const query=parseManagerQuery(raw).query,actor=req.user!,header=req.headers.authorization!;
 const initial=await bounded(security(actor,header),locationAuthMs());
 const store=await locationStore(),owner={tenantId:actor.tenantId!,companyId:actor.companyId!,membershipId:actor.companyMembershipId!};
 const keys=store.keys(owner),epoch=await store.epoch(owner);
 const reader=store.reader();ownedReader=reader;reader.on('error',()=>{});try{await reader.connect();}catch{reader.disconnect();throw Object.assign(Error('Stream reader unavailable'),{statusCode:503});}let closed=false,deliveryDeadline=Date.now()+1000,securityDeadline=initial.checkedFrom+locationTickMs()+locationAuthMs();
 const close=(force=false)=>{if(closed)return;closed=true;reader.disconnect();if(force){reply.raw.destroy();return;}reply.raw.end();const timer=setTimeout(()=>{if(!reply.raw.writableFinished)reply.raw.destroy();},1000);timer.unref();reply.raw.once('finish',()=>clearTimeout(timer));reply.raw.once('close',()=>clearTimeout(timer));};
 const responseHeaders:import('http').OutgoingHttpHeaders={};for(const [name,value]of Object.entries(reply.getHeaders()))if(value!==undefined)responseHeaders[name]=typeof value==='string'||typeof value==='number'?value:[...value];
 reply.hijack();reply.raw.writeHead(200,{...responseHeaders,'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});reply.raw.flushHeaders();pendingAdmissions--;admitted=true;gatewayStats.connections++;liveConnections.add(close);
 const send=async(event:string,data:unknown,id?:string)=>{if(closed)return false;if(!['resync','health'].includes(event)&&(Date.now()>deliveryDeadline||Date.now()>securityDeadline)){gatewayStats.resyncs++;reply.raw.write('event: resync\ndata: {"reason":"delivery-deadline"}\n\n');close();return false;}const message=`${id?'id: '+id+'\n':''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;if(Buffer.byteLength(message)>262144||reply.raw.writableLength>262144){gatewayStats.slowClosures++;close(true);return false;}const writable=reply.raw.write(message);gatewayStats.events++;if(!writable){const drained=await new Promise<boolean>(resolve=>{let timer:ReturnType<typeof setTimeout>;const finish=(ok:boolean)=>{clearTimeout(timer);reply.raw.off('drain',drain);reply.raw.off('close',stop);resolve(ok);};const drain=()=>finish(true),stop=()=>finish(false);timer=setTimeout(()=>finish(false),1000);reply.raw.once('drain',drain);reply.raw.once('close',stop);});if(!drained){gatewayStats.slowClosures++;close(true);return false;}}return true;};
 req.raw.on('close',close);reply.raw.on('error',close);
 let last='0-0',lastHealth=Date.now(),lastPresentation=Date.now();
 let watchdogFired=false;const watchdog=setInterval(()=>{if(!closed&&!watchdogFired&&Date.now()>securityDeadline){watchdogFired=true;gatewayStats.resyncs++;void send('resync',{reason:'security-recheck-deadline'}).catch(()=>{}).finally(()=>close());}},100);watchdog.unref();
 try{
  const tail=await store.commands.xrevrange(keys[3],'+','-','COUNT',1);last=tail[0]?.[0]??'0-0';
  if(cursor){gatewayStats.reconnects++;const parts=cursor.split('|');const oldest=await store.commands.xrange(keys[3],'-','+','COUNT',1);const valid=parts.length===2&&parts[0]===epoch&&/^\d+-\d+$/.test(parts[1])&&(!oldest.length||compareStreamIds(parts[1],oldest[0][0])>=0)&&compareStreamIds(parts[1],last)<=0&&BigInt(parts[1].split('-')[0])>=BigInt(Date.now()-store.limits.streamAgeMs);if(valid)last=parts[1];else{gatewayStats.resyncs++;await send('resync',{reason:'cursor-or-epoch-gap'});}}

  let admission=initial;
  let presentation=await bounded(shared(header,'presentation:'+admission.stamp,()=>managerPresentation(admission)),locationAuthMs());
  let live:Map<string,LiveRead>=await bounded(managerLive(admission,admission.rows.map(r=>r.id)),locationAuthMs());
  let current=await bounded(security(actor,header),locationAuthMs());if(current.stamp!==admission.stamp)throw Error('Location admission changed');admission=current;securityDeadline=current.checkedFrom+locationTickMs()+locationAuthMs();
  let previous=managerView(admission,presentation,live,query);deliveryDeadline=Date.now()+1000;await send('snapshot',{...previous,stream:{version:2,epoch,cursor:last}},epoch+'|'+last);
  while(!closed){
   const tick=locationTickMs(),nextTick=Date.now()+tick-(Date.now()%tick);
   const events=await bounded(reader.xread('COUNT',LOCATION_LIMITS.readBatch,'BLOCK',Math.max(1,nextTick-Date.now()),'STREAMS',keys[3],last),tick+LOCATION_LIMITS.commandMs) as [string,[string,string[]][]][]|null;
   if(closed)break;if(Date.now()<nextTick)await new Promise(resolve=>setTimeout(resolve,nextTick-Date.now()));if(closed)break;
   current=await bounded(security(actor,header),locationAuthMs());if(closed)break;securityDeadline=current.checkedFrom+tick+locationAuthMs();
   if(await store.commands.get(keys[0])!==epoch){gatewayStats.resyncs++;await send('resync',{reason:'stream-epoch-changed'});break;}
   // Drain only bounded, coordinate-free notifications. Overflow always resyncs.
   let batch=events?.[0]?.[1]??[];const changedIds=new Set<string>(current.rows.filter(r=>{const old=admission.rows.find(d=>d.id===r.id);return !old||old.shiftId!==r.shiftId||String(old.endedAt)!==String(r.endedAt);}).map(r=>r.id));let backlog=false;
   for(let n=0;n<4;n++){for(const [id,fields]of batch){last=id;const index=fields.indexOf('driver');if(index>=0)changedIds.add(fields[index+1]);}if(changedIds.size>LOCATION_LIMITS.pendingDrivers){backlog=true;break;}if(batch.length<LOCATION_LIMITS.readBatch)break;batch=await store.commands.xrange(keys[3],'('+last,'+','COUNT',LOCATION_LIMITS.readBatch);if(n===3&&batch.length)backlog=true;}
   if(backlog){gatewayStats.resyncs++;await send('resync',{reason:'pending-driver-bound'});break;}
   const refresh=current.stamp!==admission.stamp||Date.now()-lastPresentation>=locationPresentationMs()||!await bounded(shared(header,'work-admission:'+current.stamp+':'+presentation.at,()=>managerWorkCurrent(current,presentation)),locationAuthMs());
   if(refresh){presentation=await bounded(shared(header,'presentation:'+current.stamp,()=>managerPresentation(current)),locationAuthMs());lastPresentation=Date.now();const checked=await bounded(security(actor,header),locationAuthMs());if(checked.stamp!==current.stamp)throw Error('Presentation authority changed');current=checked;securityDeadline=current.checkedFrom+tick+locationAuthMs();for(const r of current.rows)changedIds.add(r.id);}
   admission=current;
   for(const id of live.keys())if(!admission.rows.some(r=>r.id===id&&r.shiftId&&!r.endedAt))live.delete(id);
   if(changedIds.size){const updates=await bounded(managerLive(admission,[...changedIds],refresh?'snapshot':'event'),locationAuthMs());for(const [id,state]of updates)live.set(id,state);}
   if(await store.commands.get(keys[0])!==epoch)throw Error('Redis epoch changed during read');
   const next=managerView(admission,presentation,live,query);
   const changed=next.drivers.filter(d=>JSON.stringify(d)!==JSON.stringify(previous.drivers.find(old=>old.key===d.key))),removed=previous.drivers.filter(d=>!next.drivers.some(n=>n.key===d.key));
   if(changed.length+removed.length>LOCATION_LIMITS.pendingDrivers){gatewayStats.resyncs++;await send('resync',{reason:'pending-driver-bound'});break;}
   // Final batched end check fences positions read concurrently with a durable End.
   if(changedIds.size){const stillActive=await bounded(confirmLiveShifts(admission,[...changedIds]),locationAuthMs());if(admission.rows.some(r=>changedIds.has(r.id)&&r.shiftId&&!r.endedAt&&!stillActive.has(r.shiftId)))throw Error('Shift ended during live read');}
   deliveryDeadline=Date.now()+1000;
   for(const d of removed)await send('remove',{key:d.key},epoch+'|'+last);
   for(const driver of changed){const old=previous.drivers.find(d=>d.key===driver.key);await send(!driver.shift||!driver.position?'remove':old?.sampleKey===driver.sampleKey?'contact':'position',{version:2,key:driver.key,driver},epoch+'|'+last);}
   if(changed.length||removed.length||refresh){const {drivers:_drivers,...metadata}=next;await send('view',metadata,epoch+'|'+last);}previous=next;
   if(Date.now()-lastHealth>=LOCATION_LIMITS.healthMs){await send('health',{connected:true,at:new Date().toISOString()},epoch+'|'+last);lastHealth=Date.now();}
  }
 }catch{if(!closed)await send('resync',{reason:'dependency-or-authority-unavailable'});}finally{clearInterval(watchdog);req.raw.off('close',close);close();gatewayStats.connections--;liveConnections.delete(close);}
 }finally{if(!admitted){pendingAdmissions--;ownedReader?.disconnect();}}
}
