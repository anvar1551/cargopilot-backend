import 'dotenv/config';
import prisma from '../config/prismaClient';
import {claimControl,deliverControl,finishControl} from '../modules/live-map-core/realtime-v2/control';
import {locationV2,disposeLocationStore} from '../modules/live-map-core/realtime-v2/runtime';

export async function runLocationControlWorker(){
 if(!locationV2()||process.env.LOCATION_CONTROL_WORKER_ENABLED!=='true')throw Error('Explicit location-only worker activation required');
 let stopped=false;const stop=()=>{stopped=true;};process.once('SIGTERM',stop);process.once('SIGINT',stop);
 try{while(!stopped){const claim=await claimControl(prisma);if(!claim){await new Promise(resolve=>setTimeout(resolve,500));continue;}try{await deliverControl(prisma,claim);await finishControl(prisma,claim,true);}catch{await finishControl(prisma,claim,false);}}}
 finally{process.off('SIGTERM',stop);process.off('SIGINT',stop);disposeLocationStore();await prisma.$disconnect();}
}
if(require.main===module)void runLocationControlWorker().catch(()=>{console.error('Location control worker stopped; no location data or credentials logged.');process.exitCode=1;});
