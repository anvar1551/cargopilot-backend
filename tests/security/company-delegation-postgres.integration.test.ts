jest.setTimeout(30000);
jest.mock("../../src/config/prismaClient", () => ({ __esModule: true, default: new Proxy({}, {
        get: (_target, key) => { const value = (mockDb as any)[key]; return typeof value === "function" ? value.bind(mockDb) : value; },
    }) }));
jest.mock("../../src/config/redis", () => ({ getRedisClient: async () => null, getRedisPrefix: () => "synthetic",
    withRedisTimeout: (_name: any, work: any) => work() }));
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { generateKeyPairSync, createHash, randomUUID, sign } from "node:crypto";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { onboardTenant, canonicalOnboardingPermit, ONBOARDING_OPERATOR, ONBOARDING_PROFILE, ONBOARDING_PERMISSIONS, ONBOARDING_PROFILE_V2 } from "../../src/modules/identity-access/application/tenant-onboarding";
import { normalizeTenantOnboardingIntent } from "../../src/modules/identity-access/application/tenant-onboarding-intent";
import { SYSTEM_PERMISSIONS } from "../../src/modules/identity-access/permission-registry";
import { loginUser } from "../../src/modules/identity-access/application/auth.service";
const url = process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL, run = process.env.CARGOPILOT_WORKER_RUN_ID;
if (!url || !run || !/^[a-f0-9]{12}$/.test(run))
    throw Error("Disposable onboarding identity required");
const target = new URL(url);
if (target.hostname !== "127.0.0.1" || target.username !== "cp_worker_it" || target.password !== "synthetic-worker-only" || target.pathname !== `/cp_worker_${run}`)
    throw Error("Refusing existing database");
const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 1000, options: "-c statement_timeout=5000 -c lock_timeout=3000" });
let mockDb: PrismaClient;
const keys = generateKeyPairSync("ed25519"); // In-memory test-only private key.
const keyFingerprint = createHash("sha256").update(keys.publicKey.export({ type: "spki", format: "der" })).digest("hex");
const directory = mkdtempSync(join(tmpdir(), "cp-onboarding-pg-")), registryPath = join(directory, "registry.json");
const registry = { version: 1, enabled: true, revoked: false, operatorId: ONBOARDING_OPERATOR,
    profileRevision: ONBOARDING_PROFILE_V2, keyFingerprint, publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }) };
const password = randomUUID() + "-test-only";
const credentialHash = bcrypt.hashSync(password, 12);
const credentialCommitment = createHash("sha256").update(credentialHash).digest("hex");
const intent = () => {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    return {
        operationId: randomUUID(), tenant: { code: `SYN-T-${suffix}`, name: "Synthetic tenant" },
        company: { code: `SYN-C-${suffix}`, name: "Synthetic company" },
        administrator: { email: `synthetic-${suffix}@example.invalid`, name: "Synthetic administrator" },
        profileRevision: ONBOARDING_PROFILE_V2, credentialCommitment, reason: "Synthetic owner-approved onboarding"
    };
};
function request(input = intent()) {
    const normalized = normalizeTenantOnboardingIntent(input), now = Date.now();
    const permit = { version: 1, operatorId: ONBOARDING_OPERATOR, keyFingerprint,
        operationId: normalized.intent.operationId, intentFingerprint: normalized.fingerprint,
        profileRevision: ONBOARDING_PROFILE_V2, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 240000).toISOString() };
    return { intent: input, permit, signature: sign(null, Buffer.from(canonicalOnboardingPermit(permit)), keys.privateKey).toString("base64"), initialCredentialHash: credentialHash };
}
const tables = ["Tenant", "Organization", "User", "TenantMembership", "CompanyMembership", "Role", "RolePermission", "MembershipRole", "MembershipScope", "TenantOnboardingReceipt", "CompanyDelegationAuthority", "CompanyInvitation", "CompanyOperationalGrant", "CompanyDelegationAction", "UserRefreshSession", "CredentialSecurityEvent", "WarehouseIncidentDelegationCeiling"];
async function counts() { const result: Record<string, number> = {}; for (const table of tables)
    result[table] = Number((await pool.query(`SELECT count(*) AS count FROM "${table}"`)).rows[0].count); return result; }
beforeAll(async () => {
    const marker = await pool.query('SELECT "runId" FROM "_CPDisposableRun"');
    if (marker.rows.length !== 1 || marker.rows[0].runId !== run)
        throw Error("Disposable marker mismatch");
    mockDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 4,
            connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000,
            options: "-c statement_timeout=10000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=15000" }) });
    await mockDb.permission.createMany({ data: SYSTEM_PERMISSIONS, skipDuplicates: true });
    process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH = registryPath;
    process.env.JWT_SECRET = randomUUID();
    process.env.REFRESH_TOKEN_SECRET = randomUUID();
}, 30000);
beforeEach(() => writeFileSync(registryPath, JSON.stringify(registry)));
afterAll(async () => {
    await mockDb?.$disconnect();
    await pool.end();
    unlinkSync(registryPath);
    rmdirSync(directory); // Exact run-owned public-key files only.
    delete process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH;
});
import { createCompanyInvitation, acceptCompanyInvitation, mutateCompanyOperationalGrant, authorizeCompanyDelegator, cancelCompanyInvitation } from "../../src/modules/identity-access/application/company-delegation";
import { DELEGATION_REVISION, delegationFingerprint, warehouseIdsSchema } from "../../src/modules/identity-access/application/operational-profiles";
import jwt from "jsonwebtoken";
import Fastify from "fastify";
import { fastifyAuth } from "../../src/modules/identity-access/transport/fastify-auth";
import { hasLiveAccessSession } from "../../src/modules/identity-access/application/access-session";
async function admin() { const args = request(), result = await onboardTenant(mockDb, args); const login = await loginUser({ email: args.intent.administrator.email, password }); return { ...result, actor: { ...login.user, id: login.user.userId }, login }; }
const inviteInput = (extra: any = {}) => ({ operationId: randomUUID(), email: randomUUID() + "@example.invalid", profileRevision: "operational-clerk.v1", warehouseIds: [], reason: "Synthetic approved invitation", ...extra });
async function enrolled(a: any, extra: any = {}) { const input = inviteInput(extra), invitation = await createCompanyInvitation(mockDb, a.actor, input); const pass = randomUUID() + "-synthetic"; const accepted = await acceptCompanyInvitation(mockDb, { token: invitation.token, operationId: randomUUID(), name: "Synthetic recipient", password: pass }); return { input, invitation, accepted, pass }; }
function ownerRequest(membershipId: string, warehouseIds: string[] = [], action = "operator-authorize") { const intent = { operationId: randomUUID(), membershipId, action, warehouseIds: warehouseIdsSchema.parse(warehouseIds), ceilingRevision: DELEGATION_REVISION, profileRevision: ONBOARDING_PROFILE_V2, reason: "Synthetic reviewed owner authority" }; const now = Date.now(); const permit = { version: 1, operatorId: ONBOARDING_OPERATOR, keyFingerprint, operationId: intent.operationId, intentFingerprint: delegationFingerprint("operator-authority", intent), profileRevision: ONBOARDING_PROFILE_V2, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 240000).toISOString() }; return { intent, permit, signature: sign(null, Buffer.from(canonicalOnboardingPermit(permit)), keys.privateKey).toString("base64") }; }
async function graphDigest() { const graph: Record<string, unknown> = {}; for (const table of tables)
    graph[table] = (await pool.query(`SELECT to_jsonb(record) AS row FROM "${table}" AS record ORDER BY to_jsonb(record)::text`)).rows; return createHash("sha256").update(JSON.stringify(graph)).digest("hex"); }
async function unchanged(work: () => Promise<unknown>) { const before = await graphDigest(); await expect(work()).rejects.toThrow(); expect(await graphDigest()).toBe(before); }
it("v2 creates separate accepted authority; v1 stays exactly six grants with no automatic ceiling", async () => {
    const a = await admin();
    const auth = await pool.query('SELECT * FROM "CompanyDelegationAuthority" WHERE "membershipId"=$1', [a.companyMembershipId]);
    expect(auth.rows[0].warehouseIds).toEqual([]);
    expect(a.actor.permissionCodes.sort()).toEqual([...ONBOARDING_PERMISSIONS, "membership.invite", "membership.delegateOperational"].sort());
    writeFileSync(registryPath, JSON.stringify({ ...registry, profileRevision: ONBOARDING_PROFILE }));
    const args = request();
    args.intent.profileRevision = ONBOARDING_PROFILE;
    const permit = { ...args.permit, profileRevision: ONBOARDING_PROFILE, intentFingerprint: normalizeTenantOnboardingIntent(args.intent).fingerprint };
    args.permit = permit;
    args.signature = sign(null, Buffer.from(canonicalOnboardingPermit(permit)), keys.privateKey).toString("base64");
    const b = await onboardTenant(mockDb, args);
    expect((await pool.query('SELECT * FROM "CompanyDelegationAuthority" WHERE "membershipId"=$1', [b.companyMembershipId])).rows).toHaveLength(0);
});
it("new enrollment/login creates only the approved profile, matching invitation retry has no token and conflicts reject", async () => {
    const a = await admin(), input = inviteInput(), first = await createCompanyInvitation(mockDb, a.actor, input), before = await counts();
    const retry = await createCompanyInvitation(mockDb, a.actor, { ...input, email: input.email.toUpperCase() });
    expect(retry.token).toBeUndefined();
    expect(retry.invitationId).toBe(first.invitationId);
    expect(await counts()).toEqual(before);
    await unchanged(() => createCompanyInvitation(mockDb, a.actor, { ...input, profileRevision: "operational-dispatcher.v1" }));
    const op = randomUUID(), result = await acceptCompanyInvitation(mockDb, { token: first.token, operationId: op, name: "Synthetic", password });
    const login = await loginUser({ email: input.email, password });
    expect(login.user.companyMembershipId).toBe(result.companyMembershipId);
    expect(login.user.permissionCodes.sort()).toEqual([...ONBOARDING_PERMISSIONS].sort());
    const graph = await counts();
    expect(await acceptCompanyInvitation(mockDb, { token: first.token, operationId: op }, login.token)).toEqual(result);
    expect(await counts()).toEqual(graph);
    await unchanged(() => acceptCompanyInvitation(mockDb, { token: first.token, operationId: randomUUID() }, login.token));
});
it("existing recipient must authenticate exact identity; no password replacement or email adoption", async () => {
    const a = await admin(), b = await admin(), input = inviteInput({ email: b.actor.email }), inv = await createCompanyInvitation(mockDb, a.actor, input);
    await unchanged(() => acceptCompanyInvitation(mockDb, { token: inv.token, operationId: randomUUID(), name: "Adopt", password }));
    await unchanged(() => acceptCompanyInvitation(mockDb, { token: inv.token, operationId: randomUUID() }, a.login.token));
    await unchanged(() => acceptCompanyInvitation(mockDb, { token: inv.token, operationId: randomUUID() }, jwt.sign({ ...jwt.decode(b.login.token) as object, id: a.actor.id }, process.env.JWT_SECRET!)));
    const old = await mockDb.user.findUniqueOrThrow({ where: { id: b.actor.id } });
    const accepted = await acceptCompanyInvitation(mockDb, { token: inv.token, operationId: randomUUID() }, b.login.token);
    expect(accepted.userId).toBe(b.actor.id);
    expect((await mockDb.user.findUniqueOrThrow({ where: { id: b.actor.id } })).password).toBe(old.password);
});
it("concurrent token acceptance creates one membership/grant/audit and no duplicate graph", async () => {
    const a = await admin(), input = inviteInput(), inv = await createCompanyInvitation(mockDb, a.actor, input), before = await counts();
    const body = { token: inv.token, operationId: randomUUID(), name: "Concurrent", password };
    const results = await Promise.allSettled([acceptCompanyInvitation(mockDb, body), acceptCompanyInvitation(mockDb, body)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    const after = await counts();
    expect(after.User - before.User).toBe(1);
    expect(after.CompanyMembership - before.CompanyMembership).toBe(1);
    expect(after.CompanyOperationalGrant - before.CompanyOperationalGrant).toBe(1);
    expect(after.CompanyDelegationAction - before.CompanyDelegationAction).toBe(1);
});
it("ceilings, foreign warehouse scopes, forbidden profiles and self grants deny without effects", async () => {
    const a = await admin(), b = await admin();
    await unchanged(() => createCompanyInvitation(mockDb, a.actor, inviteInput({ email: a.actor.email })));
    await unchanged(() => createCompanyInvitation(mockDb, a.actor, inviteInput({ profileRevision: "finance-checker.v1" })));
    await unchanged(() => createCompanyInvitation(mockDb, a.actor, inviteInput({ profileRevision: "operational-warehouse.v1", warehouseIds: [randomUUID()] })));
    await unchanged(() => createCompanyInvitation(mockDb, { ...a.actor, tenantId: b.tenantId }, inviteInput()));
    await unchanged(() => mutateCompanyOperationalGrant(mockDb, a.actor, { operationId: randomUUID(), membershipId: a.companyMembershipId, action: "grant", profileRevision: "operational-clerk.v1", warehouseIds: [], reason: "self" }));
    const w = await mockDb.warehouse.create({ data: { name: "Synthetic warehouse", location: "Synthetic foreign location", tenantId: b.tenantId } });
    await unchanged(() => authorizeCompanyDelegator(mockDb, ownerRequest(a.companyMembershipId, [w.id])));
});
it("owner authorizes exact warehouse ceiling; scoped enrollment excludes company access; targets remain company-bound", async () => {
    const a = await admin(), b = await admin();
    const w = await mockDb.warehouse.create({ data: { name: "Synthetic owned", location: "Synthetic owned location", tenantId: a.tenantId } });
    const permit = ownerRequest(a.companyMembershipId, [w.id]);
    await authorizeCompanyDelegator(mockDb, permit);
    const before = await counts();
    expect(await authorizeCompanyDelegator(mockDb, permit)).toMatchObject({ enabled: true });
    expect(await counts()).toEqual(before);
    const e = await enrolled(a, { profileRevision: "operational-warehouse.v1", warehouseIds: [w.id] });
    const login = await loginUser({ email: e.input.email, password: e.pass });
    expect(login.user.scopes).toEqual([{ scopeType: "warehouse", scopeRefId: w.id }]);
    expect(login.user.permissionCodes).not.toContain("membership.delegateOperational");
    await unchanged(() => mutateCompanyOperationalGrant(mockDb, b.actor, { operationId: randomUUID(), membershipId: e.accepted.companyMembershipId, action: "revoke", profileRevision: "operational-warehouse.v1", warehouseIds: [w.id], reason: "foreign" }));
});
it.each(["expired", "cancelled", "revoked-inviter"])("%s invitation rejects before membership writes", async (kind) => {
    const a = await admin(), input = inviteInput(), inv = await createCompanyInvitation(mockDb, a.actor, input);
    if (kind === "expired")
        await pool.query(`UPDATE "CompanyInvitation" SET "expiresAt"=now()-interval '1 second' WHERE id=$1`, [inv.invitationId]);
    if (kind === "cancelled")
        await cancelCompanyInvitation(mockDb, a.actor, { operationId: randomUUID(), invitationId: inv.invitationId, reason: "delivery cancelled" });
    if (kind === "revoked-inviter")
        await authorizeCompanyDelegator(mockDb, ownerRequest(a.companyMembershipId, [], "operator-revoke"));
    await unchanged(() => acceptCompanyInvitation(mockDb, { token: inv.token, operationId: randomUUID(), name: "Rejected", password }));
});
it("profile replacement/revocation atomically disables old HTTP/session authority without touching another company", async () => {
    const a = await admin(), e = await enrolled(a);
    const login = await loginUser({ email: e.input.email, password: e.pass });
    const claims = jwt.decode(login.token) as any;
    expect(await hasLiveAccessSession(claims)).toBe(true);
    const app = Fastify();
    app.get('/protected', { preHandler: fastifyAuth({ permission: "shipment.create" }) }, async () => ({ ok: true }));
    try {
        expect((await app.inject({ url: '/protected', headers: { authorization: 'Bearer ' + login.token } })).statusCode).toBe(200);
        const input = { operationId: randomUUID(), membershipId: e.accepted.companyMembershipId, action: "grant", profileRevision: "operational-dispatcher.v1", warehouseIds: [], reason: "operational change" };
        await mutateCompanyOperationalGrant(mockDb, a.actor, input);
        expect(await hasLiveAccessSession(claims)).toBe(false);
        expect((await app.inject({ url: '/protected', headers: { authorization: 'Bearer ' + login.token } })).statusCode).toBe(401);
        const updated = await loginUser({ email: e.input.email, password: e.pass });
        expect(updated.user.permissionCodes).toContain('shipment.assignCourier');
        expect(updated.user.permissionCodes).not.toContain('shipment.create');
        const before = await counts();
        expect(await mutateCompanyOperationalGrant(mockDb, a.actor, input)).toMatchObject({ action: 'grant' });
        expect(await counts()).toEqual(before);
        await unchanged(() => mutateCompanyOperationalGrant(mockDb, a.actor, { ...input, profileRevision: 'operational-clerk.v1' }));
        await mutateCompanyOperationalGrant(mockDb, a.actor, { ...input, operationId: randomUUID(), action: 'revoke' });
        expect(await hasLiveAccessSession(jwt.decode(updated.token) as any)).toBe(false);
        expect(await hasLiveAccessSession(jwt.decode(a.login.token) as any)).toBe(true);
        const m = await mockDb.companyMembership.findUniqueOrThrow({ where: { id: e.accepted.companyMembershipId }, include: { roles: true, scopes: true } });
        expect(m.roles).toHaveLength(0);
        expect(m.scopes).toHaveLength(0);
    }
    finally {
        await app.close();
    }
});
it("injected accepted-audit failure rolls back identity, grants, token consumption and receipts", async () => {
    const a = await admin(), input = inviteInput(), inv = await createCompanyInvitation(mockDb, a.actor, input);
    await pool.query(`CREATE FUNCTION cp_delegation_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='accept' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END; $$; CREATE TRIGGER cp_delegation_fail BEFORE INSERT ON "CompanyDelegationAction" FOR EACH ROW EXECUTE FUNCTION cp_delegation_fail();`);
    try {
        await unchanged(() => acceptCompanyInvitation(mockDb, { token: inv.token, operationId: randomUUID(), name: "Rollback", password }));
        expect((await pool.query('SELECT state FROM "CompanyInvitation" WHERE id=$1', [inv.invitationId])).rows[0].state).toBe('pending');
    }
    finally {
        await pool.query('DROP TRIGGER cp_delegation_fail ON "CompanyDelegationAction"; DROP FUNCTION cp_delegation_fail();');
    }
});
import { fork, ChildProcess } from "child_process";
import path from "path";
const WebSocket = require("ws");
type Peer = {
    child: ChildProcess;
    port: number;
    emit: (notificationId: string) => Promise<void>;
    close: () => Promise<void>;
};
async function startSocketPeer(): Promise<Peer> {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", JWT_SECRET: process.env.JWT_SECRET, CARGOPILOT_WORKER_TEST_DATABASE_URL: url, CARGOPILOT_WORKER_RUN_ID: run };
    for (const key of ["PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"])
        if (process.env[key])
            env[key] = process.env[key];
    const child = fork(path.join(__dirname, "socket-session-process.ts"), [], { execArgv: ["-r", "ts-node/register/transpile-only"], env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    // Bounded diagnostic capture without printing credentials/query arguments.
    let diagnosticBytes = 0;
    for (const stream of [child.stdout, child.stderr])
        stream?.on("data", buffer => { diagnosticBytes += buffer.length; if (diagnosticBytes > 65536)
            child.kill(); });
    const waitMessage = (predicate: (m: any) => boolean, ms: number) => new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(Error("Socket process deadline")); }, ms);
        const onMessage = (m: any) => { if (m?.kind === 'startup-failed' || m?.kind === 'failed') {
            cleanup();
            reject(Error("Socket process failed"));
        }
        else if (predicate(m)) {
            cleanup();
            resolve(m);
        } };
        const onExit = () => { cleanup(); reject(Error("Socket process exited")); };
        const cleanup = () => { clearTimeout(timer); child.off("message", onMessage); child.off("exit", onExit); };
        child.on("message", onMessage);
        child.on("exit", onExit);
    });
    const close = async () => { if (child.exitCode !== null)
        return; const ended = new Promise<void>(resolve => child.once("exit", () => resolve())); child.send({ kind: "shutdown" }); const timer = setTimeout(() => child.kill(), 5000); try {
        await ended;
    }
    finally {
        clearTimeout(timer);
    } };
    try {
        const ready = await waitMessage(m => m.kind === 'ready', 15000);
        return { child, port: ready.port, close, emit: async (notificationId: string) => { const request = randomUUID(), done = waitMessage(m => m.kind === 'done' && m.request === request, 10000); child.send({ kind: "emit-notification", request, notificationId }); await done; } };
    }
    catch (error) {
        await close();
        throw error;
    }
}
type Wire = {
    ws: any;
    events: any[];
    closed: Promise<void>;
};
async function connectWire(peer: Peer, token: string): Promise<Wire> {
    const ws = new WebSocket(`ws://127.0.0.1:${peer.port}/socket.io/?EIO=4&transport=websocket`), events: any[] = [];
    const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { ws.terminate(); reject(Error("Socket connection deadline")); }, 7000);
        ws.on("error", () => { clearTimeout(timer); reject(Error("Socket transport failure")); });
        ws.on("message", (buffer: any) => { const packet = buffer.toString(); if (packet.startsWith('0'))
            ws.send('40' + JSON.stringify({ token }));
        else if (packet === '2')
            ws.send('3');
        else if (packet.startsWith('42')) {
            const event = JSON.parse(packet.slice(2));
            events.push(event);
            if (event[0] === 'driver:realtime:ready') {
                clearTimeout(timer);
                resolve();
            }
        }
        else if (packet.startsWith('44')) {
            clearTimeout(timer);
            ws.terminate();
            reject(Error("Unauthorized socket"));
        } });
    });
    return { ws, events, closed };
}
async function awaitClosed(wire: Wire, ms = 7500) { let timer: NodeJS.Timeout | undefined; try {
    await Promise.race([wire.closed, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Revoked socket did not close")), ms); })]);
}
finally {
    if (timer)
        clearTimeout(timer);
} }
async function withSocketPeers(work: (peers: Peer[], wires: Wire[]) => Promise<void>) { const peers: Peer[] = [], wires: Wire[] = []; try {
    peers.push(await startSocketPeer());
    peers.push(await startSocketPeer());
    await work(peers, wires);
}
finally {
    for (const wire of wires)
        wire.ws.terminate();
    await Promise.all(peers.map(peer => peer.close()));
} }
it("managed-grant revocation disconnects existing sockets in two real isolated processes", async () => withSocketPeers(async (peers, wires) => { const a = await admin(), e = await enrolled(a), login = await loginUser({ email: e.input.email, password: e.pass }); for (const peer of peers)
    wires.push(await connectWire(peer, login.token)); await mutateCompanyOperationalGrant(mockDb, a.actor, { operationId: randomUUID(), membershipId: e.accepted.companyMembershipId, action: "revoke", profileRevision: "operational-clerk.v1", warehouseIds: [], reason: "Synthetic controlled revocation" }); await Promise.all(wires.map(wire => awaitClosed(wire, 15000))); expect(await hasLiveAccessSession(jwt.decode(login.token) as any)).toBe(false); }));
import authRoutes from "../../src/modules/identity-access/transport/fastify-routes";
import { BoundedLocalRateLimitStore, createAbuseRateLimiter } from "../../src/shared/http/abuseRateLimit";
it("actual invitation HTTP contracts enforce authority, safe errors and explicit authenticated acceptance", async () => {
    const a = await admin(), app = Fastify();
    await app.register(authRoutes, { prefix: '/api/auth', rateLimiter: createAbuseRateLimiter({ sharedStore: new BoundedLocalRateLimitStore() }) });
    try {
        const input = inviteInput();
        const denied = await app.inject({ method: 'POST', url: '/api/auth/company-invitations', payload: input });
        expect(denied.statusCode).toBe(401);
        const created = await app.inject({ method: 'POST', url: '/api/auth/company-invitations', headers: { authorization: 'Bearer ' + a.login.token }, payload: input });
        expect(created.statusCode).toBe(200);
        expect(created.headers['cache-control']).toBe('no-store');
        const invite = created.json();
        const accepted = await app.inject({ method: 'POST', url: '/api/auth/company-invitations/accept', payload: { token: invite.token, operationId: randomUUID(), name: 'Synthetic HTTP recipient', password } });
        expect(accepted.statusCode).toBe(200);
        expect(accepted.json()).not.toHaveProperty('password');
        const invalid = await app.inject({ method: 'POST', url: '/api/auth/company-invitations/accept', payload: { token: invite.token, operationId: randomUUID(), password, unknownSecret: 'never echo' } });
        expect(invalid.statusCode).toBe(400);
        expect(invalid.body).not.toContain(invite.token);
        expect(invalid.body).not.toContain(password);
        expect(invalid.body).not.toContain('never echo');
    }
    finally {
        await app.close();
    }
});
it("concurrent matching grants commit one authorization revision and one action receipt", async () => { const a = await admin(), e = await enrolled(a); const input = { operationId: randomUUID(), membershipId: e.accepted.companyMembershipId, action: "grant", profileRevision: "operational-dispatcher.v1", warehouseIds: [], reason: "Concurrent grant" }; const before = await counts(), version = (await mockDb.companyMembership.findUniqueOrThrow({ where: { id: e.accepted.companyMembershipId } })).authorizationVersion; const results = await Promise.all([mutateCompanyOperationalGrant(mockDb, a.actor, input), mutateCompanyOperationalGrant(mockDb, a.actor, input)]); expect(results[0]).toEqual(results[1]); expect((await counts()).CompanyDelegationAction - before.CompanyDelegationAction).toBe(1); expect((await mockDb.companyMembership.findUniqueOrThrow({ where: { id: e.accepted.companyMembershipId } })).authorizationVersion).toBe(version + 1); });
it("grant and revocation audit failures roll back roles, scopes, version and sessions", async () => { const a = await admin(), e = await enrolled(a); const login = await loginUser({ email: e.input.email, password: e.pass }); await pool.query(`CREATE FUNCTION cp_grant_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action IN ('grant','revoke') THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END; $$; CREATE TRIGGER cp_grant_fail BEFORE INSERT ON "CompanyDelegationAction" FOR EACH ROW EXECUTE FUNCTION cp_grant_fail();`); try {
    for (const action of ['grant', 'revoke'])
        await unchanged(() => mutateCompanyOperationalGrant(mockDb, a.actor, { operationId: randomUUID(), membershipId: e.accepted.companyMembershipId, action, profileRevision: 'operational-clerk.v1', warehouseIds: [], reason: 'Injected rollback' }));
    expect(await hasLiveAccessSession(jwt.decode(login.token) as any)).toBe(true);
}
finally {
    await pool.query('DROP TRIGGER cp_grant_fail ON "CompanyDelegationAction"; DROP FUNCTION cp_grant_fail();');
} });
it("missing context, unsupported driver profile, actor without accepted ceiling and unmanaged scopes reject", async () => { const a = await admin(), e = await enrolled(a), login = await loginUser({ email: e.input.email, password: e.pass }); await unchanged(() => createCompanyInvitation(mockDb, { ...a.actor, tenantId: "" }, inviteInput())); await unchanged(() => createCompanyInvitation(mockDb, a.actor, inviteInput({ profileRevision: 'driver.v1' }))); await unchanged(() => createCompanyInvitation(mockDb, { ...login.user, id: login.user.userId }, inviteInput())); await mockDb.membershipScope.create({ data: { membershipId: e.accepted.companyMembershipId, scopeType: 'warehouse', scopeRefId: randomUUID() } }); await unchanged(() => mutateCompanyOperationalGrant(mockDb, a.actor, { operationId: randomUUID(), membershipId: e.accepted.companyMembershipId, action: 'grant', profileRevision: 'operational-dispatcher.v1', warehouseIds: [], reason: 'Do not delete unmanaged scope' })); });
it("new delegation audit rejects UPDATE DELETE TRUNCATE and binds operator fingerprint", async () => { const a = await admin(); const receipt = (await pool.query(`SELECT "operatorKeyFingerprint" FROM "CompanyDelegationAction" WHERE "targetMembershipId"=$1 AND action='operator-authorize'`, [a.companyMembershipId])).rows[0]; expect(receipt.operatorKeyFingerprint).toBe(keyFingerprint); for (const statement of [`UPDATE "CompanyDelegationAction" SET reason='tamper'`, 'DELETE FROM "CompanyDelegationAction"', 'TRUNCATE "CompanyDelegationAction"'])
    await unchanged(() => pool.query(statement)); });

import { refreshUserSession, revokeRefreshSession } from "../../src/modules/identity-access/application/auth.service";
it("authenticated acceptance preserves live refresh lineage and rejects successor logout",async()=>{const a=await admin(),b=await admin(),input=inviteInput({email:b.actor.email}),inv=await createCompanyInvitation(mockDb,a.actor,input);const rotated=await refreshUserSession({refreshToken:b.login.refreshToken});expect(await hasLiveAccessSession(jwt.decode(b.login.token) as any)).toBe(true);const accepted=await acceptCompanyInvitation(mockDb,{token:inv.token,operationId:randomUUID()},b.login.token);expect(accepted.userId).toBe(b.actor.id);const d=await admin(),other=await createCompanyInvitation(mockDb,d.actor,inviteInput({email:b.actor.email}));await revokeRefreshSession(rotated.refreshToken);await unchanged(()=>acceptCompanyInvitation(mockDb,{token:other.token,operationId:randomUUID()},b.login.token));});

it("recipient audit compound constraint preserves actual acceptance and rejects a different user",async()=>{const a=await admin(),b=await admin(),e=await enrolled(a),before=await graphDigest();await expect(pool.query(`INSERT INTO "CompanyDelegationAction" ("operationId","tenantId","companyId",action,fingerprint,"actorUserId","actorMembershipId","targetMembershipId","recipientUserId",reason,result) VALUES ($1,$2,$3,'accept',$4,$5,$6,$7,$8,'Synthetic invalid recipient','{}')`,[randomUUID(),a.tenantId,a.companyId,'a'.repeat(64),a.actor.id,a.companyMembershipId,e.accepted.companyMembershipId,b.actor.id])).rejects.toMatchObject({code:'23503',constraint:'CompanyDelegationAction_recipient_context_fkey'});expect(await graphDigest()).toBe(before);const row=await pool.query(`SELECT "recipientUserId" FROM "CompanyDelegationAction" WHERE "targetMembershipId"=$1 AND action='accept'`,[e.accepted.companyMembershipId]);expect(row.rows[0].recipientUserId).toBe(e.accepted.userId);});

it("same recipient retains other-company sessions while foreign-company grant mutation rejects",async()=>{const a=await admin(),b=await admin(),input=inviteInput({email:b.actor.email}),inv=await createCompanyInvitation(mockDb,a.actor,input),accepted=await acceptCompanyInvitation(mockDb,{token:inv.token,operationId:randomUUID()},b.login.token);const action={operationId:randomUUID(),membershipId:accepted.companyMembershipId,action:'revoke',profileRevision:'operational-clerk.v1',warehouseIds:[],reason:'Company-bound revocation'};const foreign=await admin(),before=await graphDigest();await expect(mutateCompanyOperationalGrant(mockDb,b.actor,action)).rejects.toMatchObject({code:'DELEGATION_TARGET_REJECTED'});expect(await graphDigest()).toBe(before);await expect(mutateCompanyOperationalGrant(mockDb,foreign.actor,action)).rejects.toMatchObject({code:'DELEGATION_FOREIGN_TARGET'});expect(await graphDigest()).toBe(before);const selected=await loginUser({email:b.actor.email,password,companyMembershipId:accepted.companyMembershipId});await mutateCompanyOperationalGrant(mockDb,a.actor,{...action,operationId:randomUUID()});expect(await hasLiveAccessSession(jwt.decode(selected.token) as any)).toBe(false);expect(await hasLiveAccessSession(jwt.decode(b.login.token) as any)).toBe(true);const refreshed=await refreshUserSession({refreshToken:b.login.refreshToken});expect(refreshed.user.companyMembershipId).toBe(b.companyMembershipId);});

// Test-only barriers wrap actual Prisma transactions/SQL, never replace results.
// Every wait is bounded and released in finally; no production scheduling hooks.
function queryBarrier(match: (sql: string) => boolean, method = "$queryRaw") {
    let signal!: () => void, resume!: () => void, used = false;
    const reached = new Promise<void>(resolve => { signal = resolve; });
    const releaseGate = new Promise<void>(resolve => { resume = resolve; });
    const db = new Proxy(mockDb, { get(target, key) {
        if (key === "$transaction") return (work: any, options: any) => target.$transaction(async tx => {
            const wrapped = new Proxy(tx, { get(source, field) {
                const value = (source as any)[field];
                if (field === method) return async (...args: any[]) => {
                    const result = await value.apply(source, args);
                    const sql = Array.isArray(args[0]) ? args[0].join("?") : args[0]?.sql ?? "";
                    if (!used && match(sql)) { used = true; signal(); await bounded(releaseGate); }
                    return result;
                };
                return typeof value === "function" ? value.bind(source) : value;
            } });
            return work(wrapped);
        }, options);
        const value = (target as any)[key]; return typeof value === "function" ? value.bind(target) : value;
    } });
    return { db, reached: () => bounded(reached), release: resume };
}
async function bounded<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("Test barrier deadline exceeded")), 5000); })]); }
    finally { clearTimeout(timer); }
}
function taggedTransactions(applicationName: string) {
    return new Proxy(mockDb, { get(target, key) {
        if (key === "$transaction") return (work: any, options: any) => target.$transaction(async tx => {
            await tx.$queryRaw`SELECT set_config('application_name',${applicationName},true)`;
            return work(tx);
        }, options);
        const value = (target as any)[key]; return typeof value === "function" ? value.bind(target) : value;
    } });
}
async function waitForDatabaseBlock(applicationName: string) {
    for (let i = 0; i < 50; i++) {
        const result = await pool.query('SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0', [applicationName]);
        if (result.rows.length) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error("Expected competing transaction was not blocked in PostgreSQL");
}

it("review correction: cancellation commits between initial lookup and locked acceptance decision", async () => {
    const a = await admin(), input = inviteInput(), inv = await createCompanyInvitation(mockDb, a.actor, input);
    const barrier = queryBarrier(sql => sql.includes('FROM "CompanyInvitation" WHERE "tokenHash"'));
    const acceptance = acceptCompanyInvitation(barrier.db, { token: inv.token, operationId: randomUUID(), name: "Cancelled recipient", password });
    const outcome = acceptance.then(value => ({ value }), error => ({ error }));
    try {
        await barrier.reached();
        expect(await cancelCompanyInvitation(mockDb, a.actor, { operationId: randomUUID(), invitationId: inv.invitationId, reason: "Cancel while acceptance is paused" })).toMatchObject({ state: "cancelled" });
        const graph = await graphDigest(); barrier.release();
        expect(await outcome).toMatchObject({ error: { code: "INVITATION_UNAVAILABLE" } });
        expect(await graphDigest()).toBe(graph);
        expect(await mockDb.user.count({ where: { email: input.email } })).toBe(0);
    } finally { barrier.release(); await outcome; }
});

it("review correction: acceptance holds authority and invitation until commit; cancellation cannot succeed", async () => {
    const a = await admin(), input = inviteInput(), inv = await createCompanyInvitation(mockDb, a.actor, input);
    const barrier = queryBarrier(sql => sql.includes('SET state=\'accepted\''), "$executeRaw");
    const op = randomUUID(), acceptance = acceptCompanyInvitation(barrier.db, { token: inv.token, operationId: op, name: "Accepted recipient", password });
    const accepted = acceptance.then(value => ({ value }), error => ({ error }));
    let cancellation: Promise<any> | undefined;
    try {
        await barrier.reached();
        const tag = "cp-cancel-" + randomUUID();
        cancellation = cancelCompanyInvitation(taggedTransactions(tag), a.actor, { operationId: randomUUID(), invitationId: inv.invitationId, reason: "Competing cancellation" })
            .then(value => ({ value }), error => ({ error }));
        await waitForDatabaseBlock(tag); barrier.release();
        expect(await accepted).toHaveProperty("value");
        expect(await cancellation).toMatchObject({ error: { code: "INVITATION_STATE_CONFLICT" } });
        const login = await loginUser({ email: input.email, password }), before = await graphDigest();
        expect(await acceptCompanyInvitation(mockDb, { token: inv.token, operationId: op }, login.token)).toEqual((await accepted as any).value);
        expect(await graphDigest()).toBe(before);
        expect((await pool.query('SELECT state FROM "CompanyInvitation" WHERE id=$1', [inv.invitationId])).rows[0].state).toBe("accepted");
    } finally { barrier.release(); await accepted; await cancellation; }
});

it("review correction: owner revocation wins after initial lookup and acceptance leaves graph unchanged", async () => {
    const a = await admin(), inv = await createCompanyInvitation(mockDb, a.actor, inviteInput());
    const barrier = queryBarrier(sql => sql.includes('FROM "CompanyInvitation" WHERE "tokenHash"'));
    const outcome = acceptCompanyInvitation(barrier.db, { token: inv.token, operationId: randomUUID(), name: "Revoked inviter", password })
        .then(value => ({ value }), error => ({ error }));
    try {
        await barrier.reached(); await authorizeCompanyDelegator(mockDb, ownerRequest(a.companyMembershipId, [], "operator-revoke"));
        const graph = await graphDigest(); barrier.release();
        expect(await outcome).toMatchObject({ error: { code: "DELEGATION_AUTHORITY_REQUIRED" } });
        expect(await graphDigest()).toBe(graph);
    } finally { barrier.release(); await outcome; }
});

it("review correction: zero-row pending transition rolls back the complete enrollment graph", async () => {
    const a = await admin(), inv = await createCompanyInvitation(mockDb, a.actor, inviteInput());
    await pool.query(`CREATE FUNCTION cp_skip_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state='accepted' THEN RETURN NULL; END IF; RETURN NEW; END; $$; CREATE TRIGGER cp_skip_acceptance BEFORE UPDATE ON "CompanyInvitation" FOR EACH ROW EXECUTE FUNCTION cp_skip_acceptance();`);
    try {
        const before = await graphDigest();
        await expect(acceptCompanyInvitation(mockDb, { token: inv.token, operationId: randomUUID(), name: "No transition", password })).rejects.toMatchObject({ code: "INVITATION_STATE_CONFLICT" });
        expect(await graphDigest()).toBe(before);
    } finally { await pool.query('DROP TRIGGER cp_skip_acceptance ON "CompanyInvitation"; DROP FUNCTION cp_skip_acceptance();'); }
});

it("review correction: confirmed acceptance retries revalidate recipient session and inviter authority", async () => {
    const a = await admin(), input = inviteInput(), inv = await createCompanyInvitation(mockDb, a.actor, input), operationId = randomUUID();
    const accepted = await acceptCompanyInvitation(mockDb, { token: inv.token, operationId, name: "Retry recipient", password });
    const login = await loginUser({ email: input.email, password });
    const retry = { token: inv.token, operationId }, before = await graphDigest();
    expect(await acceptCompanyInvitation(mockDb, retry, login.token)).toEqual(accepted);
    expect(await graphDigest()).toBe(before);
    await revokeRefreshSession(login.refreshToken);
    await unchanged(() => acceptCompanyInvitation(mockDb, retry, login.token));
    const fresh = await loginUser({ email: input.email, password });
    await authorizeCompanyDelegator(mockDb, ownerRequest(a.companyMembershipId, [], "operator-revoke"));
    await unchanged(() => acceptCompanyInvitation(mockDb, retry, fresh.token));
});

async function distinctCompanyCeilings() {
    const a = await admin(), b = await admin();
    const invite = await createCompanyInvitation(mockDb, a.actor, inviteInput({ email: b.actor.email }));
    const joined = await acceptCompanyInvitation(mockDb, { token: invite.token, operationId: randomUUID() }, b.login.token);
    const warehouses = await Promise.all(["A", "B"].map(name => mockDb.warehouse.create({ data: { name: "Synthetic " + name, location: "Synthetic location", tenantId: a.tenantId } })));
    await authorizeCompanyDelegator(mockDb, ownerRequest(a.companyMembershipId, [warehouses[0].id]));
    await authorizeCompanyDelegator(mockDb, ownerRequest(joined.companyMembershipId, warehouses.map(w => w.id)));
    const login = await loginUser({ email: b.actor.email, password, companyMembershipId: joined.companyMembershipId });
    const bActor = { ...login.user, id: login.user.userId };
    const target = await enrolled({ actor: bActor }, { profileRevision: "operational-warehouse.v1", warehouseIds: [warehouses[1].id] });
    await loginUser({ email: target.input.email, password: target.pass }); // Include live target sessions in rejection snapshot.
    return { a, bActor, warehouses, target };
}
it.each(["operational-clerk.v1", "operational-dispatcher.v1", "operational-warehouse.v1"])("review correction: A-only delegator cannot replace B-scoped target with %s", async profileRevision => {
    const { a, warehouses, target } = await distinctCompanyCeilings();
    const before = await graphDigest();
    await expect(mutateCompanyOperationalGrant(mockDb, a.actor, { operationId: randomUUID(), membershipId: target.accepted.companyMembershipId, action: "grant", profileRevision,
        warehouseIds: profileRevision === "operational-warehouse.v1" ? [warehouses[0].id] : [], reason: "Cannot remove unowned B scope" })).rejects.toMatchObject({ code: "DELEGATION_SCOPE_CEILING" });
    expect(await graphDigest()).toBe(before);
});
it("review correction: ceiling covering existing and new scopes allows replacements and write-free matching receipts", async () => {
    const { bActor, warehouses, target } = await distinctCompanyCeilings();
    for (const profileRevision of ["operational-clerk.v1", "operational-dispatcher.v1", "operational-warehouse.v1"]) {
        const restore = { operationId: randomUUID(), membershipId: target.accepted.companyMembershipId, action: "grant", profileRevision: "operational-warehouse.v1", warehouseIds: [warehouses[1].id], reason: "Restore approved B scope" };
        await mutateCompanyOperationalGrant(mockDb, bActor, restore);
        const input = { ...restore, operationId: randomUUID(), profileRevision, warehouseIds: profileRevision === "operational-warehouse.v1" ? [warehouses[0].id] : [] };
        const result = await mutateCompanyOperationalGrant(mockDb, bActor, input), before = await graphDigest();
        expect(await mutateCompanyOperationalGrant(mockDb, bActor, input)).toEqual(result);
        expect(await graphDigest()).toBe(before);
        const m = await mockDb.companyMembership.findUniqueOrThrow({ where: { id: target.accepted.companyMembershipId }, include: { scopes: true } });
        expect(m.scopes.map(s => `${s.scopeType}:${s.scopeRefId}`)).toEqual([profileRevision === "operational-warehouse.v1" ? `warehouse:${warehouses[0].id}` : `company:${bActor.companyId}`]);
    }
});

import { authorizeWarehouseIncidentDelegation,normalizeIncidentDelegationIntent,readOperationalDelegation } from "../../src/modules/identity-access/application/company-delegation";
import { INCIDENT_PROFILES,INCIDENT_DELEGATION_REVISION } from "../../src/modules/identity-access/application/warehouse-incident-profiles";
import {authorizeDeliveryZoneDelegation,normalizeDeliveryZoneDelegationIntent} from "../../src/modules/identity-access/application/company-delegation";
import {DELIVERY_ZONE_PROFILES,DELIVERY_ZONE_DELEGATION_REVISION} from "../../src/modules/identity-access/application/delivery-zone-profiles";
import {coverageWorkspace} from "../../src/modules/delivery-zones/read";
import {saveCoverageDraft} from "../../src/modules/delivery-zones/drafts";
import {reviewCoverage,publishCoverage} from "../../src/modules/delivery-zones/publication";
async function zoneOwnerRequest(a:any,warehouseId:string,expectedAcceptanceId:string|null=null,action="operator-authorize"){
 const m=await mockDb.companyMembership.findUniqueOrThrow({where:{id:a.companyMembershipId}});
 const normalized=normalizeDeliveryZoneDelegationIntent({operationId:randomUUID(),membershipId:m.id,userId:m.userId,tenantId:m.tenantId,companyId:m.companyId,tenantMembershipId:m.tenantMembershipId,profileRevision:DELIVERY_ZONE_DELEGATION_REVISION,action,profileRevisions:Object.keys(DELIVERY_ZONE_PROFILES),warehouseIds:[warehouseId],expectedAcceptanceId,expectedBaseAuthorizationVersion:m.authorizationVersion,reason:"Disposable delivery-zone ceiling"});
 writeFileSync(registryPath,JSON.stringify({...registry,profileRevision:DELIVERY_ZONE_DELEGATION_REVISION}));
 const now=Date.now(),permit={version:1,operatorId:ONBOARDING_OPERATOR,keyFingerprint,operationId:normalized.intent.operationId,intentFingerprint:normalized.fingerprint,profileRevision:DELIVERY_ZONE_DELEGATION_REVISION,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+240000).toISOString()};
 return {intent:normalized.intent,permit,signature:sign(null,Buffer.from(canonicalOnboardingPermit(permit)),keys.privateKey).toString("base64")};
}
it("delivery-zone provisioning requires its exact owner ceiling and individual acceptance",async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:"Zone origin",location:"Synthetic"}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 await unchanged(()=>createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:"delivery-zone-editor.v1",warehouseIds:[w.id]})));
 const before=await mockDb.companyMembership.findUniqueOrThrow({where:{id:a.companyMembershipId},include:{roles:true,scopes:true}});
 const signed=await zoneOwnerRequest(a,w.id);await authorizeDeliveryZoneDelegation(mockDb,signed);
 const after=await mockDb.companyMembership.findUniqueOrThrow({where:{id:a.companyMembershipId},include:{roles:true,scopes:true}});
 expect(after.authorizationVersion).toBe(before.authorizationVersion);expect(after.roles).toEqual(before.roles);expect(after.scopes).toEqual(before.scopes);
 expect(await authorizeDeliveryZoneDelegation(mockDb,signed)).toMatchObject({contract:DELIVERY_ZONE_DELEGATION_REVISION});
 const zoneActors:Record<string,any>={};
 for(const profile of Object.keys(DELIVERY_ZONE_PROFILES) as (keyof typeof DELIVERY_ZONE_PROFILES)[]){
  const e=await enrolled(a,{profileRevision:profile,warehouseIds:[w.id]});
  const m=await mockDb.companyMembership.findUniqueOrThrow({where:{id:e.accepted.companyMembershipId},include:{roles:{include:{role:{include:{rolePermissions:{include:{permission:true}}}}}},scopes:true}});
  expect(m.roles.flatMap(r=>r.role.rolePermissions.map(p=>p.permission.key)).sort()).toEqual([...DELIVERY_ZONE_PROFILES[profile]].sort());
  expect(m.scopes.map(s=>s.scopeRefId)).toEqual([w.id]);
  const zoneActor={id:m.userId,membershipId:m.id,companyMembershipId:m.id,tenantMembershipId:m.tenantMembershipId,tenantId:m.tenantId,companyId:m.companyId};zoneActors[profile]=zoneActor;
  const workspace=await mockDb.$transaction(tx=>coverageWorkspace(tx,zoneActor));
  expect(workspace.warehouses.map(row=>row.id)).toEqual([w.id]);
  expect(workspace.capabilities).toEqual({edit:profile==="delivery-zone-editor.v1",publish:profile==="delivery-zone-publisher.v1"});
  if(profile!=="delivery-zone-editor.v1")await expect(mockDb.$transaction(tx=>saveCoverageDraft(tx,zoneActor,{}))).rejects.toMatchObject({statusCode:403});
  if(profile!=="delivery-zone-publisher.v1")await expect(mockDb.$transaction(tx=>publishCoverage(tx,zoneActor,{}))).rejects.toMatchObject({statusCode:403});
  await unchanged(()=>mutateCompanyOperationalGrant(mockDb,a.actor,{operationId:randomUUID(),membershipId:m.id,action:"grant",profileRevision:profile,warehouseIds:[w.id],reason:"Must not bypass personal acceptance"}));
 }
 const zoneId=randomUUID(),editor=zoneActors["delivery-zone-editor.v1"],publisher=zoneActors["delivery-zone-publisher.v1"];
 await mockDb.$transaction(tx=>saveCoverageDraft(tx,editor,{operationId:randomUUID(),zoneId,expectedVersion:0,baseRevisionId:null,action:"publish",name:"Accepted profile workflow",warehouseId:w.id,serviceTypes:["DOOR_TO_DOOR"],boundary:{type:"Polygon",coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]},reason:"Disposable accepted editor/publisher"}));
 const review=await mockDb.$transaction(tx=>reviewCoverage(tx,publisher,{operationId:randomUUID(),zoneId,expectedVersion:1}));
 const frozen=review.result as {id:string;basisHash:string};
 await mockDb.$transaction(tx=>publishCoverage(tx,publisher,{operationId:randomUUID(),reviewId:frozen.id,basisHash:frozen.basisHash}));
 expect((await mockDb.$transaction(tx=>coverageWorkspace(tx,editor))).zones.find(row=>row.id===zoneId)?.activeAction).toBe("publish");
 await unchanged(()=>createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:"delivery-zone-editor.v1",warehouseIds:[randomUUID()]})));
});
it("delivery-zone ceiling revocation blocks pending invitations without silently changing issued roles",async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:"Zone origin",location:"Synthetic"}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 const signed=await zoneOwnerRequest(a,w.id);await authorizeDeliveryZoneDelegation(mockDb,signed);
 const accepted=await enrolled(a,{profileRevision:"delivery-zone-publisher.v1",warehouseIds:[w.id]});
 const before=await mockDb.membershipRole.findMany({where:{membershipId:accepted.accepted.companyMembershipId}});
 const invitation=await createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:"delivery-zone-editor.v1",warehouseIds:[w.id]}));
 await authorizeDeliveryZoneDelegation(mockDb,await zoneOwnerRequest(a,w.id,signed.intent.operationId,"operator-revoke"));
 await unchanged(()=>acceptCompanyInvitation(mockDb,{operationId:randomUUID(),token:invitation.token,name:"Not accepted",password:randomUUID()+"-synthetic"}));
 expect(await mockDb.membershipRole.findMany({where:{membershipId:accepted.accepted.companyMembershipId}})).toEqual(before);
 expect((await readOperationalDelegation(mockDb,a.actor)).profiles.some(p=>p.revision.startsWith("delivery-zone-"))).toBe(false);
});
async function incidentOwnerRequest(a:any,warehouseId:string,expectedAcceptanceId:string|null=null,action="operator-authorize") {
 const membership=await mockDb.companyMembership.findUniqueOrThrow({where:{id:a.companyMembershipId}});
 const normalized=normalizeIncidentDelegationIntent({operationId:randomUUID(),membershipId:membership.id,userId:membership.userId,tenantId:membership.tenantId,companyId:membership.companyId,tenantMembershipId:membership.tenantMembershipId,profileRevision:INCIDENT_DELEGATION_REVISION,action,profileRevisions:Object.keys(INCIDENT_PROFILES),warehouseIds:[warehouseId],expectedAcceptanceId,expectedBaseAuthorizationVersion:membership.authorizationVersion,reason:"Disposable reviewed incident ceiling"});
 writeFileSync(registryPath,JSON.stringify({...registry,profileRevision:INCIDENT_DELEGATION_REVISION}));
 const now=Date.now(),permit={version:1,operatorId:ONBOARDING_OPERATOR,keyFingerprint,operationId:normalized.intent.operationId,intentFingerprint:normalized.fingerprint,profileRevision:INCIDENT_DELEGATION_REVISION,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+240000).toISOString()};
 return {intent:normalized.intent,permit,signature:sign(null,Buffer.from(canonicalOnboardingPermit(permit)),keys.privateKey).toString('base64')};
}
it('incident profiles require a separately signed exact ceiling and personal acceptance; legacy profiles remain unchanged',async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:'Incident origin',location:'Synthetic'}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 const invitationInput=inviteInput({profileRevision:'warehouse-receipt-reporter.v1',warehouseIds:[w.id]});
 await unchanged(()=>createCompanyInvitation(mockDb,a.actor,invitationInput));
 const signed=await incidentOwnerRequest(a,w.id);await authorizeWarehouseIncidentDelegation(mockDb,signed);
 expect(await authorizeWarehouseIncidentDelegation(mockDb,signed)).toMatchObject({contract:INCIDENT_DELEGATION_REVISION});
 expect((await readOperationalDelegation(mockDb,a.actor)).profiles.map(p=>p.revision).sort()).toEqual(["linehaul-member.v1","linehaul-warehouse-member.v1","operational-clerk.v1","operational-dispatcher.v1","operational-warehouse.v1","warehouse-case-owner.v1","warehouse-damage-reviewer.v1","warehouse-receipt-reporter.v1"].sort());
 for(const profile of ['warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1'] as const){
  const e=await enrolled(a,{profileRevision:profile,warehouseIds:[w.id]});
  const m=await mockDb.companyMembership.findUniqueOrThrow({where:{id:e.accepted.companyMembershipId},include:{roles:{include:{role:{include:{rolePermissions:{include:{permission:true}}}}}},scopes:true}});
  expect(m.roles.flatMap(r=>r.role.rolePermissions.map(p=>p.permission.key)).sort()).toEqual([...INCIDENT_PROFILES[profile]].sort());
  expect(m.scopes.map(s=>s.scopeRefId)).toEqual([w.id]);
  await unchanged(()=>mutateCompanyOperationalGrant(mockDb,a.actor,{operationId:randomUUID(),membershipId:m.id,action:'grant',profileRevision:profile,warehouseIds:[w.id],reason:'Direct incident reassignment must not bypass acceptance'}));
 }
 await unchanged(()=>createCompanyInvitation(mockDb,{...a.actor,companyId:randomUUID()},inviteInput({profileRevision:'warehouse-case-owner.v1',warehouseIds:[w.id]})));
 await unchanged(()=>createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:'warehouse-case-owner.v1',warehouseIds:[randomUUID()]})));
});
it('incident ceiling revocation blocks pending acceptance and base authority changes cannot silently revive a ceiling',async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:'Incident origin',location:'Synthetic'}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 const signed=await incidentOwnerRequest(a,w.id);await authorizeWarehouseIncidentDelegation(mockDb,signed);
 const inv=await createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:'warehouse-case-owner.v1',warehouseIds:[w.id]}));
 const revoked=await incidentOwnerRequest(a,w.id,signed.intent.operationId,'operator-revoke');await authorizeWarehouseIncidentDelegation(mockDb,revoked);
 await unchanged(()=>acceptCompanyInvitation(mockDb,{operationId:randomUUID(),token:inv.token,name:'Not accepted',password:randomUUID()+'-synthetic'}));
 expect((await readOperationalDelegation(mockDb,a.actor)).profiles.map(p=>p.revision).sort()).toEqual(["linehaul-member.v1","linehaul-warehouse-member.v1","operational-clerk.v1","operational-dispatcher.v1","operational-warehouse.v1"].sort());
 const renewed=await incidentOwnerRequest(a,w.id,revoked.intent.operationId);await authorizeWarehouseIncidentDelegation(mockDb,renewed);
 writeFileSync(registryPath,JSON.stringify(registry));await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 expect((await readOperationalDelegation(mockDb,a.actor)).profiles.map(p=>p.revision).sort()).toEqual(["linehaul-member.v1","linehaul-warehouse-member.v1","operational-clerk.v1","operational-dispatcher.v1","operational-warehouse.v1"].sort());
 await unchanged(()=>createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:'warehouse-damage-reviewer.v1',warehouseIds:[w.id]})));
});
it('incident owner permits reject tampering and stale acceptance identities without granting a ceiling',async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:'Incident origin',location:'Synthetic'}});await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));const signed=await incidentOwnerRequest(a,w.id);
 await unchanged(()=>authorizeWarehouseIncidentDelegation(mockDb,{...signed,intent:{...signed.intent,warehouseIds:[randomUUID()]}}));
 const stale=await incidentOwnerRequest(a,w.id,randomUUID());await unchanged(()=>authorizeWarehouseIncidentDelegation(mockDb,stale));
});

it('incident discovery and invitation use a SELECT-only runtime ceiling with membership serialization',async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:'Runtime incident origin',location:'Synthetic'}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 await authorizeWarehouseIncidentDelegation(mockDb,await incidentOwnerRequest(a,w.id));
 const role='cp_ceiling_read_'+randomUUID().replace(/-/g,''),quoted='"'+role+'"';
 const reads=['User','Organization','Tenant','TenantMembership','CompanyMembership','Role','RolePermission','MembershipRole','MembershipScope','Permission','CompanyDelegationAuthority','CompanyDelegationAction','Warehouse','CompanyInvitation'];
 let runtime:PrismaClient|undefined;
 try{
  await pool.query('CREATE ROLE '+quoted+' NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE');
  await pool.query('GRANT USAGE ON SCHEMA public TO '+quoted);
  for(const t of reads)await pool.query('GRANT SELECT ON TABLE "'+t+'" TO '+quoted);
  await pool.query('GRANT UPDATE (name) ON TABLE "User" TO '+quoted);
  await pool.query('GRANT UPDATE ("authorizationVersion") ON TABLE "CompanyMembership" TO '+quoted);
  await pool.query('GRANT UPDATE (enabled) ON TABLE "CompanyDelegationAuthority" TO '+quoted);
  for(const t of ['CompanyInvitation','CompanyDelegationAction'])await pool.query('GRANT INSERT ON TABLE "'+t+'" TO '+quoted);
  const client=await pool.connect();try{await client.query('BEGIN');await require('../../scripts/runtime-privileges.cjs').install(client,{profile:'warehouse-incident-delegation.v1',role,apply:true});await client.query('COMMIT');}finally{client.release();}
  runtime=new PrismaClient({adapter:new PrismaPg({connectionString:url,max:2,options:'-c role='+role})});
  expect((await readOperationalDelegation(runtime,a.actor)).profiles.map(p=>p.revision).sort()).toEqual(["linehaul-member.v1","linehaul-warehouse-member.v1","operational-clerk.v1","operational-dispatcher.v1","operational-warehouse.v1","warehouse-case-owner.v1","warehouse-damage-reviewer.v1","warehouse-receipt-reporter.v1"].sort());
  const input=inviteInput({profileRevision:'warehouse-receipt-reporter.v1',warehouseIds:[w.id]});
  const invitation=await createCompanyInvitation(runtime,a.actor,input);expect(invitation.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect((await pool.query('SELECT count(*)::int AS count FROM "CompanyInvitation" WHERE "operationId"=$1',[input.operationId])).rows[0].count).toBe(1);
  await expect(runtime.$executeRawUnsafe('UPDATE "WarehouseIncidentDelegationCeiling" SET enabled=enabled WHERE false')).rejects.toThrow();
  const before=await graphDigest();await expect(createCompanyInvitation(runtime,a.actor,inviteInput({profileRevision:'warehouse-case-owner.v1',warehouseIds:[randomUUID()]}))).rejects.toThrow();expect(await graphDigest()).toBe(before);
  const held=await pool.connect();try{await held.query('BEGIN');await held.query('SELECT id FROM "CompanyMembership" WHERE id=$1 FOR UPDATE',[a.companyMembershipId]);
   let finished=false;const waiting=readOperationalDelegation(runtime,a.actor).then(r=>{finished=true;return r});
   await new Promise(resolve=>setTimeout(resolve,50));expect(finished).toBe(false);await held.query('ROLLBACK');expect((await waiting).profiles.map(p=>p.revision).sort()).toEqual(["linehaul-member.v1","linehaul-warehouse-member.v1","operational-clerk.v1","operational-dispatcher.v1","operational-warehouse.v1","warehouse-case-owner.v1","warehouse-damage-reviewer.v1","warehouse-receipt-reporter.v1"].sort());
  }finally{await held.query('ROLLBACK');held.release();}
 }finally{
  await runtime?.$disconnect();
  for(const t of [...reads,'WarehouseIncidentDelegationCeiling'])await pool.query('REVOKE SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON TABLE "'+t+'" FROM '+quoted);
  await pool.query('REVOKE UPDATE (name) ON TABLE "User" FROM '+quoted);
  await pool.query('REVOKE UPDATE ("authorizationVersion") ON TABLE "CompanyMembership" FROM '+quoted);
  await pool.query('REVOKE UPDATE (enabled) ON TABLE "CompanyDelegationAuthority" FROM '+quoted);
  await pool.query('REVOKE USAGE ON SCHEMA public FROM '+quoted);await pool.query('DROP ROLE '+quoted);
 }
});

import {authorizeWarehouseConnectionDelegation,normalizeWarehouseConnectionDelegationIntent} from "../../src/modules/identity-access/application/company-delegation";
import {CONNECTION_PROFILES,CONNECTION_DELEGATION_REVISION} from "../../src/modules/identity-access/application/warehouse-connection-profiles";
import {connectionAccess} from "../../src/modules/warehouse-connections/read";
import {saveConnection,publishConnection} from "../../src/modules/warehouse-connections/configuration";
async function connectionOwnerRequest(a:any,warehouseId:string,expectedAcceptanceId:string|null=null,action="operator-authorize"){
 const m=await mockDb.companyMembership.findUniqueOrThrow({where:{id:a.companyMembershipId}});
 const normalized=normalizeWarehouseConnectionDelegationIntent({operationId:randomUUID(),membershipId:m.id,userId:m.userId,tenantId:m.tenantId,companyId:m.companyId,tenantMembershipId:m.tenantMembershipId,profileRevision:CONNECTION_DELEGATION_REVISION,action,profileRevisions:Object.keys(CONNECTION_PROFILES),warehouseIds:[warehouseId],expectedAcceptanceId,expectedBaseAuthorizationVersion:m.authorizationVersion,reason:"Disposable warehouse-connection ceiling"});
 writeFileSync(registryPath,JSON.stringify({...registry,profileRevision:CONNECTION_DELEGATION_REVISION}));
 const now=Date.now(),permit={version:1,operatorId:ONBOARDING_OPERATOR,keyFingerprint,operationId:normalized.intent.operationId,intentFingerprint:normalized.fingerprint,profileRevision:CONNECTION_DELEGATION_REVISION,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+240000).toISOString()};
 return {intent:normalized.intent,permit,signature:sign(null,Buffer.from(canonicalOnboardingPermit(permit)),keys.privateKey).toString("base64")};
}

it("warehouse-connection profiles require exact owner delegation and personal acceptance without broadening roles",async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:"Connection test warehouse",location:"Synthetic"}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 await unchanged(()=>createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:"warehouse-connection-editor.v1",warehouseIds:[w.id]})));
 const signed=await connectionOwnerRequest(a,w.id);await authorizeWarehouseConnectionDelegation(mockDb,signed);
 const baseVersion=(await mockDb.companyMembership.findUniqueOrThrow({where:{id:a.companyMembershipId}})).authorizationVersion;
 expect(await authorizeWarehouseConnectionDelegation(mockDb,signed)).toMatchObject({contract:CONNECTION_DELEGATION_REVISION});
 for(const profile of Object.keys(CONNECTION_PROFILES) as (keyof typeof CONNECTION_PROFILES)[]){const e=await enrolled(a,{profileRevision:profile,warehouseIds:[w.id]});const m=await mockDb.companyMembership.findUniqueOrThrow({where:{id:e.accepted.companyMembershipId},include:{roles:{include:{role:{include:{rolePermissions:{include:{permission:true}}}}}},scopes:true}});expect(m.roles.flatMap(r=>r.role.rolePermissions.map(p=>p.permission.key)).sort()).toEqual([...CONNECTION_PROFILES[profile]].sort());expect(m.scopes.map(s=>s.scopeRefId)).toEqual([w.id]);const who={id:m.userId,membershipId:m.id,companyMembershipId:m.id,tenantMembershipId:m.tenantMembershipId,tenantId:m.tenantId,companyId:m.companyId};const access=await mockDb.$transaction(tx=>connectionAccess(tx,who));expect(access.warehouses.map(w=>w.id)).toEqual([w.id]);expect(access.capabilities).toEqual({edit:profile==="warehouse-connection-editor.v1",publish:profile==="warehouse-connection-publisher.v1"});if(profile!=="warehouse-connection-editor.v1")await expect(mockDb.$transaction(tx=>saveConnection(tx,who,{}))).rejects.toMatchObject({statusCode:403});if(profile!=="warehouse-connection-publisher.v1")await expect(mockDb.$transaction(tx=>publishConnection(tx,who,{}))).rejects.toMatchObject({statusCode:403});await unchanged(()=>mutateCompanyOperationalGrant(mockDb,a.actor,{operationId:randomUUID(),membershipId:m.id,action:"grant",profileRevision:profile,warehouseIds:[w.id],reason:"No bypass of personal acceptance"}));}
 expect((await mockDb.companyMembership.findUniqueOrThrow({where:{id:a.companyMembershipId}})).authorizationVersion).toBe(baseVersion);
 await unchanged(()=>createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:"warehouse-connection-editor.v1",warehouseIds:[randomUUID()]})));
});
it("warehouse-connection ceiling revocation blocks pending invitations without silently changing issued roles",async()=>{
 const a=await admin(),w=await mockDb.warehouse.create({data:{tenantId:a.tenantId,name:"Zone origin",location:"Synthetic"}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 const signed=await connectionOwnerRequest(a,w.id);await authorizeWarehouseConnectionDelegation(mockDb,signed);
 const accepted=await enrolled(a,{profileRevision:"warehouse-connection-publisher.v1",warehouseIds:[w.id]});
 const before=await mockDb.membershipRole.findMany({where:{membershipId:accepted.accepted.companyMembershipId}});
 const invitation=await createCompanyInvitation(mockDb,a.actor,inviteInput({profileRevision:"warehouse-connection-editor.v1",warehouseIds:[w.id]}));
 await authorizeWarehouseConnectionDelegation(mockDb,await connectionOwnerRequest(a,w.id,signed.intent.operationId,"operator-revoke"));
 await unchanged(()=>acceptCompanyInvitation(mockDb,{operationId:randomUUID(),token:invitation.token,name:"Not accepted",password:randomUUID()+"-synthetic"}));
 expect(await mockDb.membershipRole.findMany({where:{membershipId:accepted.accepted.companyMembershipId}})).toEqual(before);
 expect((await readOperationalDelegation(mockDb,a.actor)).profiles.some(p=>p.revision.startsWith("warehouse-connection-"))).toBe(false);
});

import { listPeopleAccess, readPersonAccess, readPeopleActivity } from "../../src/modules/identity-access/application/people-access";
it("users access filters and pagination cover the company relation; exact target and authority fail closed", async()=>{
 const a=await admin(), b=await admin(), targets=[];
 for(let i=0;i<8;i++){
  const t=await enrolled(a,{email:`person-${i}-${run}@example.invalid`});targets.push(t);
  await mockDb.user.update({where:{id:t.accepted.userId},data:{name:`Person ${i}`}});
 }
 const foreign=await enrolled(b);
 const first=await listPeopleAccess(mockDb,a.actor,{limit:3,page:1}), next=await listPeopleAccess(mockDb,a.actor,{limit:3,page:2});
 expect(first.total).toBe(9);expect(next.items).toHaveLength(3);
 expect(next.items.every(p=>!first.items.some(f=>f.membershipId===p.membershipId))).toBe(true);
 expect((await listPeopleAccess(mockDb,a.actor,{q:'person-7-',limit:3})).items.map(p=>p.membershipId)).toEqual([targets[7].accepted.companyMembershipId]);
 expect((await listPeopleAccess(mockDb,a.actor,{profile:'operational-clerk.v1',scope:'company',access:'active',membership:'active'})).total).toBe(8);
 await mockDb.companyMembership.update({where:{id:targets[0].accepted.companyMembershipId},data:{status:'suspended'}});
 expect((await listPeopleAccess(mockDb,a.actor,{membership:'suspended',access:'active'})).total).toBe(1);
 const detail=await readPersonAccess(mockDb,a.actor,targets[1].accepted.companyMembershipId);
 expect(detail.grants[0]).toMatchObject({label:'Clerk',canChange:true,canRevoke:true,managedBy:'You'});
 expect((await readPersonAccess(mockDb,a.actor,targets[0].accepted.companyMembershipId)).grants[0].canRevoke).toBe(false);
 await expect(readPersonAccess(mockDb,a.actor,foreign.accepted.companyMembershipId)).rejects.toMatchObject({statusCode:404});
 await expect(readPeopleActivity(mockDb,a.actor,{membershipId:foreign.accepted.companyMembershipId})).rejects.toMatchObject({statusCode:404});
 await expect(listPeopleAccess(mockDb,a.actor,{profile:'owner'})).rejects.toMatchObject({statusCode:400});
 await expect(listPeopleAccess(mockDb,a.actor,{limit:21})).rejects.toThrow();
 const routes=(await import('../../src/modules/identity-access/transport/fastify-routes')).default;
 const app=Fastify({logger:false});await app.register(routes,{prefix:'/api/auth',startMailWorker:false,rateLimiter:{consume:async()=>({allowed:true,retryAfterMs:0})} as any});
 const anonymous=await app.inject({method:'GET',url:'/api/auth/people-access'});expect(anonymous.statusCode).toBe(401);
 const missing=await app.inject({method:'GET',url:'/api/auth/people-access/'+foreign.accepted.companyMembershipId,headers:{authorization:'Bearer '+a.login.token}});expect(missing.statusCode).toBe(404);expect(missing.headers['cache-control']).toBe('no-store');
 const denied=await loginUser({email:targets[1].input.email,password:targets[1].pass});
 expect((await app.inject({method:'GET',url:'/api/auth/people-access',headers:{authorization:'Bearer '+denied.token}})).statusCode).toBe(403);
 await app.close();
 await expect(listPeopleAccess(mockDb,{...denied.user,id:denied.user.userId},{})).rejects.toThrow();
 await mockDb.companyDelegationAuthority.update({where:{membershipId:a.companyMembershipId},data:{enabled:false}});
 await expect(listPeopleAccess(mockDb,a.actor,{})).rejects.toThrow();
});
it("users access exact version mutation journals only its grant and revokes its sessions",async()=>{
 const a=await admin(),t=await enrolled(a),other=await enrolled(a);
 const login=await loginUser({email:t.input.email,password:t.pass}), independent=await loginUser({email:other.input.email,password:other.pass});
 const detail=await readPersonAccess(mockDb,a.actor,t.accepted.companyMembershipId);
 const change={operationId:randomUUID(),membershipId:t.accepted.companyMembershipId,action:'grant',profileRevision:'operational-dispatcher.v1',warehouseIds:[],reason:'Scoped test change',expectedAuthorizationVersion:detail.person.authorizationVersion};
 await mutateCompanyOperationalGrant(mockDb,a.actor,change);
 expect(await hasLiveAccessSession(jwt.verify(login.token,process.env.JWT_SECRET!) as any)).toBe(false);
 await expect(refreshUserSession({refreshToken:login.refreshToken})).rejects.toThrow();
 expect(await hasLiveAccessSession(jwt.verify(independent.token,process.env.JWT_SECRET!) as any)).toBe(true);
 await expect(mutateCompanyOperationalGrant(mockDb,a.actor,{...change,operationId:randomUUID(),action:'revoke'})).rejects.toMatchObject({code:'DELEGATION_TARGET_CHANGED',statusCode:409});
 const current=await readPersonAccess(mockDb,a.actor,t.accepted.companyMembershipId);
 await mutateCompanyOperationalGrant(mockDb,a.actor,{...change,operationId:randomUUID(),action:'revoke',expectedAuthorizationVersion:current.person.authorizationVersion});
 expect((await readPersonAccess(mockDb,a.actor,t.accepted.companyMembershipId)).grants[0].status).toBe('revoked');
 expect((await readPersonAccess(mockDb,a.actor,other.accepted.companyMembershipId)).grants[0].status).toBe('active');
 const audit=await readPeopleActivity(mockDb,a.actor,{membershipId:t.accepted.companyMembershipId});
 expect(audit.items.map(i=>i.action)).toEqual(['revoke','grant']);
 expect(audit.items.every(i=>i.reason==='Scoped test change')).toBe(true);
 expect(JSON.stringify(audit)).not.toMatch(/tokenHash|fingerprint|password/);
 const revokeSelf={...change,operationId:randomUUID(),membershipId:a.companyMembershipId,action:'revoke'};
 await unchanged(()=>mutateCompanyOperationalGrant(mockDb,a.actor,revokeSelf));
});
(process.env.CP_USERS_BROWSER_FIXTURE?it:it.skip)("users access browser disposable fixture",async()=>{
 if(!process.env.CP_USERS_BROWSER_FIXTURE)return;
 const fs=await import('node:fs');
 const a=await admin(),names=['Samira Aliyeva','Aziz Rahimov','Kamila Saidova','Nihat Karimov','Elena Petrova','Rashad Ismaylov','Zara Morgan'];
 const w=await mockDb.warehouse.create({data:{name:'Native Origin warehouse',location:'Synthetic fixture',tenantId:a.tenantId}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id]));
 const b=await admin();await mockDb.organization.update({where:{id:b.companyId},data:{name:'Second fixture company'}});
 const cross=await createCompanyInvitation(mockDb,b.actor,inviteInput({email:a.actor.email}));
 const currentA=await loginUser({email:a.actor.email,password});
 await acceptCompanyInvitation(mockDb,{token:cross.token,operationId:randomUUID()},currentA.token);
 const c=await admin();await mockDb.user.update({where:{id:c.actor.id},data:{email:'directory-review@example.invalid',password:await bcrypt.hash('Synthetic-review-only!20261123',12)}});
 await mockDb.companyDelegationAuthority.update({where:{membershipId:c.companyMembershipId},data:{enabled:false}});
 await expect(enrolled(c)).rejects.toThrow(); // Disabled authority must never enroll a recipient.
 const people=[];
 for(let i=0;i<names.length;i++){
  const t=await enrolled(a,{email:`person-${i}@example.invalid`,profileRevision:i===0?'operational-warehouse.v1':i===1?'operational-dispatcher.v1':'operational-clerk.v1',warehouseIds:i===0?[w.id]:[]});
  await mockDb.user.update({where:{id:t.accepted.userId},data:{name:names[i]}});people.push(t);
 }
 await mockDb.user.update({where:{id:a.actor.id},data:{email:'users-access-review@example.invalid',password:await bcrypt.hash('Synthetic-review-only!20261123',12)}});
 const pending=await createCompanyInvitation(mockDb,a.actor,inviteInput({email:'pending@example.invalid'}));
 const app=Fastify({logger:false});
 const routes=(await import('../../src/modules/identity-access/transport/fastify-routes')).default;
 await app.register(routes,{prefix:'/api/auth',startMailWorker:false,rateLimiter:{consume:async()=>({allowed:true,retryAfterMs:0})} as any});
 await app.listen({host:'127.0.0.1',port:4105});
 const dir=process.env.CP_USERS_BROWSER_FIXTURE!;
 fs.writeFileSync(join(dir,'fixture.private.json'),JSON.stringify({email:a.actor.email,password,companyId:a.companyId,membershipId:a.companyMembershipId,people:people.map(t=>({id:t.accepted.companyMembershipId,email:t.input.email,password:t.pass})),pendingId:pending.invitationId}),{mode:0o600});
 fs.writeFileSync(join(dir,'fixture.ready'),'ready');
 try{
  const deadline=Date.now()+25*60*1000;
  while(!fs.existsSync(join(dir,'fixture.done'))&&Date.now()<deadline)await new Promise(r=>setTimeout(r,500));
  if(!fs.existsSync(join(dir,'fixture.done')))throw Error('Browser fixture timed out');
 }finally{await app.close();}
},26*60*1000);

it("users access warehouse filters respect exact accepted ceiling and unmanaged scopes become view-only",async()=>{
 const a=await admin(),foreign=await admin();
 const w=await mockDb.warehouse.create({data:{name:'Native Origin warehouse',location:'Synthetic location',tenantId:a.tenantId}});
 const other=await mockDb.warehouse.create({data:{name:'Other warehouse',location:'Synthetic location',tenantId:a.tenantId}});
 const outside=await mockDb.warehouse.create({data:{name:'Foreign warehouse',location:'Synthetic location',tenantId:foreign.tenantId}});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[w.id,other.id]));
 const t=await enrolled(a,{profileRevision:'operational-warehouse.v1',warehouseIds:[w.id]});
 const page=await listPeopleAccess(mockDb,a.actor,{scope:w.id,profile:'operational-warehouse.v1'});
 expect(page.items.map(i=>i.membershipId)).toEqual([t.accepted.companyMembershipId]);
 expect((await listPeopleAccess(mockDb,a.actor,{scope:other.id})).total).toBe(0);
 await expect(listPeopleAccess(mockDb,a.actor,{scope:outside.id})).rejects.toMatchObject({statusCode:400});
 const detail=await readPersonAccess(mockDb,a.actor,t.accepted.companyMembershipId);
 expect(detail.grants[0].scope).toEqual([{id:w.id,name:'Native Origin warehouse'}]);
 expect(detail.grants[0].canChange).toBe(true);
 await mockDb.membershipScope.create({data:{membershipId:t.accepted.companyMembershipId,scopeType:'warehouse',scopeRefId:other.id}});
 expect((await readPersonAccess(mockDb,a.actor,t.accepted.companyMembershipId)).grants[0].canRevoke).toBe(false);
});
