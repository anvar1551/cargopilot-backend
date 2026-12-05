import {z} from 'zod';
import {createHash} from 'crypto';
import {failure} from './shift-contract';
const viewport=z.object({west:z.number().min(-180).max(180),east:z.number().min(-180).max(180),south:z.number().min(-90).max(90),north:z.number().min(-90).max(90)}).strict().refine(v=>v.west<v.east&&v.south<v.north);
export const managerQuery=z.object({page:z.coerce.number().int().min(1).max(1000).default(1),search:z.string().trim().max(80).default(''),status:z.enum(['all','recent','stale','off-shift','no-location']).default('all'),workType:z.enum(['all','pickup','last-mile','linehaul','none','unavailable']).default('all'),viewport:z.string().max(300).optional(),selected:z.string().regex(/^[0-9a-f]{24}$/).optional()}).strict();
export type ManagerWork={kind:'order'|'trip';type:'pickup'|'last-mile'|'linehaul';objectId:string;reference:string;revision:string;label:string;vehicleLabel?:string};
export const locationKey=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,24);
export function parseManagerQuery(raw:unknown){const query=managerQuery.parse(raw);let bounds:z.infer<typeof viewport>|undefined;if(query.viewport){try{bounds=viewport.parse(JSON.parse(query.viewport));}catch{failure('INVALID_VIEWPORT',400);}}return {query,bounds};}
export function selectLocationDrivers<T extends {key:string;name:string;status:string;work:ManagerWork[];workCoverage:string;position:{lat:number;lng:number}|null}>(drivers:T[],raw:unknown){
 const {query:q,bounds:box}=parseManagerQuery(raw);
  if(q.selected&&!drivers.some(d=>d.key===q.selected))failure('DRIVER_NOT_AVAILABLE',404);
  const searched=drivers.filter(d=>d.name.toLowerCase().includes(q.search.toLowerCase())||d.work.some(w=>w.reference.toLowerCase().includes(q.search.toLowerCase())));
  const filtered=searched.filter(d=>(q.status==='all'||d.status===q.status)&&(q.workType==='all'||d.work.some(w=>w.type===q.workType)||(q.workType==='none'&&!d.work.length&&d.workCoverage==='authorized')||(q.workType==='unavailable'&&d.workCoverage!=='authorized')));
 return {counts:Object.fromEntries(['all','recent','stale','off-shift','no-location'].map(s=>[s,s==='all'?searched.length:searched.filter(d=>d.status===s).length])),workCounts:Object.fromEntries(['pickup','last-mile','linehaul'].map(t=>[t,searched.filter(d=>d.work.some(w=>w.type===t)).length])),total:filtered.length,page:q.page,pageSize:30,items:filtered.slice((q.page-1)*30,q.page*30),drivers:filtered.filter(d=>!box||!!d.position&&(d.position.lng>=box.west&&d.position.lng<=box.east&&d.position.lat>=box.south&&d.position.lat<=box.north)),selected:q.selected?drivers.find(d=>d.key===q.selected)??null:null};
}

/** Recognize the existing deny sentinel before issuing a UUID-filtered order query. */
export function orderScopeDenied(where:unknown):boolean{if(!where||typeof where!=='object')return true;const value=where as {id?:unknown;AND?:unknown};if(value.id==='__no_access__')return true;if(value.id&&typeof value.id==='object'&&'in' in value.id&&Array.isArray(value.id.in)&&value.id.in.length===0)return true;const clauses=value.AND?Array.isArray(value.AND)?value.AND:[value.AND]:[];return clauses.some(orderScopeDenied);}
