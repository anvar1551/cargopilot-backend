import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import type { PrismaClient, Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import type { OrderActor } from '../orders-core/shared';
import { hasLiveAccessSession, type BoundAccessSession } from '../identity-access/application/access-session';
import { requireTripActor } from '../linehaul-core/access';
import { loadTrip, tripDetailInTransaction } from '../linehaul-core/service';

import { readReceivingInTransaction, receivingReadScope } from '../orders-core/receiving/service';

export type FeedContext = { actor: OrderActor; claims: BoundAccessSession } & (
  { tripId: string; orderId?: never; warehouseId?: never } |
  { tripId?: never; orderId: string; warehouseId: string }
);
type Cursor = { binding: string; seq: string; expires: number };
type Clock = { seq: bigint; floor: bigint };
const denied = () => Object.assign(Error('Freshness unavailable or unauthorized'), { statusCode: 403 });
export class FreshnessFeed {
  constructor(readonly db: PrismaClient, private key: Buffer) {
    if (key.length !== 32) throw Error('Freshness cursor key required');
  }
  private seal(value: Cursor) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const padded = { ...value, seq: BigInt(value.seq).toString().padStart(20, '0') };
    return Buffer.concat([iv, cipher.update(JSON.stringify(padded)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
  }
  private open(raw: string): Cursor {
    if (raw.length > 2048) throw denied();
    const value = Buffer.from(raw, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', this.key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(value.subarray(12, -16)), decipher.final()]).toString());
  }
  async proof(context: FeedContext) {
    const started = Date.now();
    const { actor, claims } = context;
    if (actor.id !== claims.id || actor.tenantId !== claims.tenantId || actor.companyId !== claims.companyId ||
        actor.membershipId !== claims.membershipId || actor.companyMembershipId !== claims.companyMembershipId ||
        actor.tenantMembershipId !== claims.tenantMembershipId) throw denied();
    if (!await hasLiveAccessSession(context.claims)) throw denied();
    const result = await this.db.$transaction(async tx => {
      const current = await tx.userRefreshSession.findFirst({ where: { id: context.claims.sid, revokedAt: null, replacedBySessionId: null }, select: { id: true } });
      if (!current) throw denied();
      if (context.orderId) {
        const scope = await receivingReadScope(tx, actor, context.orderId, context.warehouseId);
        if (!scope) throw Object.assign(Error('Receiving unavailable'), { statusCode: 503 });
        return createHash('sha256').update(JSON.stringify([
          claims.sid, actor.tenantId, actor.companyId, actor.companyMembershipId, 'receiving',
          context.orderId, context.warehouseId, [...(scope.a.permissionCodes ?? [])].sort(),
          (scope.a.scopes ?? []).map(s => [s.scopeType, s.scopeRefId].join(':')).sort(),
        ])).digest('hex');
      }
      const a = await requireTripActor(tx, context.actor, 'linehaul.trip.view');
      await loadTrip(tx, a, context.tripId!);
      return createHash('sha256').update(JSON.stringify([
        context.claims.sid, a.tenantId, a.companyId, a.companyMembershipId, a.grantId,
        a.authorityVersion, [...a.warehouseIds].sort(), context.tripId,
      ])).digest('hex');
    }, { maxWait: 500, timeout: 1500 });
    if (Date.now() - started > 2000) throw Object.assign(Error('Freshness proof deadline exceeded'), { statusCode: 503 });
    if (context.claims.exp * 1000 <= Date.now()) throw denied();
    return result;
  }
  private async clock(tx: Prisma.TransactionClient, context: FeedContext, tripGrant?: string): Promise<Clock> {
    const sid = context.claims.sid;
    let rows: Clock[];
    if (context.orderId) {
      rows = await tx.$queryRaw<Clock[]>`SELECT * FROM freshness.receiving_clock(
        ${sid}::uuid, ${context.orderId}::uuid, ${context.warehouseId}::uuid)`;
    } else {
      const grantId = tripGrant ?? (await requireTripActor(tx, context.actor, 'linehaul.trip.view')).grantId;
      rows = await tx.$queryRaw<Clock[]>`SELECT * FROM freshness.read_clock(
        ${sid}::uuid, ${grantId}::uuid, ${context.tripId}::uuid)`;
    }
    if (!rows[0]) throw denied();
    return rows[0];
  }
  async snapshot(context: FeedContext & { tripId: string }): Promise<{
    data: Awaited<ReturnType<typeof tripDetailInTransaction>>; cursor: string;
  }>;
  async snapshot(context: FeedContext & { orderId: string }): Promise<{
    data: Awaited<ReturnType<typeof readReceivingInTransaction>>; cursor: string;
  }>;
  async snapshot(context: FeedContext): Promise<{
    data: Awaited<ReturnType<typeof tripDetailInTransaction | typeof readReceivingInTransaction>>; cursor: string;
  }>;
  async snapshot(context: FeedContext) {
    const binding = await this.proof(context);
    const result = await this.db.$transaction(async tx => {
      const data = context.orderId
        ? await readReceivingInTransaction(tx, context.actor, context.orderId, context.warehouseId)
        : await tripDetailInTransaction(tx, context.actor, context.tripId!);
      const clock = await this.clock(tx, context);
      return { data, cursor: this.seal({ binding, seq: clock.seq.toString(), expires: Date.now() + 86400000 }) };
    }, { isolationLevel: 'RepeatableRead', maxWait: 1000, timeout: 5000 });
    if (await this.proof(context) !== binding) throw denied();
    return result;
  }
  async reconcile(context: FeedContext, raw: string) {
    const binding = await this.proof(context);
    let cursor: Cursor;
    try { cursor = this.open(raw); } catch { return { resync: true as const }; }
    if (cursor.binding !== binding || cursor.expires < Date.now()) return { resync: true as const };
    return this.db.$transaction(async tx => {
      const tripGrant = context.orderId ? undefined : (await requireTripActor(tx, context.actor, 'linehaul.trip.view')).grantId;
      const clock = await this.clock(tx, context, tripGrant);
      const position = BigInt(cursor.seq);
      if (position < clock.floor || position > clock.seq) return { resync: true as const };
      type Visible = { event: string; source_valid: boolean };
      const visible = context.orderId
        ? await tx.$queryRaw<Visible[]>`SELECT * FROM freshness.receiving_replay(
          ${context.claims.sid}::uuid, ${context.orderId}::uuid, ${context.warehouseId}::uuid, ${cursor.seq}::bigint)`
        : await tx.$queryRaw<Visible[]>`SELECT * FROM freshness.replay(
          ${context.claims.sid}::uuid, ${tripGrant}::uuid, ${context.tripId}::uuid, ${cursor.seq}::bigint)`;
      if (visible.length > 100 || visible.some(row => !row.source_valid)) return { resync: true as const };
      return {
        resync: false as const,
        // The API may remember hidden scanned rows, but never emits a hidden-only frame.
        cursor: this.seal({ binding, seq: clock.seq.toString(), expires: cursor.expires }),
        events: visible.map(r => ({ id: r.event, type: context.orderId ? 'warehouse.receiving.changed.v1' as const : 'linehaul.trip.changed.v1' as const })),
      };
    }, { isolationLevel: 'RepeatableRead', maxWait: 1000, timeout: 5000 });
  }

}

/** Four claims are four active dispatch slots. At-least-once wake-ups are idempotent. */
export async function relayOnce(db: PrismaClient, redis: Redis, stream: string, afterAppend?: () => Promise<void>) {
  const token = randomUUID();
  const claims = await db.$queryRaw<Array<{ event: string }>>`SELECT * FROM freshness.claim(${token}::uuid)`;
  const results = await Promise.allSettled(claims.map(async row => {
    try {
      await redis.xadd(stream, 'MAXLEN', '~', 100000, '*', 'event', row.event);
      if (afterAppend) await afterAppend();
      await db.$queryRaw`SELECT freshness.finish(${row.event}::uuid, ${token}::uuid, true)`;
    } catch {
      await db.$queryRaw`SELECT freshness.finish(${row.event}::uuid, ${token}::uuid, false)`;
    }
  }));
  if (results.some(result => result.status === 'rejected')) throw Error('Relay durable completion unavailable');
  return claims.length;
}

export async function prunePrefix(db: PrismaClient, tenant: string, company: string, before: Date) {
  await db.$queryRaw`SELECT freshness.prune(${tenant}::uuid, ${company}::uuid, ${before}::timestamptz)::text`;
}
