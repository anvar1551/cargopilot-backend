import {randomUUID,createHash} from 'crypto';
import Redis from 'ioredis';
import type {LocationBounds} from './bounds';

export type Owner={tenantId:string;companyId:string;membershipId:string};
export type Fence={epoch:string;generation:string;shiftId:string;deviceId:string;floor:number;sequence:number;sampleHash?:string;eventId?:string;observed?:number;received?:number;heartbeatAt?:string;closed:boolean};
export type Position={epoch:string;generation:string;shiftId:string;sampleId:string;sequence:number;observedAt:string;receivedAt:string;lat:number;lng:number;accuracyM?:number;eventId?:string};
export const LOCATION_LIMITS={positionMs:180000,fenceMs:86400000,streamEntries:10000,streamAgeMs:300000,readBatch:64,pendingDrivers:64,viewerDrivers:100,readerBlockMs:2000,healthMs:15000,commandMs:500} as const;
const identity=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function checked(v:string){if(!identity.test(v))throw Error('Invalid location owner identity');return v;}
const prelude=`
local epoch=redis.call('GET',KEYS[1]); if not epoch then return {'resync'} end
local raw=redis.call('GET',KEYS[2]); local c=raw and cjson.decode(raw) or nil
`;
// Notifications contain no coordinates. Readers never trust a notification as committed state.
// XADD -> SET candidate with TTL -> single SET control commit. If a later command fails,
// prior commands may remain: readCommitted checks exact commit identity before visibility.
const accept=prelude+`
local p=cjson.decode(ARGV[2]); local now=tonumber(ARGV[3])
if not c or c.closed or c.epoch~=epoch or p.epoch~=epoch or c.generation~=p.generation or c.shiftId~=p.shiftId then return {'fenced'} end
if p.sequence==c.sequence and c.sampleHash==ARGV[4] then return {'duplicate',c.eventId or ''} end
if p.sequence<=c.sequence then return {'older'} end
local observed=tonumber(ARGV[5]); if observed<c.floor or observed<now-120000 or observed>now+15000 or (c.observed and observed<=c.observed) then return {'time'} end
if c.received and now-c.received<1000 then return {'rate'} end
-- Redis scripts may continue writes over maxmemory after a non-DENYOOM first
-- write (e.g. XTRIM). Reserve headroom before any mutation, independently of
-- Redis's command-level OOM refusal. One bounded sample is far below 64 KiB.
local memory=redis.call('INFO','memory')
local used=tonumber(string.match(memory,'used_memory:(%d+)'))
local limit=tonumber(string.match(memory,'maxmemory:(%d+)'))
if not used or not limit or limit<=0 or used+65536>limit then return {'memory'} end
redis.call('XTRIM',KEYS[4],'MINID',tostring(math.max(0,now-tonumber(ARGV[8]))..'-0'))
local event=redis.call('XADD',KEYS[4],'MAXLEN','=',ARGV[7],'*','driver',ARGV[1],'epoch',epoch,'kind','position')
redis.call('PEXPIRE',KEYS[4],ARGV[8])
if ARGV[9]=='after-stream' then return redis.error_reply('INJECTED_AFTER_STREAM') end
p.eventId=event
redis.call('SET',KEYS[3],cjson.encode(p),'PX',ARGV[6])
if ARGV[9]=='after-candidate' then return redis.error_reply('INJECTED_AFTER_CANDIDATE') end
c.sequence=p.sequence;c.sampleHash=ARGV[4];c.eventId=event;c.observed=observed;c.received=now
redis.call('SET',KEYS[2],cjson.encode(c),'PX',ARGV[10])
return {'accepted',event}
`;
const read=prelude+`
if not c or c.closed or c.epoch~=epoch then return {} end
local rawp=redis.call('GET',KEYS[3]); if not rawp then return {} end
local p=cjson.decode(rawp)
if p.epoch~=epoch or p.generation~=c.generation or p.shiftId~=c.shiftId or p.sequence~=c.sequence or p.eventId~=c.eventId then return {} end
return {rawp}
`;
// A presentation read returns contact and position from the same committed fence.
// Acceptance/lifecycle Lua remains unchanged; no raw notification is a position.
const bundle=prelude+`
if not c or c.closed or c.epoch~=epoch then return {} end
local rawp=redis.call('GET',KEYS[3]); if not rawp then return {raw,''} end
local p=cjson.decode(rawp)
if p.epoch~=epoch or p.generation~=c.generation or p.shiftId~=c.shiftId or p.sequence~=c.sequence or p.eventId~=c.eventId then return {raw,''} end
return {raw,rawp,redis.call('PTTL',KEYS[3])}
`;
const bootstrap=prelude+`
local requested=cjson.decode(ARGV[2]); if requested.epoch~=epoch then return {'resync'} end
if c and not c.closed and c.epoch==epoch and c.shiftId==requested.shiftId and c.deviceId==requested.deviceId then return {cjson.encode(c)} end
redis.call('DEL',KEYS[3]); redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3]); return {ARGV[2]}
`;
const close=prelude+`
if not c or c.shiftId~=ARGV[2] or c.closed then return {'unchanged'} end
c.closed=true;redis.call('SET',KEYS[2],cjson.encode(c),'PX',ARGV[6])
redis.call('DEL',KEYS[3])
redis.call('XTRIM',KEYS[4],'MINID',tostring(math.max(0,tonumber(ARGV[4])-tonumber(ARGV[5])))..'-0')
redis.call('XADD',KEYS[4],'MAXLEN','=',ARGV[3],'*','driver',ARGV[1],'epoch',epoch,'kind','remove')
redis.call('PEXPIRE',KEYS[4],ARGV[5])
return {'closed'}
`;
const contact=prelude+`
if not c or c.closed or c.epoch~=epoch or c.shiftId~=ARGV[2] then return {'fenced'} end
redis.call('XTRIM',KEYS[4],'MINID',tostring(math.max(0,tonumber(ARGV[5])-tonumber(ARGV[6])))..'-0')
redis.call('XADD',KEYS[4],'MAXLEN','=',ARGV[4],'*','driver',ARGV[1],'epoch',epoch,'kind','contact')
redis.call('PEXPIRE',KEYS[4],ARGV[6])
c.heartbeatAt=ARGV[3];redis.call('SET',KEYS[2],cjson.encode(c),'PX',ARGV[7]);return {'accepted'}
`;

export class LocationStore {
 constructor(readonly commands:Redis,readonly prefix='cp-location-v2',readonly limits:LocationBounds=LOCATION_LIMITS){}
 keys(o:Owner){const tag=`{${checked(o.tenantId)}:${checked(o.companyId)}}`;const root=`${this.prefix}:${tag}`;return [`${root}:epoch`,`${root}:control:${checked(o.membershipId)}`,`${root}:position:${checked(o.membershipId)}`,`${root}:events`];}
 async epoch(o:Owner){const key=this.keys(o)[0];await this.commands.set(key,randomUUID(),'NX');const value=await this.commands.get(key);if(!value)throw Error('Location epoch unavailable');return value;}
 /** Caller must hold current durable shift/identity admission. Never invoked by sample input. */
 async negotiate(o:Owner,shiftId:string,deviceId:string,now=Date.now()):Promise<Fence>{const epoch=await this.epoch(o);const f:Fence={epoch,generation:randomUUID(),shiftId:checked(shiftId),deviceId:checked(deviceId),floor:now-15000,sequence:0,closed:false};const result=await this.commands.eval(bootstrap,4,...this.keys(o),o.membershipId,JSON.stringify(f),this.limits.fenceMs) as string[];if(result[0]==='resync')throw Error('Location epoch changed');return JSON.parse(result[0]);}
 async accept(o:Owner,p:Position,now=Date.now(),fault?:'after-stream'|'after-candidate'){const {receivedAt:_receivedAt,eventId:_eventId,...original}=p;const hash=createHash('sha256').update(JSON.stringify(original)).digest('hex');return await this.commands.eval(accept,4,...this.keys(o),o.membershipId,JSON.stringify(p),now,hash,Date.parse(p.observedAt),this.limits.positionMs,this.limits.streamEntries,this.limits.streamAgeMs,fault??'',this.limits.fenceMs) as string[];}
 async readCommitted(o:Owner):Promise<Position|null>{const r=await this.commands.eval(read,4,...this.keys(o),o.membershipId) as string[];return r.length&&r[0]!=='resync'?JSON.parse(r[0]):null;}
 async readMany(owners:Owner[]):Promise<{control:Fence|null;position:Position|null;expiresAt?:number}[]>{
  if(owners.length>100||owners.some(o=>o.tenantId!==owners[0].tenantId||o.companyId!==owners[0].companyId))throw Error('Bounded same-company live read required');
  const result:{control:Fence|null;position:Position|null;expiresAt?:number}[]=[];
  for(let start=0;start<owners.length;start+=64){const pipe=this.commands.pipeline();for(const o of owners.slice(start,start+64))pipe.eval(bundle,4,...this.keys(o),o.membershipId);const sentAt=Date.now(),replies=await pipe.exec();if(!replies)throw Error('Live pipeline unavailable');for(const [error,value]of replies){if(error)throw error;const r=value as string[];result.push(!r.length||r[0]==='resync'?{control:null,position:null}:{control:JSON.parse(r[0]),position:r[1]?JSON.parse(r[1]):null,expiresAt:r[1]?sentAt+Number(r[2]):undefined});}}
  return result;
 }
 /** End events never open a session; stale events cannot close a different shift. */
 async close(o:Owner,shiftId:string){return this.commands.eval(close,4,...this.keys(o),o.membershipId,checked(shiftId),this.limits.streamEntries,Date.now(),this.limits.streamAgeMs,this.limits.fenceMs);}
 async heartbeat(o:Owner,shiftId:string){return this.commands.eval(contact,4,...this.keys(o),o.membershipId,checked(shiftId),new Date().toISOString(),this.limits.streamEntries,Date.now(),this.limits.streamAgeMs,this.limits.fenceMs) as Promise<string[]>;}
 async control(o:Owner):Promise<(Fence&{heartbeatAt?:string})|null>{const result=await this.commands.eval(prelude+`if not c or c.closed or c.epoch~=epoch then return {} end;return {raw}`,4,...this.keys(o),o.membershipId) as string[];return result.length&&result[0]!=='resync'?JSON.parse(result[0]):null;}
 reader(){return this.commands.duplicate({commandTimeout:undefined,maxRetriesPerRequest:0,enableOfflineQueue:false,autoResendUnfulfilledCommands:false,retryStrategy:()=>null});}
}
