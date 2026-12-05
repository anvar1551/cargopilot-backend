import {LOCATION_LIMITS} from './store';
export type LocationBounds={ [K in keyof typeof LOCATION_LIMITS]:number };
function setting(env:NodeJS.ProcessEnv,key:string,fallback:number,min:number,max:number){const raw=env[key];if(raw==null)return fallback;const n=Number(raw);if(!Number.isSafeInteger(n)||n<min||n>max)throw Error('Invalid bounded location setting: '+key);return n;}
export function locationBounds(env=process.env):LocationBounds{
 const positionMs=setting(env,'LOCATION_POSITION_TTL_MS',180000,1000,600000);
 const streamAgeMs=setting(env,'LOCATION_STREAM_RETENTION_MS',Math.max(300000,positionMs+15000),positionMs+15000,3600000);
 return {...LOCATION_LIMITS,positionMs,streamAgeMs,fenceMs:setting(env,'LOCATION_FENCE_TTL_MS',86400000,positionMs+120000,604800000),streamEntries:setting(env,'LOCATION_STREAM_MAX_ENTRIES',10000,128,100000)};
}
export const locationStaleMs=()=>setting(process.env,'LOCATION_STALE_AFTER_MS',120000,1000,120000);
export const locationTickMs=()=>setting(process.env,'LOCATION_GATEWAY_TICK_MS',1000,100,1000);
export const locationAuthMs=()=>setting(process.env,'LOCATION_AUTH_DEADLINE_MS',2000,250,2000);

export const locationPresentationMs=()=>setting(process.env,'LOCATION_PRESENTATION_REFRESH_MS',30000,5000,60000);
