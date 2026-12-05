import Fastify from 'fastify';
import Redis from 'ioredis';
import prisma from '../../src/config/prismaClient';
import { pilotEnabled } from '../../src/modules/freshness-core/capture';
import { FreshnessFeed, type FeedContext } from '../../src/modules/freshness-core/feed';
import { registerFreshnessTransport } from '../../src/modules/freshness-core/transport';
import { initRealtimeHub } from '../../src/modules/realtime-core/realtimeHub';

async function main() {
  if (!pilotEnabled()) throw Error('Disposable pilot only');
  const app = Fastify({ logger: false });
  const redis = new Redis(process.env.CP_FRESHNESS_REDIS_URL!, { commandTimeout: 1000, maxRetriesPerRequest: 1 });
  redis.on('error', () => {});
  let revokeBeforeDispatch: string | null = null;
  class RaceFeed extends FreshnessFeed {
    async reconcile(context: FeedContext, cursor: string) {
      const result = await super.reconcile(context, cursor);
      // Test-only IPC barrier places revocation after a real replay scan and
      // before the production transport's final dispatch proof.
      if (revokeBeforeDispatch === context.claims.sid && !result.resync && result.events.length) {
        revokeBeforeDispatch = null;
        await prisma.userRefreshSession.update({ where: { id: context.claims.sid }, data: { revokedAt: new Date() } });
      }
      return result;
    }
  }
  const renderedStreams = new Set<import('node:http').ServerResponse>();
  if (process.env.CP_FRESHNESS_RENDERED === '1') {
    app.addHook('onRequest', async (request, reply) => {
      if (request.url.split('?')[0] !== '/api/freshness/stream') return;
      renderedStreams.add(reply.raw);
      reply.raw.once('close', () => renderedStreams.delete(reply.raw));
    });
    const { default: linehaulRoutes } = await import('../../src/modules/linehaul-core/routes');
    const { default: authRoutes } = await import('../../src/modules/identity-access/transport/fastify-routes');
    await app.register(linehaulRoutes, { prefix: '/api/linehaul' });
    if (process.env.CP_FRESHNESS_RECEIVING === '1') {
      const { default: custodyRoutes } = await import('../../src/modules/orders-core/transport/routes/warehouse-custody.routes');
      await app.register(custodyRoutes, { prefix: '/api/orders' });
    }
    await app.register(authRoutes, { prefix: '/api/auth', startMailWorker: false });
  }
  const feed = new RaceFeed(prisma, Buffer.from(process.env.CP_FRESHNESS_CURSOR_KEY!, 'hex'));
  const io = initRealtimeHub(app.server, ['http://localhost']);
  const transport = await registerFreshnessTransport(app, io, feed, redis, process.env.CP_FRESHNESS_STREAM!);
  await app.listen({ host: '127.0.0.1', port: 0 });
  process.send?.({ ready: true, address: app.server.address() });
  process.on('message', async message => {
    if (message && typeof message === 'object' && 'revokeBeforeDispatch' in message) {
      revokeBeforeDispatch = String(message.revokeBeforeDispatch);
      process.send?.({ armed: true });
    }
    if (message === 'dropRenderedStream' && process.env.CP_FRESHNESS_RENDERED === '1') {
      for (const stream of renderedStreams) stream.destroy();
      process.send?.({ dropped: true });
    }
    if (message === 'metrics') process.send?.({ metrics: transport.metrics });
    if (message === 'stop') {
      await transport.stop();
      await new Promise<void>(resolve => io.close(() => resolve()));
      await app.close();
      redis.disconnect();
      await prisma.$disconnect();
      process.exit(0);
    }
  });
}
void main().catch(error => {
  const name = error instanceof Error ? error.name : 'Error';
  const code = (error as { code?: string })?.code;
  const missing = code === 'MODULE_NOT_FOUND' && error instanceof Error ? error.message.match(/Cannot find module '([^']+)'/)?.[1] : '';
  console.error('Pilot server startup failed', name, code ?? '', missing ?? '');
  process.send?.({ error: 'Pilot server startup failed' });
  process.exit(1);
});
