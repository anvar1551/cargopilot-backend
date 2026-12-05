import type { Prisma, PrismaClient } from '@prisma/client';
import { fork, ChildProcess, execFileSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { join } from 'path';
import { writeFileSync } from 'fs';
import jwt from 'jsonwebtoken';
import Redis from 'ioredis';
import { io, Socket } from 'socket.io-client';
import { FreshnessFeed, relayOnce, prunePrefix } from '../../src/modules/freshness-core/feed';
import { PilotScheduler } from '../../src/modules/freshness-core/scheduler';
import { tripDetail, saveTripDraft, saveTripDraftInTransaction } from '../../src/modules/linehaul-core/service';
import { mutateTripCargoInTransaction } from '../../src/modules/linehaul-core/custody';
import { collectChange } from '../../src/modules/freshness-core/capture';
import { requireTripActor } from '../../src/modules/linehaul-core/access';
import { mutateLinehaulAccess } from '../../src/modules/linehaul-core/provisioning';
import { refreshUserSession } from '../../src/modules/identity-access/application/auth.service';
import { persistAssurance } from '../../src/modules/identity-access/application/mfa-runtime';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function dependency(command: 'stop' | 'start', kind: 'PG' | 'REDIS') {
  const docker = '/home/anvar/projects/.cargopilot-private-restore/bin/docker';
  const name = process.env[`CP_FRESHNESS_${kind}_CONTAINER`]!;
  const label = execFileSync(docker, ['inspect', '--format', '{{index .Config.Labels "cargopilot.disposable"}}', name], { encoding: 'utf8' }).trim();
  if (label !== process.env.CP_FRESHNESS_LABEL) throw Error('Dependency ownership mismatch');
  execFileSync(docker, [command, name], { stdio: 'ignore' });
}
async function until(predicate: () => boolean | Promise<boolean>, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await predicate()) return; await sleep(25); }
  throw Error('Pilot condition deadline exceeded');
}
export async function apiProcess() {
  const database = new URL(process.env.DATABASE_URL!);
  if (process.env.CP_FRESHNESS_RENDERED === '1') database.username = 'cp_freshness_render';
  const child = fork(join(__dirname, '../../isolated/freshness-pilot/server.ts'), [], {
    execArgv: ['-r', 'ts-node/register/transpile-only'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true',
      DATABASE_URL: database.href, CARGOPILOT_WORKER_TEST_DATABASE_URL: database.href }, 
  });
  const address = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Pilot API startup deadline')), 30000);
    child.once('error', reject);
    child.once('exit', () => reject(Error('Pilot API exited before readiness')));
    child.on('message', (message: any) => {
      if (message.ready) { clearTimeout(timer); resolve(`http://127.0.0.1:${message.address.port}`); }
      if (message.error) { clearTimeout(timer); reject(Error(message.error)); }
    });
  }).catch(error => { child.kill(); throw error; });
  return { child, address };
}
export async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.send('stop');
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => { child.kill(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

export async function pilotSession(db: PrismaClient, actor: any) {
  await db.$executeRawUnsafe(`INSERT INTO identity_security.user_state(user_id,email) SELECT id,email FROM "User" WHERE id=$1::uuid ON CONFLICT DO NOTHING`, actor.id);
  const state = (await db.$queryRawUnsafe<Array<{ security_version: number; password: string }>>(`SELECT s.security_version,u.password FROM identity_security.user_state s JOIN "User" u ON u.id=s.user_id WHERE u.id=$1::uuid`, actor.id))[0];
  const sid = randomUUID();
  const refreshToken = jwt.sign({ ...actor, sid, tokenType: 'refresh' }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  await db.$transaction(async tx => {
    await tx.userRefreshSession.create({ data: {
    id: sid, userId: actor.id, tenantId: actor.tenantId, tenantMembershipId: actor.tenantMembershipId,
    companyMembershipId: actor.companyMembershipId, tokenHash: createHash('sha256').update(refreshToken).digest('hex'), expiresAt: new Date(Date.now() + 3600000),
    } });
    await persistAssurance(tx, sid, { authTime: new Date(), methods: ['pwd'], version: state.security_version,
      stamp: createHash('sha256').update(state.password).digest('hex'), absolute: new Date(Date.now() + 3600000), idle: new Date(Date.now() + 3600000) });
  });
  const claims = { ...actor, sid, tokenType: 'access' as const, exp: Math.floor(Date.now() / 1000) + 3600 };
  return { actor, sid, claims, refreshToken, token: jwt.sign(claims, process.env.JWT_SECRET!) };
}

// Existing fixture owns legitimate accepted linehaul/warehouse grants. All
// sessions/records below are synthetic and use real application admission.
export function registerFreshnessPilot(fixture: () => any) {
  it('new feed: two API durable journey, failure recovery, authorization and bounded load', async () => {
    const previousIdentityFlag = process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED;
    process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED = 'true';
    const f = fixture();
    const db: PrismaClient = f.db;
    const redis = new Redis(process.env.CP_FRESHNESS_REDIS_URL!, { commandTimeout: 1000, maxRetriesPerRequest: 1 });
    redis.on('error', () => {});
    const stream = process.env.CP_FRESHNESS_STREAM!;
    const feed = new FreshnessFeed(db, Buffer.from(process.env.CP_FRESHNESS_CURSOR_KEY!, 'hex'));
    const servers: Awaited<ReturnType<typeof apiProcess>>[] = [];
    const workers: ChildProcess[] = [];
    const aborts: AbortController[] = [], sockets: Socket[] = [];
    const schedulers: { stop(): void }[] = [];
    const measures: Record<string, unknown> = { classification: 'new-feed disposable evidence', deterministic: [], latencyMs: [] };
    const mark = (value: string) => (measures.deterministic as string[]).push(value);
    const session = (actor: any) => pilotSession(db, actor);
    try {
      const shipment = await f.freshShipment();
      const trip = await f.newDraft([{ ...shipment, unload: 2 }]);
      const staff = await session(f.staff), driver = await session(f.driver), independent = await session(f.staff);
      const excluded = await session(f.maker);
      const allowed = await db.$transaction(tx => requireTripActor(tx, f.staff, 'linehaul.trip.view'));
      const foreign = await session(f.foreign);
      const asRole = (role: 'api' | 'relay' | 'maintenance', run: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        db.$transaction(async tx => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE cp_freshness_${role}`);
          return run(tx);
        });
      expect(await asRole('api', tx => tx.$queryRaw`SELECT * FROM freshness.read_clock(
        ${staff.sid}::uuid,${allowed.grantId}::uuid,${trip}::uuid)`)).toHaveLength(1);
      expect(await asRole('api', tx => tx.$queryRaw`SELECT * FROM freshness.replay(
        ${staff.sid}::uuid,${allowed.grantId}::uuid,${trip}::uuid,0)`)).not.toHaveLength(0);
      expect(await asRole('api', tx => tx.$queryRaw`SELECT * FROM freshness.replay(
        ${foreign.sid}::uuid,${allowed.grantId}::uuid,${trip}::uuid,0)`)).toEqual([]);
      const captureShipment = await f.freshShipment();
      const captureTrip = randomUUID(), captureOperation = randomUUID();
      await db.$transaction(async tx => {
        await saveTripDraftInTransaction(tx, f.planner, captureTrip, {
          operationId: captureOperation, expectedVersion: 0, routeMode: 'direct', warehouseIds: [f.wh, f.hub],
          driverMembershipId: f.driver.companyMembershipId, vehicleId: f.vehicleId,
          plannedDepartureAt: new Date(Date.now() + 3600000).toISOString(), departureTimezone: 'Asia/Tashkent',
          entries: captureShipment.ids.map((parcelId: string) => ({
            orderId: captureShipment.orderId, parcelId, loadSequence: 1, unloadSequence: 2,
          })),
        }, true);
        await tx.$executeRawUnsafe('SET LOCAL ROLE cp_freshness_api');
        await tx.$queryRaw`SELECT freshness.capture(
          ${JSON.stringify([{ kind: 'trip', operation: captureOperation }])}::jsonb)::text`;
        // Deferred business constraints still use the fixture's business privileges.
        await tx.$executeRawUnsafe('RESET ROLE');
      });
      expect(await db.$queryRaw`SELECT event FROM freshness.capture_receipt WHERE operation=${captureOperation}::uuid`).toHaveLength(1);
      await expect(asRole('api', tx => tx.$queryRaw`SELECT freshness.capture(
        ${JSON.stringify([{ kind: 'trip', operation: randomUUID(), tenant: f.staff.tenantId }])}::jsonb)::text`))
        .rejects.toThrow('Accepted freshness source required');
      const claimed = await asRole('relay', tx => relayOnce(tx as PrismaClient, redis, stream));
      expect(claimed).toBeGreaterThan(0);
      await asRole('maintenance', tx => prunePrefix(tx as PrismaClient, f.staff.tenantId, f.staff.companyId, new Date()));
      for (const [role, sql] of [
        ['api', "UPDATE freshness.change SET warehouses=ARRAY[]::uuid[]"],
        ['api', "SELECT freshness.claim(gen_random_uuid())"],
        ['relay', "SELECT freshness.capture('[]'::jsonb)"],
        ['relay', "DELETE FROM freshness.delivery"],
        ['maintenance', "SELECT freshness.claim(gen_random_uuid())"],
        ['maintenance', "UPDATE freshness.clock SET floor=seq"],
      ] as const) {
        await expect(asRole(role, tx => tx.$executeRawUnsafe(sql))).rejects.toThrow(/permission denied/);
      }
      mark('restricted SQL roles execute assigned functions and deny raw scope writes, mismatched tenant and cross-role operations');
      const narrowActor = await f.identity('Pilot origin warehouse');
      await f.role(narrowActor, ['shipment.view']);
      await f.supplement(narrowActor, 'linehaul-warehouse.v1', [f.wh]);
      const narrowSession = await session(narrowActor);
      async function revokeNarrow() {
        const member = await db.companyMembership.findUniqueOrThrow({ where: { id: narrowActor.companyMembershipId } });
        const grant = await db.linehaulAccessGrant.findFirstOrThrow({ where: { membershipId: member.id, revokedAt: null } });
        await mutateLinehaulAccess(db, f.maker, {
          operationId: randomUUID(), action: 'revoke', targetMembershipId: member.id, proposalId: null, approvalId: null,
          profile: grant.profile, warehouseIds: grant.warehouseIds, expectedVersion: member.authorizationVersion,
          reason: 'Disposable exact-scope replacement acceptance check',
        });
      }
      if (process.env.CP_FRESHNESS_RENDERED === '1') {
        const { verifyRenderedPilot } = await import('./rendered-pilot.cases');
        servers.push(await apiProcess());
        if (process.env.CP_FRESHNESS_RECEIVING === '1') {
          const shipments = [await f.freshShipment(), await f.freshShipment()];
          const selectedTrip = await f.newDraft(shipments.map(shipment => ({ ...shipment, unload: 2 })));
          await f.change(selectedTrip, 'accept');
          await f.change(selectedTrip, 'arrive');
          for (const shipment of shipments) {
            const offer = await f.moveCargo(selectedTrip, shipment.orderId, f.staff, 'offer-load');
            await f.moveCargo(selectedTrip, shipment.orderId, f.driver, 'accept-load', offer.offerId);
          }
          await f.change(selectedTrip, 'depart');
          await f.change(selectedTrip, 'arrive');
          for (const shipment of shipments) await f.moveCargo(selectedTrip, shipment.orderId, f.driver, 'offer-unload');
          const [first, second] = shipments;
          const reference = async (id: string) => (await db.order.findUniqueOrThrow({ where: { id }, select: { orderNumber: true } })).orderNumber;
          const checks = await verifyRenderedPilot({
            api: servers[0].address, apiChild: servers[0].child, redis, stream, db,
            trip: first.orderId, alternate: second.orderId,
            reference: await reference(first.orderId), alternateReference: await reference(second.orderId),
            web: staff, webSecond: independent, otherContext: independent, driver,
            receiving: { warehouseId: f.hub, selectedReceipt: () => f.receiveAt(first.orderId,f.hub),
              unrelatedReceipt: () => f.receiveAt(second.orderId,f.hub) },
            accept: async () => {}, arrive: async () => {}, revokeWarehouse: async () => {},
          });
          writeFileSync(join(process.env.CP_FRESHNESS_EVIDENCE!, 'receiving-rendered.json'), JSON.stringify(checks, null, 2), { mode: 0o600 });
          return;
        }
        const alternate = f.tripId;
        const checks = await verifyRenderedPilot({
          api: servers[0].address, apiChild: servers[0].child, redis, stream, db, trip, alternate,
          reference: (await tripDetail(f.staff, trip)).trip.reference,
          alternateReference: (await tripDetail(f.staff, alternate)).trip.reference,
          web: narrowSession, webSecond: await session(narrowActor), otherContext: independent, driver,
          accept: () => f.change(trip, 'accept'), arrive: () => f.change(trip, 'arrive'), revokeWarehouse: revokeNarrow,
        });
        writeFileSync(join(process.env.CP_FRESHNESS_EVIDENCE!, 'rendered.json'), JSON.stringify(checks, null, 2), { mode: 0o600 });
        return;
      }
      servers.push(await apiProcess(), await apiProcess());
      const snapshot = async (server: number, user: typeof staff, signal?: AbortSignal) => {
        const response = await fetch(`${servers[server].address}/api/freshness/snapshot?tripId=${trip}`, { signal, headers: { Authorization: `Bearer ${user.token}` } });
        if (!response.ok) throw Object.assign(Error(`Snapshot rejected ${response.status}`), { status: response.status });
        return response.json() as Promise<any>;
      };
      const web = new PilotScheduler<Awaited<ReturnType<typeof tripDetail>>>(signal => snapshot(0, staff, signal));
      const native = new PilotScheduler<Awaited<ReturnType<typeof tripDetail>>>(signal => snapshot(1, driver, signal));
      schedulers.push(web, native);
      await Promise.all([web.refresh(), native.refresh()]);
      const bufferedUser = await session(f.staff);
      const bufferedView = new PilotScheduler<Awaited<ReturnType<typeof tripDetail>>>(signal => snapshot(0, bufferedUser, signal));
      schedulers.push(bufferedView);
      await bufferedView.refresh();
      expect(web.state).toBe('current');
      const excludedResponse = await fetch(`${servers[0].address}/api/freshness/snapshot?tripId=${trip}`, { headers: { Authorization: `Bearer ${excluded.token}` } });
      expect(excludedResponse.status).toBe(403);
      await expect(feed.snapshot({ actor: f.driver, claims: staff.claims, tripId: trip })).rejects.toBeDefined();
      expect((await fetch(`${servers[0].address}/api/freshness/snapshot?tripId=${trip}`)).status).toBe(401);
      mark('real JWT/session/exact-grant admission; anonymous and excluded403/401');
      async function sse(cursor: string, user = staff, scheduler = web) {
        const abort = new AbortController(); aborts.push(abort);
        let closed = false, frames = 0;
        const response = await fetch(`${servers[0].address}/api/freshness/stream?tripId=${trip}&cursor=${encodeURIComponent(cursor)}`, { signal: abort.signal, headers: { Authorization: `Bearer ${user.token}` } });
        if (!response.ok) throw Error(`SSE rejected ${response.status}`);
        const task = (async () => {
          const reader = response.body!.getReader(), decoder = new TextDecoder(); let buffer = '';
          try {
            while (true) {
              const next = await reader.read(); if (next.done) break;
              buffer += decoder.decode(next.value, { stream: true });
              let end: number;
              while ((end = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
                const data = frame.split('\n').find(line => line.startsWith('data: '));
                if (data && frame.includes('freshness.invalidate')) { frames++; void scheduler.hint(JSON.parse(data.slice(6))); }
                if (frame.startsWith('event: resync')) void scheduler.resync();
              }
            }
          } catch { /* Deliberate disconnects are part of the test. */ }
          finally { closed = true; scheduler.disconnected(); void scheduler.refresh(); }
        })();
        return { abort, task, closed: () => closed, frames: () => frames };
      }
      let webStream = await sse(web.cursor!);
      const socket = io(servers[1].address, { transports: ['websocket'], auth: { token: driver.token }, reconnection: false }); sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.on('driver:realtime:ready', () => resolve()); socket.on('connect_error', reject); });
      let dropNextNativeHint = true, nativeSocketHints = 0;
      socket.on('freshness.invalidate', value => {
        nativeSocketHints++;
        if (dropNextNativeHint) {
          dropNextNativeHint = false;
          native.startSafetyNet(async (cursor, signal) => {
            const response = await fetch(`${servers[1].address}/api/freshness/reconcile?tripId=${trip}&cursor=${encodeURIComponent(cursor)}`, { signal, headers: { Authorization: `Bearer ${driver.token}` } });
            if (!response.ok) throw Object.assign(Error('Reconciliation unavailable'), { status: response.status });
            return response.json();
          });
          return;
        }
        void native.hint(value);
      });
      socket.on('resync', () => { void native.resync(); });
      socket.on('disconnect', () => { native.disconnected(); void native.refresh(); });
      const admitted = await new Promise<any>(resolve => socket.emit('freshness:subscribe', { tripId: trip, cursor: native.cursor }, resolve));
      expect(admitted.ok).toBe(true);
      const alternate = f.tripId;
      const alternateSnapshot = await feed.snapshot({ actor: f.driver, claims: driver.claims, tripId: alternate });
      const subscribe = (tripId: string, cursor: string) =>
        socket.timeout(5000).emitWithAck('freshness:subscribe', { tripId, cursor });
      expect((await subscribe(alternate, alternateSnapshot.cursor)).ok).toBe(true);
      const superseded = subscribe(randomUUID(), alternateSnapshot.cursor);
      const latest = subscribe(trip, native.cursor!);
      expect(await Promise.all([superseded, latest])).toEqual([{ ok: false }, { ok: true }]);
      expect(socket.connected).toBe(true);
      mark('same-socket trip replacement and late denied proof preserve the latest channel');
      const step = async (run: () => Promise<unknown>, verify: () => boolean) => {
        const start = Date.now(); await run();
        const committed = Date.now();
        await relayOnce(db, redis, stream);
        await until(verify, dropNextNativeHint || !(measures.latencyMs as number[]).length ? 70000 : 10000);
        (measures.latencyMs as number[]).push(Date.now() - start);
        const latencies = (measures.commitReturnToRefetchMs ||= []) as number[];
        latencies.push(Date.now() - committed);
      };
      const safetyStarted = Date.now();
      await step(() => f.change(trip, 'accept'), () => web.data?.trip.status === 'accepted' && native.data?.trip.status === 'accepted');
      expect(dropNextNativeHint).toBe(false);
      expect(socket.connected).toBe(true);
      expect(Date.now() - safetyStarted).toBeGreaterThanOrEqual(59000);
      mark('silently dropped connected socket hint repaired by client PG reconciliation (default 60s)');
      await step(() => f.change(trip, 'arrive'), () => !!web.data?.stops[0].arrivedAt && !!native.data?.stops[0].arrivedAt);
      const load: any = await f.moveCargo(trip, shipment.orderId, f.staff, 'offer-load');
      const loading = await tripDetail(f.staff, trip);
      const rollbackCount = (await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.change`))[0].n;
      await expect(db.$transaction(async tx => {
        await mutateTripCargoInTransaction(tx, f.staff, trip, loading.currentStopId, shipment.orderId, 'cancel', {
          operationId: randomUUID(), expectedVersion: loading.entries[0].sessionVersion,
          expectedTripVersion: loading.trip.version, parcelIds: shipment.ids, offerId: load.offerId,
        });
        throw Error('Abort nested receipt');
      })).rejects.toThrow('Abort nested receipt');
      expect((await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.change`))[0].n).toBe(rollbackCount);
      mark('nested canonical cargo rollback leaves no capture or custody change');
      await f.moveCargo(trip, shipment.orderId, f.driver, 'accept-load', load.offerId);
      await f.change(trip, 'depart');
      await step(() => f.change(trip, 'arrive'), () => !!web.data?.stops[1].arrivedAt && !!native.data?.stops[1].arrivedAt);
      const before = await tripDetail(f.driver, trip);
      const narrowContext = { actor: narrowActor, claims: narrowSession.claims, tripId: trip };
      const narrowCursor = (await feed.snapshot(narrowContext)).cursor;
      const dirtyBefore = web.reads;
      await f.moveCargo(trip, shipment.orderId, f.driver, 'offer-unload');
      await until(() => web.reads > dirtyBefore && web.state === 'current');
      const beforeReceiptVersion = (await tripDetail(f.driver, trip)).trip.version;
      const receipt: any = await f.receiveAt(shipment.orderId, f.hub);
      await relayOnce(db, redis, stream);
      await until(() => web.data?.entries[0]?.warehouseId === f.hub && native.data?.entries[0]?.warehouseId === f.hub);
      const narrowReplay = await feed.reconcile(narrowContext, narrowCursor);
      expect(!narrowReplay.resync && narrowReplay.events.length).toBe(0);
      mark('origin-only warehouse receives no destination offer/receipt event metadata');
      const hiddenCursor = (await feed.snapshot(narrowContext)).cursor;
      const hiddenShipment = await f.freshShipment();
      const hiddenTrip = randomUUID();
      const draftInput = {
        routeMode: 'direct', warehouseIds: [f.wh, f.hub],
        driverMembershipId: f.driver.companyMembershipId, vehicleId: f.vehicleId,
        plannedDepartureAt: new Date(Date.now() + 3600000).toISOString(), departureTimezone: 'Asia/Tashkent',
        entries: hiddenShipment.ids.map((parcelId: string) => ({
          orderId: hiddenShipment.orderId, parcelId, loadSequence: 1, unloadSequence: 2,
        })),
      };
      await saveTripDraft(f.planner, hiddenTrip, { ...draftInput, operationId: randomUUID(), expectedVersion: 0 }, true);
      await db.$executeRaw`UPDATE freshness.change SET source_valid=false WHERE trips @> ARRAY[${hiddenTrip}::uuid]`;
      expect(await feed.reconcile(narrowContext, hiddenCursor)).toMatchObject({ resync: false, events: [] });
      for (let i = 0; i < 100; i++) {
        await saveTripDraft(f.planner, hiddenTrip, { ...draftInput, operationId: randomUUID(), expectedVersion: i }, false);
      }
      expect(await feed.reconcile(narrowContext, hiddenCursor)).toMatchObject({ resync: false, events: [] });
      await db.$executeRaw`UPDATE freshness.change SET source_valid=true WHERE trips @> ARRAY[${hiddenTrip}::uuid]`;
      mark('hidden invalid source and 101 unrelated committed changes do not force resync');
      const authorityCursor = (await feed.snapshot(narrowContext)).cursor;
      await revokeNarrow();
      await f.supplement(narrowActor, 'linehaul-warehouse.v1', [f.wh, f.hub]);
      expect((await feed.reconcile(narrowContext, authorityCursor)).resync).toBe(true);
      const expandedCursor = (await feed.snapshot(narrowContext)).cursor;
      await revokeNarrow();
      await f.supplement(narrowActor, 'linehaul-warehouse.v1', [f.wh]);
      expect((await feed.reconcile(narrowContext, expandedCursor)).resync).toBe(true);
      await revokeNarrow();
      await expect(feed.snapshot(narrowContext)).rejects.toBeDefined();
      mark('legitimate scope expansion/contraction resync; exact grant revocation denies existing cursor');
      expect((await tripDetail(f.driver, trip)).trip.version).toBe(beforeReceiptVersion);
      expect(web.maxConcurrentReads).toBe(1);
      mark('arrival → unload offer → canonical receipt updates SSE and Socket.IO with unchanged trip version');
      await new Promise<void>(resolve => {
        const armed = (message: any) => { if (message.armed) { servers[0].child.off('message', armed); resolve(); } };
        servers[0].child.on('message', armed);
        servers[0].child.send({ revokeBeforeDispatch: bufferedUser.sid });
      });
      const bufferedStream = await sse(bufferedView.cursor!, bufferedUser, bufferedView);
      await until(bufferedStream.closed);
      expect(bufferedStream.frames()).toBe(0);
      await until(() => bufferedView.state === 'denied');
      expect(bufferedView.data).toBeNull();
      mark('revocation after replay scan suppresses buffered batch at final dispatch; denied view cleared');
      await stop(servers[0].child);
      await until(webStream.closed);
      servers[0] = await apiProcess();
      await web.refresh();
      expect(web.state).toBe('current');
      webStream = await sse(web.cursor!);
      mark('API process restart resumes from authoritative snapshot and client cursor');
      const source = await db.$queryRawUnsafe<any[]>(`SELECT * FROM freshness.capture_receipt WHERE kind='warehouse' ORDER BY operation LIMIT 1`);
      expect(source.length).toBe(1);
      await expect(db.$executeRawUnsafe(`INSERT INTO freshness.capture_receipt(kind,operation,event,tenant,company,hash) VALUES('warehouse',$1::uuid,$2::uuid,$3::uuid,$4::uuid,$5)`, source[0].operation, randomUUID(), f.foreign.tenantId, f.foreign.companyId, source[0].hash)).rejects.toBeDefined();
      await expect(db.$executeRawUnsafe(`UPDATE freshness.capture_receipt SET hash='changed' WHERE event=$1::uuid`, source[0].event)).rejects.toBeDefined();
      mark('cross-owner source capture and receipt mutation rejected by PostgreSQL');
      const count = await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.change`);
      await expect(db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`UPDATE freshness.clock SET seq=seq+1 WHERE tenant=$1::uuid AND company=$2::uuid`, f.staff.tenantId, f.staff.companyId);
        throw Error('Injected rollback');
      })).rejects.toThrow('Injected rollback');
      expect((await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.change`))[0].n).toBe(count[0].n);
      mark('rollback preserves committed change count');
      // Publication ambiguity leaves a stable durable record, permitting duplicate wake-up.
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET state='ready',token=NULL,lease=NULL,retry_at=clock_timestamp()`);
      await relayOnce(db, redis, stream, async () => { throw Error('Crash after append'); });
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET retry_at=clock_timestamp()`);
      await relayOnce(db, redis, stream);
      expect(await redis.xlen(stream)).toBeGreaterThan(0);
      mark('ambiguous append retries idempotent wake-up');
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET state='published',token=NULL,lease=NULL`);
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET state='ready',retry_at=clock_timestamp()
        WHERE event IN (SELECT event FROM freshness.change ORDER BY seq DESC LIMIT 4)`);
      const crash = fork(join(__dirname, '../../isolated/freshness-pilot/crash-relay.ts'), [], { execArgv: ['-r', 'ts-node/register/transpile-only'], stdio: 'ignore', env: { ...process.env } });
      expect(await new Promise(resolve => crash.once('exit', resolve))).toBe(41);
      expect((await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.delivery WHERE state='claimed'`))[0].n).toBeGreaterThan(0);
      const crashedClaim = (await db.$queryRawUnsafe<Array<{ event: string; token: string }>>(`SELECT event,token FROM freshness.delivery WHERE state='claimed' LIMIT 1`))[0];
      await until(async () => (await db.$queryRaw<Array<{ expired: boolean }>>`
        SELECT lease<clock_timestamp() AS expired FROM freshness.delivery WHERE event=${crashedClaim.event}::uuid
      `)[0].expired, 35000);
      await Promise.all([relayOnce(db, redis, stream), relayOnce(db, redis, stream)]);
      expect(await db.$queryRaw`
        SELECT state FROM freshness.delivery WHERE event=${crashedClaim.event}::uuid
      `).toEqual([{ state: 'published' }]);
      const [stale] = await db.$queryRaw<Array<{ finished: boolean }>>`
        SELECT freshness.finish(${crashedClaim.event}::uuid,${crashedClaim.token}::uuid,true) AS finished`;
      expect(stale.finished).toBe(false);
      mark('real relay process dies after append; expired leases recover with two claimers; stale token cannot finish');
      const exhausted = (await db.$queryRawUnsafe<any[]>(`SELECT event FROM freshness.delivery LIMIT 1`))[0].event;
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET state='claimed',token=$2::uuid,lease=clock_timestamp()-interval '1 second',attempts=10 WHERE event=$1::uuid`, exhausted, randomUUID());
      await relayOnce(db, redis, stream);
      expect((await db.$queryRawUnsafe<any[]>(`SELECT state FROM freshness.delivery WHERE event=$1::uuid`, exhausted))[0].state).toBe('paused');
      mark('exhausted expired lease pauses publication while the source log stays replayable');
      const c = { actor: f.staff, claims: staff.claims, tripId: trip };
      const old = await feed.snapshot(c);
      expect((await feed.reconcile(c, old.cursor.slice(0, -4) + 'AAAA')).resync).toBe(true);
      const invalid = await db.$queryRawUnsafe<any[]>(`SELECT event FROM freshness.change WHERE trips @> ARRAY[$1::uuid] ORDER BY seq DESC LIMIT 1`, trip);
      await db.$executeRawUnsafe(`UPDATE freshness.change SET source_valid=false WHERE event=$1::uuid`, invalid[0].event);
      const initialCursor = (feed as any).seal({ binding: await feed.proof(c), seq: '0', expires: Date.now() + 1000 });
      expect((await feed.reconcile(c, initialCursor)).resync).toBe(true);
      await db.$executeRawUnsafe(`UPDATE freshness.change SET source_valid=true WHERE event=$1::uuid`, invalid[0].event);
      const expiredCursor = (feed as any).seal({ binding: await feed.proof(c), seq: '0', expires: Date.now() - 1 });
      expect((await feed.reconcile(c, expiredCursor)).resync).toBe(true);
      mark('tampered/expired cursor resync; unverifiable source cannot mark view current');
      let releaseSnapshot!: () => void, enteredSnapshot!: () => void;
      const snapshotGate = new Promise<void>(resolve => { releaseSnapshot = resolve; });
      const snapshotEntered = new Promise<void>(resolve => { enteredSnapshot = resolve; });
      const heldDb = new Proxy(db, { get(target, property) {
        if (property !== '$transaction') {
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (callback: any, options: any) => target.$transaction(async tx => callback(new Proxy(tx, { get(transaction, key) {
          const value = Reflect.get(transaction, key);
          if (key === '$queryRaw') return async (query: TemplateStringsArray, ...args: unknown[]) => {
            if (query[0].includes('FROM freshness.read_clock')) { enteredSnapshot(); await snapshotGate; }
            return (value as Function).apply(transaction, [query, ...args]);
          };
          return typeof value === 'function' ? value.bind(transaction) : value;
        } })), options);
      } });
      const heldSnapshot = new FreshnessFeed(heldDb, Buffer.from(process.env.CP_FRESHNESS_CURSOR_KEY!, 'hex')).snapshot(c);
      await Promise.race([snapshotEntered, heldSnapshot.then(() => { throw Error('Snapshot clock gate was not reached'); })]);
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET state='paused',token=NULL,lease=NULL`);
      dependency('stop', 'REDIS');
      const redisOutageStart = Date.now();
      await f.change(trip, 'complete');
      releaseSnapshot();
      const racedSnapshot = await heldSnapshot;
      expect(racedSnapshot.data.trip.status).not.toBe('completed');
      const racedReplay = await feed.reconcile(c, racedSnapshot.cursor);
      expect(!racedReplay.resync && racedReplay.events.length).toBeTruthy();
      mark('repeatable snapshot held across commit retains old data/watermark; replay repairs gap');
      await relayOnce(db, redis, stream);
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET state='paused',token=NULL,lease=NULL`);
      const replay = await feed.reconcile(c, old.cursor);
      expect(!replay.resync && replay.events.length).toBeTruthy();
      await until(() => web.data?.trip.status === 'completed' && native.data?.trip.status === 'completed');
      measures.redisOutagePgReconciliationMs = Date.now() - redisOutageStart;
      dependency('start', 'REDIS');
      await until(async () => { try { return await redis.ping() === 'PONG'; } catch { return false; } });
      await redis.del(stream);
      mark('valid paused replay and stream-loss recovery through PG safety net');
      await db.$executeRawUnsafe(`UPDATE freshness.change SET created_at=clock_timestamp()-interval '25 hours'`);
      await prunePrefix(db, f.staff.tenantId, f.staff.companyId, new Date(Date.now() + 1000));
      expect((await db.$queryRawUnsafe<any[]>(`SELECT floor FROM freshness.clock WHERE tenant=$1::uuid AND company=$2::uuid`, f.staff.tenantId, f.staff.companyId))[0].floor).toBe(0n);
      await db.$executeRawUnsafe(`UPDATE freshness.delivery SET state='published',token=NULL,lease=NULL`);
      for (let i = 0; i < 4; i++) await prunePrefix(db, f.staff.tenantId, f.staff.companyId, new Date());
      expect((await feed.reconcile(c, old.cursor)).resync).toBe(true);
      expect((await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.capture_receipt`))[0].n).toBeGreaterThan(0);
      const replayCount = (await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.change`))[0].n;
      await db.$transaction(async tx => collectChange(tx, { kind: source[0].kind, operationId: source[0].operation }));
      expect((await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.change`))[0].n).toBe(replayCount);
      mark('paused prefix pins retention; expired cursor resync; durable dedupe receipts retained');
      // Exact-session cursor binding, buffered delivery revocation and independence.
      const other = { actor: f.staff, claims: independent.claims, tripId: trip };
      expect((await feed.reconcile(other, (await feed.snapshot(c)).cursor)).resync).toBe(true);
      const revokedAt = Date.now();
      await db.userRefreshSession.update({ where: { id: staff.sid }, data: { revokedAt: new Date() } });
      await until(webStream.closed, 7000);
      await until(() => web.state === 'denied');
      expect(web.data).toBeNull();
      await expect(feed.snapshot(c)).rejects.toBeDefined();
      expect((await feed.snapshot(other)).data.trip.status).toBe('completed');
      measures.revokedIdleClosureMs = Date.now() - revokedAt;
      mark('exact-session binding, revoked open SSE closure and unrelated session preservation');
      const rotated = await session(f.staff);
      const rotationContext = { actor: f.staff, claims: rotated.claims, tripId: trip };
      const rotationCursor = (await feed.snapshot(rotationContext)).cursor;
      const successor = await refreshUserSession({ refreshToken: rotated.refreshToken });
      await expect(feed.snapshot(rotationContext)).rejects.toBeDefined();
      const successorClaims = jwt.verify(successor.token, process.env.JWT_SECRET!) as typeof rotated.claims;
      expect((await feed.reconcile({ ...rotationContext, claims: successorClaims }, rotationCursor)).resync).toBe(true);
      mark('real application refresh rotation denies old stream session and resyncs old cursor');
      const assuranceUser = await session(f.planner);
      const assuranceContext = { actor: f.planner, claims: assuranceUser.claims, tripId: trip };
      await feed.proof(assuranceContext);
      await db.$executeRawUnsafe(`UPDATE identity_security.user_state SET security_version=security_version+1 WHERE user_id=$1::uuid`, f.planner.id);
      await expect(feed.proof(assuranceContext)).rejects.toBeDefined();
      const passwordOnly = await session(f.planner);
      await db.$executeRawUnsafe(`UPDATE identity_security.user_state SET required_mfa=true WHERE user_id=$1::uuid`, f.planner.id);
      await expect(feed.proof({ ...assuranceContext, claims: passwordOnly.claims })).rejects.toBeDefined();
      await db.$executeRawUnsafe(`UPDATE identity_security.user_state SET required_mfa=false WHERE user_id=$1::uuid`, f.planner.id);
      await feed.proof(other);
      mark('enabled identity security rejects stale assurance and MFA-required password-only session; unrelated user remains admitted');
      const pgWatch = new PilotScheduler<Awaited<ReturnType<typeof tripDetail>>>(signal => snapshot(0, independent, signal));
      schedulers.push(pgWatch);
      await pgWatch.refresh();
      const pgStream = await sse(pgWatch.cursor!, independent, pgWatch);
      const dbFailureStart = Date.now();
      dependency('stop', 'PG');
      await until(pgStream.closed, 7000);
      measures.databaseFailureIdleClosureMs = Date.now() - dbFailureStart;
      dependency('start', 'PG');
      await until(async () => { try { await db.$queryRawUnsafe('SELECT 1'); return true; } catch { return false; } }, 15000);
      // A failure in the auth pre-handler can return 401 during an outage.
      // Keep that scheduler denied until fresh admission explicitly establishes context.
      await until(async () => {
        try { await snapshot(0, independent); return true; } catch { return false; }
      }, 15000);
      pgWatch.changeContext(signal => snapshot(0, independent, signal));
      await pgWatch.refresh();
      expect(pgWatch.state).toBe('current');
      mark('real PostgreSQL outage stops delivery; fresh admission after restore permits a snapshot');
      // Context fencing and lost responses stay within the same read queue.
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const changing = new PilotScheduler(async () => { await gate; return { data: 'old', cursor: 'old' }; });
      schedulers.push(changing);
      const waiting = changing.refresh(); await sleep(50);
      changing.changeContext(async () => ({ data: 'new', cursor: 'new' })); release();
      await waiting;
      expect(changing.data).toBe('new');
      mark('delayed old-context response discarded');
      // Deterministic checks above gate a bounded concurrent reconnect/refetch test.
      const start = Date.now();
      const users = await Promise.all(Array.from({ length: 12 }, (_, index) => session(index % 2 ? f.driver : f.staff)));
      const clients = users.map((user, index) => new PilotScheduler<Awaited<ReturnType<typeof tripDetail>>>(signal => snapshot(index % 2, user, signal)));
      schedulers.push(...clients);
      await Promise.all(clients.flatMap(client => Array.from({ length: 10 }, () => client.refresh())));
      expect(clients.every(client => client.state === 'current' && client.reads === 1)).toBe(true);
      measures.boundedReadStorm = { clients: 12, triggers: 120, actualReads: clients.reduce((sum, client) => sum + client.reads, 0), elapsedMs: Date.now() - start };
      mark('12-client120-trigger coalescing test after deterministic checks');
      const reconnectStart = Date.now();
      await Promise.all(clients.map(async (client, index) => {
        if (index % 2 === 0) { await sse(client.cursor!, users[index], client); return; }
        const connection = io(servers[1].address, { transports: ['websocket'], auth: { token: users[index].token }, reconnection: false });
        sockets.push(connection);
        await new Promise<void>((resolve, reject) => { connection.on('driver:realtime:ready', () => resolve()); connection.on('connect_error', reject); });
        connection.on('freshness.invalidate', value => { void client.hint(value); });
        const result = await new Promise<any>(resolve => connection.emit('freshness:subscribe', { tripId: trip, cursor: client.cursor }, resolve));
        expect(result.ok).toBe(true);
      }));
      measures.reconnectStorm = { realConnections: 12, elapsedMs: Date.now() - reconnectStart };
      const worker = fork(join(__dirname, '../../isolated/freshness-pilot/relay-worker.ts'), [], { execArgv: ['-r', 'ts-node/register/transpile-only'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env } });
      workers.push(worker);
      const hotStart = Date.now();
      let mutationCount = 0;
      for (let batch = 0; batch < 5; batch++) {
        const shipments = await Promise.all([f.freshShipment(), f.freshShipment()]);
        await Promise.all(shipments.map(shipment => saveTripDraft(f.planner, randomUUID(), {
          operationId: randomUUID(), expectedVersion: 0, routeMode: 'direct', warehouseIds: [f.wh, f.hub],
          driverMembershipId: f.driver.companyMembershipId, vehicleId: f.vehicleId,
          plannedDepartureAt: new Date(Date.now() + 3600000).toISOString(), departureTimezone: 'Asia/Tashkent',
          entries: shipment.ids.map((parcelId: string) => ({ orderId: shipment.orderId, parcelId, loadSequence: 1, unloadSequence: 2 })),
        }, true)));
        mutationCount += 2;
      }
      const mutationElapsed = Date.now() - hotStart;
      const gaps = await db.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM freshness.clock k
        CROSS JOIN LATERAL generate_series(k.floor+1,k.seq) AS g(n)
        WHERE k.tenant=$1::uuid AND k.company=$2::uuid AND NOT EXISTS(
          SELECT 1 FROM freshness.change c WHERE c.tenant=k.tenant AND c.company=k.company AND c.seq=g.n)`, f.staff.tenantId, f.staff.companyId);
      expect(gaps[0].n).toBe(0);
      await until(async () => (await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM freshness.delivery WHERE state IN ('ready','claimed')`))[0].n === 0, 15000);
      measures.hotCompany = { committedDraftMutations: mutationCount, simultaneousWriters: 2, mutationElapsedMs: mutationElapsed, mutationsPerSecond: mutationCount * 1000 / mutationElapsed, relayDrainedMs: Date.now() - hotStart };
      expect(clients.every(client => client.reads === 1)).toBe(true);
      mark('same-company two-writer capture and supervised automatic relay drain; other-trip hints do not refetch selected trip');
      measures.apiMetrics = await Promise.all(servers.map(server => new Promise(resolve => {
        const timer = setTimeout(() => resolve({ unavailable: true }), 2000);
        const listener = (message: any) => { if (message.metrics) { clearTimeout(timer); server.child.off('message', listener); resolve(message.metrics); } };
        server.child.on('message', listener); server.child.send('metrics');
      })));
      expect((measures.apiMetrics as Array<{ wakeups: number }>).every(m => m.wakeups > 0)).toBe(true);
      await stop(worker);
      expect(worker.exitCode).toBe(0);
      measures.relayGracefulShutdown = true;
      measures.receiptResultPresent = !!receipt;
      measures.originalTripVersion = before.trip.version;
      measures.nativeSocketHintFrames = nativeSocketHints;
      writeFileSync(join(process.env.CP_FRESHNESS_EVIDENCE!, 'new-feed.json'), JSON.stringify(measures, null, 2), { mode: 0o600 });
    } finally {
      if (previousIdentityFlag === undefined) delete process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED;
      else process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED = previousIdentityFlag;
      for (const scheduler of schedulers) scheduler.stop();
      for (const abort of aborts) abort.abort();
      for (const socket of sockets) socket.disconnect();
      for (const worker of workers) await stop(worker);
      for (const server of servers) await stop(server.child);
      redis.disconnect();
    }
  }, 360000);
}
