import type {Prisma} from '@prisma/client';
import {AsyncLocalStorage} from 'node:async_hooks';
/** Optional in-process diagnostic observer. No request/body/SQL/identity is logged.
 * The disposable benchmark installs it; normal requests retain no measurements. */
export type DiscoveryObserver={run<T>(phase:string,work:()=>Promise<T>,transaction?:Prisma.TransactionClient):Promise<T>};
const observers=new AsyncLocalStorage<DiscoveryObserver>();
export const observeDiscovery=<T>(observer:DiscoveryObserver,work:()=>Promise<T>)=>observers.run(observer,work);
export const discoveryPhase=<T>(phase:string,work:()=>Promise<T>,transaction?:Prisma.TransactionClient):Promise<T>=>observers.getStore()?.run(phase,work,transaction)??work();
