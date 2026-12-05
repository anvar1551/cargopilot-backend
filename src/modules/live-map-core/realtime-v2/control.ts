import {randomUUID} from 'crypto';
import type {Prisma} from '@prisma/client';
import {locationStore} from './runtime';
import type {TrackingContext} from '../application/shift-contract';
type Tx=Prisma.TransactionClient;
export async function enqueueControl(tx:Tx,c:TrackingContext,operationId:string,shiftId:string,kind:'start'|'end'){
 await tx.$executeRaw`INSERT INTO "LocationControlOutbox"("tenantId","companyId","membershipId","operationId","shiftId",kind) VALUES(${c.tenantId}::uuid,${c.companyId}::uuid,${c.companyMembershipId}::uuid,${operationId}::uuid,${shiftId}::uuid,${kind})`;
}
export type Claim={tenantId:string;companyId:string;membershipId:string;operationId:string;shiftId:string;kind:'start'|'end';claimToken:string;attempts:number};
/** Each transition is fenced by both the current claim and its unexpired lease. */
export async function claimControl(db:Tx,leaseMs=5000):Promise<Claim|null>{
 const token=randomUUID();const rows=await db.$queryRaw<Claim[]>`WITH candidate AS (SELECT "tenantId","companyId","membershipId","operationId" FROM "LocationControlOutbox" WHERE "deliveredAt" IS NULL AND attempts<20 AND "nextAttemptAt"<=clock_timestamp() AND ("leaseUntil" IS NULL OR "leaseUntil"<=clock_timestamp()) ORDER BY "nextAttemptAt","createdAt","operationId" FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE "LocationControlOutbox" c SET "claimToken"=${token}::uuid,"leaseUntil"=clock_timestamp()+(${leaseMs}*interval '1 millisecond'),attempts=c.attempts+1 FROM candidate p WHERE c."tenantId"=p."tenantId" AND c."companyId"=p."companyId" AND c."membershipId"=p."membershipId" AND c."operationId"=p."operationId" AND c."deliveredAt" IS NULL RETURNING c.*`;
 return rows[0]??null;
}
export async function finishControl(db:Tx,c:Claim,success:boolean){
 const delay=Math.min(30000,500*2**Math.min(c.attempts,6));
 return success?db.$executeRaw`UPDATE "LocationControlOutbox" SET "deliveredAt"=clock_timestamp(),"claimToken"=NULL,"leaseUntil"=NULL,"lastErrorCode"=NULL WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.membershipId}::uuid AND "operationId"=${c.operationId}::uuid AND "claimToken"=${c.claimToken}::uuid AND "leaseUntil">clock_timestamp() AND "deliveredAt" IS NULL`:
 db.$executeRaw`UPDATE "LocationControlOutbox" SET "nextAttemptAt"=clock_timestamp()+(${delay}*interval '1 millisecond'),"claimToken"=NULL,"leaseUntil"=NULL,"lastErrorCode"='LOCATION_CONTROL_UNAVAILABLE' WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.membershipId}::uuid AND "operationId"=${c.operationId}::uuid AND "claimToken"=${c.claimToken}::uuid AND "leaseUntil">clock_timestamp() AND "deliveredAt" IS NULL`;
}
/** Notifications never open sessions. Every replay reloads durable state rather than trusting event order. */
export async function deliverControl(db:Tx,c:Claim){
 const rows=await db.$queryRaw<{endedAt:Date|null}[]>`SELECT "endedAt" FROM "DriverTrackingShift" WHERE id=${c.shiftId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.membershipId}::uuid`;
 if(!rows.length)throw Error('Missing durable control source');
 if(rows[0].endedAt){const store=await locationStore();await store.close(c,c.shiftId);}
 // An active start is deliberately a no-op: only fresh authoritative negotiation
 // may open a generation. Delayed start/end publication cannot reopen anything.
}

/** Unchanged owner-operation replay can requeue exhausted delivery, never a live lease. */
export async function requeueExhausted(tx:Tx,c:TrackingContext,operationId:string){
 return tx.$executeRaw`UPDATE "LocationControlOutbox" SET attempts=0,"claimToken"=NULL,"leaseUntil"=NULL,"nextAttemptAt"=clock_timestamp(),"lastErrorCode"=NULL WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid AND "operationId"=${operationId}::uuid AND "deliveredAt" IS NULL AND attempts>=20 AND ("leaseUntil" IS NULL OR "leaseUntil"<=clock_timestamp())`;
}
