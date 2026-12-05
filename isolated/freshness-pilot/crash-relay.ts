import Redis from 'ioredis';
import prisma from '../../src/config/prismaClient';
import { pilotEnabled } from '../../src/modules/freshness-core/capture';
import { relayOnce } from '../../src/modules/freshness-core/feed';
if (!pilotEnabled()) throw Error('Disposable pilot only');
const redis = new Redis(process.env.CP_FRESHNESS_REDIS_URL!, { commandTimeout: 1000, maxRetriesPerRequest: 1 });
void relayOnce(prisma, redis, process.env.CP_FRESHNESS_STREAM!, async () => { process.exit(41); });
