import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { openSync, closeSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type Redis from 'ioredis';
import { io } from 'socket.io-client';
import { TripFreshness, type FreshnessView } from '../../../cargopilot-driver/lib/freshness/client';
import { watchTripForeground } from '../../../cargopilot-driver/lib/freshness/foreground';
import { connectTripSocket } from '../../../cargopilot-driver/lib/freshness/socket';
import { relayOnce } from '../../src/modules/freshness-core/feed';

type FixtureSession = { token: string; refreshToken: string; sid: string; actor: Record<string, unknown> };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, label: string, limit = 12000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    if (await check()) return;
    await pause(80);
  }
  throw Error('Rendered pilot timed out: ' + label);
}
async function localPort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function verifyRenderedPilot(options: {
  api: string; apiChild: ChildProcess; redis: Redis; stream: string; db: PrismaClient;
  trip: string; alternate: string; reference: string; alternateReference: string;
  web: FixtureSession; webSecond: FixtureSession; otherContext: FixtureSession; driver: FixtureSession;
  handled?: {
    warehouseId: string; accepted: number;
    commit: () => Promise<unknown>; retry: () => Promise<unknown>;
    secondary?: { orderId: string; accepted: number };
  };
  receiving?: { warehouseId: string; selectedReceipt: () => Promise<unknown>; unrelatedReceipt: () => Promise<unknown> };
  accept: () => Promise<unknown>; arrive: () => Promise<unknown>; revokeWarehouse: () => Promise<unknown>;
}) {
  const { api, redis, db, trip, alternate, reference, alternateReference, web, webSecond, driver } = options;
  const evidence = process.env.CP_FRESHNESS_EVIDENCE!;
  const port = await localPort();
  const origin = 'http://localhost:' + port;
  const logName = options.handled ? options.handled.secondary ? 'bulk-dashboard.log' : 'packed-dashboard.log' : 'rendered-dashboard.log';
  const nextLog = openSync(join(evidence, logName), 'w', 0o600);
  const dashboard = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: join(evidence, 'dashboard'), stdio: ['ignore', nextLog, nextLog],
    env: { ...process.env, WEB_SESSION_ORIGIN: origin, WEB_BACKEND_URL: api,
      WEB_SESSION_REDIS_URL: process.env.CP_FRESHNESS_REDIS_URL, WEB_FRESHNESS_PILOT: '1',
      NEXT_PUBLIC_FRESHNESS_PILOT: '1', NEXT_TELEMETRY_DISABLED: '1' },
  });
  closeSync(nextLog);
  const childPath = execFileSync('wslpath', ['-w', join(__dirname, '../../isolated/freshness-pilot/browser.cjs')], { encoding: 'utf8' }).trim();
  let chrome: ChildProcess | undefined;
  const checks: string[] = [];
  const socket = io(api, { autoConnect: false, auth: { token: driver.token }, transports: ['websocket'], reconnection: false });
  const native = new TripFreshness<{ trip: { id: string; status: string }; stops: { arrivedAt: string | null }[] }>();
  const relayUrl = new URL(process.env.DATABASE_URL!);
  relayUrl.username = 'cp_freshness_render_relay';
  const relay = new PrismaClient({ adapter: new PrismaPg({ connectionString: relayUrl.href }) });
  async function seed(session: FixtureSession) {
    const cookie = randomBytes(32).toString('base64url');
    const keys = ['id','tenantId','tenantMembershipId','companyId','companyMembershipId'];
    await redis.set('cargopilot:web-session:' + cookie, JSON.stringify({
      csrf: randomBytes(32).toString('base64url'), nonce: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 3600000,
      context: JSON.stringify(keys.map(key => session.actor[key])), user: session.actor,
      token: session.token, refreshToken: session.refreshToken,
    }), 'EX', 3600);
    return cookie;
  }
  try {
    await until(async () => {
      try { return (await fetch(origin.replace('localhost', '127.0.0.1') + '/api/auth/session', { signal: AbortSignal.timeout(1500) })).ok; }
      catch { return false; }
    }, 'dashboard bootstrap', 90000);
    chrome = spawn('/mnt/c/Program Files/nodejs/node.exe', [childPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    chrome.stderr!.on('data', chunk => process.stderr.write(chunk));
    const messages = createInterface({ input: chrome.stdout! })[Symbol.asyncIterator]();
    const browser = async (step: string, params = {}) => {
      chrome!.stdin!.write(JSON.stringify({ step, ...params }) + '\n');
      let timer: ReturnType<typeof setTimeout>;
      try {
        const response = await Promise.race([messages.next(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('Rendered browser timeout: ' + step)), 90000);
        })]);
        if (response.done || JSON.parse(response.value).step !== step) throw Error('Rendered browser failed: ' + step);
        checks.push('Chrome: ' + step);
      } finally { clearTimeout(timer!); }
    };
    if (options.handled) {
      const handled = options.handled;
      const selection = { receiving: true, warehouseId: handled.warehouseId, origin };
      const target = (id: string) => new URLSearchParams({ orderId: id, warehouseId: handled.warehouseId }).toString();
      const fetchFeed = async <T>(path: string) => {
        const response = await fetch(api + '/api/freshness/' + path, { headers: { Authorization: 'Bearer ' + web.token } });
        expect(response.status).toBe(200);
        return response.json() as Promise<T>;
      };
      type ReceiptSnapshot = { cursor: string; data: { version: number; parcels: { warehouseId: string | null }[] } };
      type Replay = { resync: boolean; events: { id: string; type: string }[] };
      const read = (id: string) => fetchFeed<ReceiptSnapshot>('snapshot?' + target(id));
      const replay = (id: string, cursor: string) =>
        fetchFeed<Replay>('reconcile?' + target(id) + '&cursor=' + encodeURIComponent(cursor));
      const publish = async () => {
        for (let i=0; i<128; i++) {
          if (!await relayOnce(relay, redis, options.stream)) return;
        }
        throw Error('Disposable receipt relay exceeded the bounded drain');
      };
      await publish();
      await browser('open', { ...selection, cookie: await seed(web), trip, reference });
      if (handled.secondary) await browser('open-secondary', { orderId: handled.secondary.orderId });
      await browser('count-start');
      const affected = [{ orderId: trip, accepted: handled.accepted }, ...(handled.secondary ? [handled.secondary] : [])];
      const before = await Promise.all(affected.map(order => read(order.orderId)));
      const receipt = await handled.commit();
      expect(receipt).toBeDefined();
      await publish();
      await browser('refetch', { accepted: handled.accepted, secondaryAccepted: handled.secondary?.accepted });
      const committed = await Promise.all(affected.map(order => read(order.orderId)));
      const events = await Promise.all(affected.map((order, index) => replay(order.orderId, before[index].cursor)));
      affected.forEach((order, index) => {
        expect(committed[index].data.version).toBe(before[index].data.version + 1);
        expect(committed[index].data.parcels.filter(parcel => parcel.warehouseId === handled.warehouseId)).toHaveLength(order.accepted);
        expect(events[index]).toEqual(expect.objectContaining({
          resync: false, events: [{ id: expect.any(String), type: 'warehouse.receiving.changed.v1' }],
        }));
      });
      expect(new Set(events.flatMap(result => result.events.map(event => event.id))).size).toBe(affected.length);
      await browser('count-start');
      const retries = await Promise.all([handled.retry(), handled.retry()]);
      expect(retries).toEqual([receipt, receipt]);
      await publish();
      for (const [index, order] of affected.entries()) {
        expect((await read(order.orderId)).data.version).toBe(committed[index].data.version);
        expect(await replay(order.orderId, committed[index].cursor)).toMatchObject({ resync: false, events: [] });
        const response = await fetch(api + '/api/orders/' + order.orderId + '/parcel-receiving?warehouseId=' + handled.warehouseId,
          { headers: { Authorization: 'Bearer ' + web.token } });
        expect(response.status).toBe(200);
        const polled = await response.json() as ReceiptSnapshot['data'];
        expect(polled.version).toBe(committed[index].data.version);
        expect(polled.parcels.filter(parcel => parcel.warehouseId === handled.warehouseId)).toHaveLength(order.accepted);
      }
      await browser('count-unchanged');
      checks.push('Existing canonical polling endpoint returned the same accepted state');
      checks.push(`Exactly one receipt event per affected order (${affected.length}); original retry added no event or refetch`);
      chrome.stdin!.end(JSON.stringify({ step: 'stop' }) + '\n');
      return checks;
    }
    if (options.receiving) {
      const { warehouseId, selectedReceipt, unrelatedReceipt } = options.receiving;
      const selection = { receiving: true, warehouseId, origin };
      await browser('open', { ...selection, cookie: await seed(web), trip, reference });
      await browser('count-start');
      const unrelated = await unrelatedReceipt();
      expect(unrelated).toBeDefined();
      await relayOnce(relay, redis, options.stream);
      await browser('count-unchanged');
      const receipt = await selectedReceipt();
      expect(receipt).toBeDefined();
      await relayOnce(relay, redis, options.stream);
      await browser('refetch');
      await browser('switch', { trips: [alternate, trip, alternate], reference: alternateReference });
      await browser('switch', { trips: [alternate, trip], reference });
      const stale = browser('stale', { reference });
      options.apiChild.send('dropRenderedStream');
      await stale;
      await browser('suspend');
      await browser('polling', { reference });
      await browser('resume', { reference });
      await browser('switch-denied', { trip, warehouseId: randomUUID() });
      await browser('switch', { trips: [alternate, trip], reference });
      await browser('logout');
      await browser('deny');
      expect((await db.userRefreshSession.findUniqueOrThrow({ where: { id: web.sid }, select: { revokedAt: true } })).revokedAt).not.toBeNull();
      chrome.stdin!.end(JSON.stringify({ step: 'stop' }) + '\n');
      return checks;
    }
    const get = async <T>(path: string, signal?: AbortSignal): Promise<T> => {
      const response = await fetch(api + path, { signal, headers: { Authorization: 'Bearer ' + driver.token } });
      if (!response.ok) throw Object.assign(Error('Native pilot read failed'), { status: response.status });
      return response.json();
    };
    const selectNative = (id: string) => native.select(id, {
      snapshot: signal => get('/api/freshness/snapshot?tripId=' + id, signal),
      reconcile: (cursor, signal) => get('/api/freshness/reconcile?tripId=' + id + '&cursor=' + encodeURIComponent(cursor), signal),
      fallback: signal => get('/api/linehaul/trips/' + id, signal),
      connect: (cursor, handlers, signal) => connectTripSocket(socket, id, cursor, handlers, signal),
    });
    let socketReady = false;
    socket.on('driver:realtime:ready', () => { socketReady = true; });
    socket.connect();
    await until(() => socketReady, 'native shared socket');
    let appState: (active: boolean) => void = () => {};
    const foreground = (id: string) => watchTripForeground(() => selectNative(id), () => true, changed => {
      appState = changed;
      return () => { appState = () => {}; };
    });
    let release = foreground(trip);
    const current = (id: string, snapshot: FreshnessView<{ trip: { id: string } }> = native.get()) =>
      snapshot.key === id && snapshot.data?.trip.id === id && snapshot.connected;
    await until(() => current(trip), 'native trip');
    await browser('open', { origin, cookie: await seed(web), trip, reference });
    await options.accept();
    await relayOnce(relay, redis, options.stream);
    await browser('refetch');
    await until(() => native.get().data?.trip.status === 'accepted', 'native authorized refetch');
    checks.push('Native controller: authorized push refetch via existing Socket.IO adapter');
    release();
    release = foreground(alternate);
    release();
    release = foreground(trip);
    await until(() => current(trip), 'native rapid replacement');
    expect(socket.connected).toBe(true);
    await browser('switch', { trips: [alternate, trip, alternate], reference: alternateReference });
    await browser('switch', { trips: [trip], reference });
    const stale = browser('stale', { reference });
    options.apiChild.send('dropRenderedStream');
    await stale;
    await browser('suspend');
    appState(false);
    expect(native.get().data).toBeNull();
    expect(socket.connected).toBe(true);
    await options.arrive();
    await relayOnce(relay, redis, options.stream);
    await browser('unavailable');
    await browser('polling', { reference });
    await browser('resume', { reference });
    appState(true);
    await until(() => current(trip) && !!native.get().data?.stops[0].arrivedAt, 'native resumed snapshot');
    checks.push('Native controller: rapid selection and background cleanup on shared socket');
    socket.disconnect();
    expect(native.get()).toMatchObject({ connected: false, state: 'stale' });
    socketReady = false;
    socket.connect();
    await until(() => socketReady && current(trip), 'native authenticated reconnect');
    checks.push('Native controller: disconnect and authenticated reconnect');
    await browser('logout');
    await browser('deny');
    expect((await db.userRefreshSession.findUniqueOrThrow({ where: { id: web.sid }, select: { revokedAt: true } })).revokedAt).not.toBeNull();
    await browser('open', { origin, cookie: await seed(webSecond), trip, reference });
    await browser('context', { origin, cookie: await seed(options.otherContext) });
    await browser('deny');
    await browser('open', { origin, cookie: await seed(webSecond), trip, reference });
    await browser('switch-denied', { trip: randomUUID() });
    await browser('switch', { trips: [trip], reference });
    await options.revokeWarehouse();
    await browser('deny');
    expect(native.get().data?.trip.id).toBe(trip);
    await db.userRefreshSession.update({ where: { id: driver.sid }, data: { revokedAt: new Date() } });
    await until(() => native.get().state === 'denied', 'native revoked session');
    expect(native.get().data).toBeNull();
    checks.push('Native controller: revoked session clears data');
    release();
    chrome.stdin!.end(JSON.stringify({ step: 'stop' }) + '\n');
    return checks;
  } finally {
    native.clear();
    socket.disconnect();
    chrome?.stdin?.end();
    dashboard.kill();
    await Promise.all([relay.$disconnect(), ...[chrome, dashboard].map(process => {
      if (!process || process.exitCode !== null || process.signalCode) return Promise.resolve();
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => { process.kill(); resolve(); }, 6000);
        process.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    })]);
  }
}
