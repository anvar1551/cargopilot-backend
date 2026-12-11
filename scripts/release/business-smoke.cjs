'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');

async function seed() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const user = randomUUID(), tenant = randomUUID(), company = randomUUID();
    await client.query('BEGIN');
    await client.query('INSERT INTO public."Tenant"(id,code,name) VALUES($1,$2,$2)', [tenant,'release-fixture']);
    await client.query(`INSERT INTO public."Organization"(id,"tenantId",name,type,"updatedAt")
      VALUES($1,$2,'Disposable release company','company',now())`, [company,tenant]);
    await client.query('INSERT INTO public."User"(id,name,email,password) VALUES($1,$2,$3,$4)',
      [user, 'Synthetic release user', process.env.CP_RELEASE_EMAIL, await bcrypt.hash(process.env.CP_RELEASE_PASSWORD, 10)]);
    const { rows: [{ id: tenantMembership }] } = await client.query(
      'INSERT INTO public."TenantMembership"("tenantId","userId") VALUES($1,$2) RETURNING id', [tenant,user]);
    await client.query(`INSERT INTO public."CompanyMembership"(id,"tenantId","companyId","userId","tenantMembershipId","updatedAt")
      VALUES($1,$2,$3,$4,$5,now())`, [process.env.CP_RELEASE_MEMBERSHIP,tenant,company,user,tenantMembership]);
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
}

const credentials = () => ({ email: process.env.CP_RELEASE_EMAIL, password: process.env.CP_RELEASE_PASSWORD });
const request = (base, route, options) => fetch(base + route, { ...options, signal: AbortSignal.timeout(10_000) });
const post = (base, route, value, headers) => request(base, route, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value),
});

async function api() {
  const base = process.env.CP_RELEASE_API;
  const response = await post(base, '/api/auth/login', credentials());
  if (process.argv[2] === 'deny') {
    assert(response.status >= 400, 'Login must fail when admission is unavailable');
    const denied = await response.json();
    assert(!denied.token && !denied.refreshToken, 'Denied login cannot issue credentials');
    return;
  }
  assert.equal(response.status, 200, 'Business login');
  const login = await response.json();
  assert(typeof login.token === 'string' && typeof login.refreshToken === 'string');
  assert.equal(login.user.companyMembershipId, process.env.CP_RELEASE_MEMBERSHIP);
  assert.equal((await request(base, '/api/auth/me', { headers: { authorization: 'Bearer '+login.token } })).status, 200);
  assert.equal((await post(base, '/api/auth/logout', { refreshToken: login.refreshToken })).status, 200);
  assert.equal((await request(base, '/api/auth/me', { headers: { authorization: 'Bearer '+login.token } })).status, 401);
  console.log('Business sign-in, API read, and logout passed.');
}

const foreign = 'https://unapproved.example.invalid';

function noCors(response) {
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
}

async function cors() {
  const base = process.env.CP_RELEASE_API;
  assert.equal((await request(base, '/api/health')).status, 200);
  for (const origin of [foreign, 'null']) {
    const actual = await request(base, '/api/health', { headers: { origin, cookie: 'synthetic=1' } });
    assert.equal(actual.status, 403);
    noCors(actual);
    const preflight = await request(base, '/api/auth/login', {
      method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' },
    });
    assert.equal(preflight.status, 403);
    noCors(preflight);
  }
  console.log('Production API CORS rejected foreign and opaque origins with an unset allowlist.');
}

async function dashboard() {
  const base = process.env.WEB_SESSION_ORIGIN;
  assert.equal((await request(base, '/api/health')).status, 401, 'Nginx must route API requests through Next.js');
  const session = await request(base, '/api/auth/session');
  assert.equal(session.status, 200);
  const initialCookie = session.headers.get('set-cookie').split(';')[0];
  const initial = await session.json();
  const response = await post(base, '/api/auth/login', credentials(),
    { origin: base, cookie: initialCookie, 'x-csrf-token': initial.csrf });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /^__Host-cargopilot=.*; Path=\/; Secure; HttpOnly; SameSite=Strict;/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const signedIn = await response.json();
  assert(!signedIn.token && !signedIn.refreshToken && cookie !== initialCookie);
  const u = signedIn.user;
  assert.equal(u.companyMembershipId, process.env.CP_RELEASE_MEMBERSHIP);
  const context = JSON.stringify([u.id ?? u.userId, u.tenantId, u.tenantMembershipId, u.companyId, u.companyMembershipId]);
  const headers = { origin: base, cookie, 'x-csrf-token': signedIn.csrf, 'x-session-context': context };
  assert.equal((await request(base, '/api/auth/me', { headers })).status, 200);
  const foreignRead = await request(base, '/api/auth/me', { headers: { ...headers, origin: foreign } });
  assert.equal(foreignRead.status, 403);
  noCors(foreignRead);
  const foreignLogout = await post(base, '/api/auth/logout', {}, { ...headers, origin: foreign });
  assert.equal(foreignLogout.status, 403);
  noCors(foreignLogout);
  assert.equal((await post(base, '/api/auth/logout', {}, headers)).status, 200);
  assert.equal((await request(base, '/api/auth/me', { headers })).status, 401);
  console.log('Dashboard HTTPS sign-in, protected read, CORS denial and logout passed through Nginx.');
}

const task = { seed, dashboard, cors }[process.argv[2]] ?? api;
task().catch(error => {
  if (process.argv[2] === "seed" && error.code === "P0001") console.error(String(error.where).split(" line ")[0]);
  console.error(error instanceof assert.AssertionError ? error.message : `Business smoke failed (${error.code ?? error.name})`);
  process.exitCode = 1;
});
