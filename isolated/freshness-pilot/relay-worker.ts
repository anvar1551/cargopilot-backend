import Redis from 'ioredis';
import prisma from '../../src/config/prismaClient';
import { pilotEnabled } from '../../src/modules/freshness-core/capture';
import { relayOnce } from '../../src/modules/freshness-core/feed';
async function main() {
  if (!pilotEnabled()) throw Error('Disposable pilot only');
  const redis = new Redis(process.env.CP_FRESHNESS_REDIS_URL!, { commandTimeout: 1000, maxRetriesPerRequest: 1 });
  redis.on('error', () => {});
  let stopping = false, claimed = 0;
  process.on('message', message => { if (message === 'stop') stopping = true; });
  while (!stopping) {
    try { claimed += await relayOnce(prisma, redis, process.env.CP_FRESHNESS_STREAM!); }
    catch { /* Durable rows retain their leases across dependency failures. */ }
    if (claimed) process.send?.({ claimed });
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  redis.disconnect();
  await prisma.$disconnect();
  process.disconnect?.();
}
void main().catch(() => { process.exitCode = 1; });
