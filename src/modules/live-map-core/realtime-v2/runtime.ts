import Redis from 'ioredis';
import {locationBounds} from './bounds';
import {LocationStore,LOCATION_LIMITS} from './store';
export const locationV2=()=>process.env.LOCATION_TRANSPORT_V2_ENABLED==='true';
let validated=false;
let connection:Redis|undefined,connecting:Promise<unknown>|undefined,store:LocationStore|undefined;
export async function locationStore(){
 if(!locationV2()||!process.env.LOCATION_REDIS_URL)throw Object.assign(Error('Location transport unavailable'),{statusCode:503,code:'LOCATION_REDIS_UNAVAILABLE'});
 if(!connection){connection=new Redis(process.env.LOCATION_REDIS_URL,{lazyConnect:true,enableOfflineQueue:false,maxRetriesPerRequest:0,connectTimeout:1000,commandTimeout:LOCATION_LIMITS.commandMs});connection.on('error',()=>{validated=false;});connection.on('end',()=>{validated=false;});connection.on('reconnecting',()=>{validated=false;});store=new LocationStore(connection,process.env.LOCATION_REDIS_PREFIX||'cp-location-v2',locationBounds());}
 if(connection.status!=='ready'){if(!connecting)connecting=connection.connect().finally(()=>{connecting=undefined;});try{await connecting;}catch{throw Object.assign(Error('Location transport unavailable'),{statusCode:503,code:'LOCATION_REDIS_UNAVAILABLE'});}}
 if(!validated){const memory=await connection.info('memory');if(!/^maxmemory_policy:noeviction\r?$/m.test(memory)||!/^maxmemory:[1-9][0-9]*\r?$/m.test(memory))throw Object.assign(Error('Bounded noeviction Redis configuration required'),{statusCode:503,code:'LOCATION_REDIS_CONFIGURATION_REQUIRED'});validated=true;}
 return store!;
}
export function disposeLocationStore(){connection?.disconnect();connection=undefined;store=undefined;connecting=undefined;validated=false;}
