import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import type { PrismaClient } from '@prisma/client';
import type { OrderActor } from '../../src/modules/orders-core/shared';
import Redis from 'ioredis';
import { apiProcess, pilotSession, stop } from './freshness-pilot.cases';
import { verifyRenderedPilot } from './rendered-pilot.cases';

export async function verifyHandledReceipt<T>(options: {
  db: PrismaClient; actor: OrderActor; orderId: string; warehouseId: string; accepted: number;
  name: 'packed' | 'bulk'; confirm: () => Promise<T>; secondary?: { orderId: string; accepted: number };
}) {
  if (process.env.CP_FRESHNESS_HANDLED !== '1' || process.env.CP_FRESHNESS_RENDERED !== '1')
    throw Error('Disposable handled receipt fixture required');
  const { db, actor, orderId, warehouseId, confirm, accepted, name, secondary } = options;
  const previous = process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED;
  process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED = 'true';
  const redis = new Redis(process.env.CP_FRESHNESS_REDIS_URL!);
  redis.on('error', () => {});
  let api: Awaited<ReturnType<typeof apiProcess>> | undefined;
  let receipt: T | undefined;
  try {
    api = await apiProcess();
    const session = await pilotSession(db, actor);
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true } });
    const checks = await verifyRenderedPilot({
      api: api.address, apiChild: api.child, redis, db, stream: process.env.CP_FRESHNESS_STREAM!,
      trip: orderId, reference: order.orderNumber, alternate: orderId, alternateReference: order.orderNumber,
      web: session, webSecond: session, otherContext: session, driver: session,
      accept: async () => {}, arrive: async () => {}, revokeWarehouse: async () => {},
      handled: { warehouseId, accepted, secondary, retry: confirm,
        commit: async () => { receipt = await confirm(); return receipt; },
      },
    });
    writeFileSync(join(process.env.CP_FRESHNESS_EVIDENCE!, name + '-receiving.json'), JSON.stringify({
      path: name, accepted: [accepted, ...(secondary ? [secondary.accepted] : [])], checks,
    }, null, 2), { mode: 0o600 });
    if (receipt === undefined) throw Error('Expected canonical receipt');
    return receipt;
  } finally {
    if (api) await stop(api.child);
    redis.disconnect();
    if (previous === undefined) delete process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED;
    else process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED = previous;
  }
}
