import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Server, Socket } from 'socket.io';
import type Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import { fastifyAuth } from '../identity-access/transport/fastify-auth';
import { isBoundAccessSession } from '../identity-access/application/access-session';
import type { OrderActor } from '../orders-core/shared';
import { FreshnessFeed, FeedContext } from './feed';
import { pilotEnabled } from './capture';

type Channel = {
  context: FeedContext; cursor: string; subscriptionId?: string; busy: boolean; closed: boolean; lastProofAt: number; lastHeartbeatAt: number;
  send: (event: string, value: unknown) => void; close: () => void;
};
function readFailure(reply: FastifyReply, error: unknown) {
  const status = (error as { statusCode?: number })?.statusCode;
  const denied = [400, 401, 403, 404].includes(status ?? 0);
  return reply.code(denied ? 403 : 503).send({ error: denied ? 'Forbidden' : 'Freshness unavailable' });
}
/** A subscriber belongs to one API, independently of every other API's reader. */
export async function registerFreshnessTransport(app: FastifyInstance, io: Server, feed: FreshnessFeed, redis: Redis, stream: string) {
  if (!pilotEnabled()) throw Error('Disposable transport required');
  const channels = new Set<Channel>();
  let stopping = false, offset = '0-0';
  let running = 0, turn = 0;
  const reader = redis.duplicate({ commandTimeout: 2500, maxRetriesPerRequest: 1 });
  const metrics = { wakeups: 0, deliveries: 0, failures: 0, maxChannels: 0 };
  reader.on('error', () => { metrics.failures++; });
  const detach = (channel: Channel) => {
    if (channel.closed) return false;
    channel.closed = true;
    channels.delete(channel);
    return true;
  };
  const close = (channel: Channel) => { if (detach(channel)) channel.close(); };
  const update = async (channel: Channel) => {
    if (channel.busy || channel.closed || running >= 4) return;
    running++;
    channel.busy = true;
    const deadlineAt = Date.now() + 2000;
    const canDispatch = () => {
      if (Date.now() >= deadlineAt) close(channel);
      return !channel.closed;
    };
    // Failed or late proofs close the channel even when the underlying query stalls.
    const deadline = setTimeout(() => close(channel), 2000);
    try {
      const dispatchBinding = await feed.proof(channel.context);
      channel.lastProofAt = Date.now();
      const result = await feed.reconcile(channel.context, channel.cursor);
      if (!canDispatch()) return;
      if (result.resync) {
        if (await feed.proof(channel.context) !== dispatchBinding) throw Error('Scope changed');
        if (canDispatch()) channel.send('resync', { reason: 'Snapshot required' });
        if (!channel.subscriptionId) close(channel);
        else detach(channel);
      } else {
        if (result.events.length) {
          // Buffered replay has no prior approval to dispatch.
          if (await feed.proof(channel.context) !== dispatchBinding) throw Error('Scope changed');
          if (!canDispatch()) return;
          const value = { cursor: result.cursor, events: result.events };
          if (Buffer.byteLength(JSON.stringify(value)) > 16384) { close(channel); return; }
          channel.send('freshness.invalidate', value);
          metrics.deliveries++;
        }
        if (Date.now() - channel.lastHeartbeatAt >= 15000) {
          if (await feed.proof(channel.context) !== dispatchBinding) throw Error('Scope changed');
          if (canDispatch()) { channel.send('heartbeat', {}); channel.lastHeartbeatAt = Date.now(); }
        }
        channel.cursor = result.cursor;
      }
    } catch { metrics.failures++; close(channel); }
    finally { clearTimeout(deadline); channel.busy = false; running--; }
  };
  const schedule = () => {
    for (const channel of channels) if (Date.now() - channel.lastProofAt >= 5000) close(channel);
    const list = [...channels];
    for (let scanned = 0; scanned < list.length && running < 4; scanned++) {
      const channel = list[turn++ % list.length];
      void update(channel);
    }
  };
  // Pilot cap is intentionally small until the measured authorization budget passes.
  const add = (channel: Channel) => {
    if (channels.size >= 16) throw Error('Freshness capacity reached');
    if ([...channels].filter(c => c.context.claims.sid === channel.context.claims.sid).length >= 2) throw Error('Session connection limit');
    channels.add(channel);
    metrics.maxChannels = Math.max(metrics.maxChannels, channels.size);
    void update(channel);
  };
  function claims(token: string) {
    const value = jwt.verify(token, process.env.JWT_SECRET!);
    if (!isBoundAccessSession(value)) throw Error('Bound access required');
    return value;
  }
  function context(actor: OrderActor, token: string, tripId: string): FeedContext {
    if (!/^[a-f0-9-]{36}$/i.test(tripId)) throw Error('Exact trip required');
    return { actor, claims: claims(token), tripId };
  }
  type Selection = { tripId?: string; orderId?: string; warehouseId?: string; cursor: string };
  function selection(actor: OrderActor, token: string, query: Selection): FeedContext {
    if (query.tripId && !query.orderId && !query.warehouseId) return context(actor, token, query.tripId);
    const exact = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    if (query.tripId || !exact.test(query.orderId ?? '') || !exact.test(query.warehouseId ?? ''))
      throw Object.assign(Error('Exact receiving selection required'), { statusCode: 400 });
    return { actor, claims: claims(token), orderId: query.orderId!, warehouseId: query.warehouseId! };
  }
  app.get<{ Querystring: Selection }>('/api/freshness/snapshot', { preHandler: fastifyAuth() }, async (request, reply) => {
    try { return await feed.snapshot(selection(request.user as OrderActor, request.headers.authorization!.slice(7), request.query)); }
    catch (error) { return readFailure(reply, error); }
  });
  app.get<{ Querystring: Selection }>('/api/freshness/reconcile', { preHandler: fastifyAuth() }, async (request, reply) => {
    try {
      const c = selection(request.user as OrderActor, request.headers.authorization!.slice(7), request.query);
      const binding = await feed.proof(c);
      const result = await feed.reconcile(c, request.query.cursor);
      if (await feed.proof(c) !== binding) throw Error('Scope changed');
      return result;
    } catch (error) { return readFailure(reply, error); }
  });
  app.get<{ Querystring: Selection }>('/api/freshness/stream', { preHandler: fastifyAuth() }, async (request, reply) => {
    let c: FeedContext;
    try {
      c = selection(request.user as OrderActor, request.headers.authorization!.slice(7), request.query);
      await feed.proof(c);
    } catch (error) { return readFailure(reply, error); }
    if (channels.size >= 16 || [...channels].filter(channel => channel.context.claims.sid === c.claims.sid).length >= 2)
      return reply.code(429).header('Retry-After', '5').send({ error: 'Capacity reached' });
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    reply.raw.flushHeaders();
    // Proxies can wait for the first body bytes before forwarding headers.
    reply.raw.write(': connected\n\n');
    const channel: Channel = {
      context: c, cursor: request.query.cursor, busy: false, closed: false, lastProofAt: Date.now(), lastHeartbeatAt: Date.now(),
      send: (event, value) => {
        if (reply.raw.writableLength > 65536) throw Error('Slow client');
        if (!reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`)) close(channel);
      },
      close: () => reply.raw.destroy(),
    };
    reply.raw.on('close', () => close(channel));
    add(channel);
  });
  io.on('connection', (socket: Socket) => {
    let active: Channel | undefined;
    let generation = 0;
    let subscriptionId: string | undefined;
    socket.on('freshness:subscribe', async (input: { tripId: string; cursor: string; subscriptionId?: string }, ack: (result: { ok: boolean }) => void) => {
      const selected = ++generation;
      if (active) detach(active);
      active = undefined;
      subscriptionId = typeof input?.subscriptionId === 'string' && /^[a-z0-9-]{1,80}$/i.test(input.subscriptionId)
        ? input.subscriptionId : undefined;
      const id = subscriptionId;
      try {
        // Existing Socket.IO admission has verified these claims and current membership.
        const u = socket.data.user;
        if (!u || typeof socket.handshake.auth.token !== 'string') throw Error('Session required');
        const c = context({ ...u, membershipId: u.companyMembershipId }, socket.handshake.auth.token, input.tripId);
        await feed.proof(c);
        if (selected !== generation || !socket.connected) {
          if (typeof ack === 'function') ack({ ok: false });
          return;
        }
        active = {
          context: c, cursor: input.cursor, subscriptionId: id, busy: false, closed: false, lastProofAt: Date.now(), lastHeartbeatAt: Date.now(),
          send: (event, value) => {
            if (!socket.connected || !socket.conn.transport.writable) throw Error('Slow client');
            if (id) socket.emit(event, { subscriptionId: id, value });
            else socket.emit(event, value);
          },
          close: () => socket.disconnect(true),
        };
        add(active);
        if (typeof ack === 'function') ack({ ok: true });
      } catch { if (typeof ack === 'function') ack({ ok: false }); if (selected === generation) socket.disconnect(true); }
    });
    socket.on('freshness:unsubscribe', (id: unknown) => {
      if (typeof id !== 'string' || id !== subscriptionId) return;
      generation++;
      if (active) detach(active);
      active = undefined;
      subscriptionId = undefined;
    });
    socket.on('disconnect', () => { generation++; if (active) detach(active); active = undefined; });
  });
  // Every connection is checked each second. Redis wake-ups lower latency, and
  // this PG safety net catches trimmed/missed events without trusting connectivity.
  const timer = setInterval(schedule, 1000);
  timer.unref();
  const reading = (async () => {
    while (!stopping) {
      try {
        const batches = await reader.xread('COUNT', 100, 'BLOCK', 1000, 'STREAMS', stream, offset) as [string, [string, string[]][]][] | null;
        if (batches?.length) {
          offset = batches[0][1][batches[0][1].length - 1][0];
          metrics.wakeups++;
          schedule();
        }
      } catch { if (!stopping) await new Promise(resolve => setTimeout(resolve, 250)); }
    }
  })();
  return {
    metrics,
    async stop() { stopping = true; clearInterval(timer); for (const channel of channels) close(channel); reader.disconnect(); await reading; },
  };
}
