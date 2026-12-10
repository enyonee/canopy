// roles.auth "proxy": Canopy keeps no passwords and no /login; a reverse proxy that started it names the user and the
// role in headers, and proves it is that proxy with the secret it handed the process at start (CANOPY_PROXY_SECRET).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { validate } from '../runtime/validate.mjs';
import { serve } from '../runtime/server.mjs';
import { proxyIdentity } from '../runtime/auth.mjs';
import { apiPaths } from '../runtime/contract/paths.mjs';
import { boot, tmpGraph, tmpDir } from './helpers.mjs';

const SECRET = 'a'.repeat(64);
const proxied = (roles = {}) => ({
  app: 'bikes', views: 'auto',
  data: { Staff: { email: 'text!', name: 'text', role: 'enum[owner,manager]=manager' }, Bike: { name: 'text!' } },
  roles: { entity: 'Staff', login: 'email', role: 'role', auth: 'proxy', anonymous: 'guest',
    can: { owner: '*', manager: { Bike: ['view', 'create', 'edit'] }, guest: { Bike: ['view'] } }, ...roles },
  seed: { Bike: [{ name: 'Red' }] },
});
const paths = (graph) => validate(graph).map((e) => e.path);
const as = (user, role, secret = SECRET) => Object.fromEntries(Object.entries({
  'x-canopy-proxy-secret': secret, 'x-canopy-proxy-user': user, 'x-canopy-proxy-role': role,
}).filter(([, v]) => v !== undefined));

test('AC-08: the checker: proxy refuses a password and a registration, an unknown auth, a user it could not create', () => {
  assert.deepEqual(validate(proxied()), [], 'a proxy app needs no password field and no password key');
  assert.deepEqual(paths(proxied({ password: 'name' })), ['/roles/password']);
  assert.deepEqual(paths(proxied({ register: 'manager' })), ['/roles/register']);
  assert.deepEqual(paths(proxied({ auth: 'oauth' })), ['/roles/auth', '/roles/password'], 'an unknown auth is not proxy: it still needs a password');
  const strict = proxied();
  strict.data.Staff.name = 'text!';
  const [problem] = validate(strict);
  assert.equal(problem.path, '/roles/auth');
  assert.match(problem.message, /Staff\.name/, 'a required field the proxy cannot fill is named');
  const password = proxied({ auth: 'password' });
  assert.deepEqual(paths(password), ['/roles/password'], 'the password mode still needs its password');
  password.data.Staff.password = 'password!';
  assert.deepEqual(validate({ ...password, roles: { ...password.roles, password: 'password' } }), [], '"password" is the explicit default');
});

test('AC-09: no proxy secret, no process: the proxy mode fails closed at start', (t) => {
  const graphFile = tmpGraph(proxied());
  const dbFile = `${tmpDir('ag-proxy-', t)}/data.sqlite`;
  assert.throws(() => serve({ graphFile, dbFile, port: 0, proxySecret: undefined }), /CANOPY_PROXY_SECRET/);
  assert.throws(() => serve({ graphFile, dbFile, port: 0, proxySecret: '' }), /CANOPY_PROXY_SECRET/);
  assert.throws(() => serve({ graphFile, dbFile, port: 0, proxySecret: 'short' }), /at least 32/);
  assert.throws(() => proxyIdentity(proxied().roles, undefined), /CANOPY_PROXY_SECRET/);
});

test('AC-09: a request without the exact secret is 401, whatever identity it claims, and creates nobody', async () => {
  const s = await boot(tmpGraph(proxied()), { proxySecret: SECRET });
  try {
    for (const headers of [{}, { 'x-canopy-proxy-user': 'boss@x', 'x-canopy-proxy-role': 'owner' }, as('boss@x', 'owner', 'b'.repeat(64)), as('boss@x', 'owner', `${SECRET}a`), as('boss@x', 'owner', SECRET.slice(1))]) {
      for (const p of ['/', '/Bike', '/api/me']) {
        const r = await s.get(p, headers);
        assert.equal(r.status, 401, `${p} ${JSON.stringify(headers)}`);
        assert.deepEqual(JSON.parse(r.html), { ok: false, status: 401, errors: ['This request did not come through the proxy.'] });
      }
    }
    assert.equal((await s.json('/api/Bike', { name: 'Forged' }, as('boss@x', 'owner', 'nope'))).status, 401);
    assert.deepEqual(await s.app.store.list('Staff', {}), [], 'a forged identity never becomes a row');
    assert.equal((await s.app.store.list('Bike', {})).length, 1);
    assert.ok(s.trace().some((e) => e.kind === 'denied' && e.reason === 'proxy_secret'), 'the refusal is traced');
  } finally { s.close(); }
});

test('AC-09: with the secret the user row is created, then follows the role header on every request', async () => {
  const s = await boot(tmpGraph(proxied()), { proxySecret: SECRET });
  try {
    const me = JSON.parse((await s.get('/api/me', as('m@x', 'manager'))).html);
    assert.equal(me.role, 'manager');
    assert.equal(me.user.email, 'm@x');
    assert.equal((await s.json('/api/Bike', { name: 'Blue' }, as('m@x', 'manager'))).status, 200, 'a manager creates');
    assert.equal((await s.json('/api/Bike/1/delete', {}, as('m@x', 'manager'))).status, 403, 'and may not delete');
    assert.equal(JSON.parse((await s.get('/api/me', as('m@x', 'owner'))).html).role, 'owner', 'the header, not the stored row, decides');
    const rows = await s.app.store.list('Staff', {});
    assert.deepEqual(rows.map((r) => [r.email, r.role]), [['m@x', 'owner']], 'one row, updated in place');
    assert.equal((await s.json('/api/Bike/1/delete', {}, as('m@x', 'owner'))).status, 200, 'an owner deletes');
    assert.equal(JSON.parse((await s.get('/api/me', as('m@x', 'manager'))).html).role, 'manager', 'and is demoted the same way');
    const page = await s.get('/Bike', as('m@x', 'manager'));
    assert.equal(page.status, 200);
    assert.match(page.html, /Signed in as m@x \(manager\)/);
    assert.doesNotMatch(page.html, /action="\/logout"|href="\/login"/, 'no sign-in or sign-out of its own');
  } finally { s.close(); }
});

test('AC-09: a role outside the field, a user without a role or a role without a user is 403', async () => {
  const s = await boot(tmpGraph(proxied()), { proxySecret: SECRET });
  try {
    for (const headers of [as('m@x', 'boss'), as('m@x', 'guest'), as('m@x', undefined), as(undefined, 'owner'), as('', 'owner'), as('x'.repeat(321), 'owner')]) {
      const r = await s.get('/api/me', headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.deepEqual(JSON.parse(r.html), { ok: false, status: 403, errors: ['The proxy named no valid user and role.'] });
    }
    assert.deepEqual(await s.app.store.list('Staff', {}), []);
    assert.ok(s.trace().some((e) => e.kind === 'denied' && e.reason === 'proxy_identity'));
  } finally { s.close(); }
});

test('AC-09: the anonymous visitor is the configured guest role; sign-in routes are gone', async () => {
  const s = await boot(tmpGraph(proxied()), { proxySecret: SECRET });
  try {
    const anon = as(undefined, undefined);
    assert.deepEqual(JSON.parse((await s.get('/api/me', anon)).html), { user: null, role: 'guest' });
    assert.equal((await s.get('/api/Bike', anon)).status, 200, 'the guest views');
    assert.equal((await s.json('/api/Bike', { name: 'Spam' }, anon)).status, 403, 'and may not create');
    const forbidden = await s.get('/Bike/new', anon);
    assert.equal(forbidden.status, 403, 'a refused page is a 403, never a redirect to a /login that does not exist');
    assert.doesNotMatch(forbidden.html, /href="\/login"/);
    for (const p of ['/login', '/register']) assert.equal((await s.get(p, anon)).status, 404, p);
    assert.equal((await s.post('/logout', {}, { ...anon, origin: s.base })).status, 404);
    for (const p of ['/api/login', '/api/register', '/api/logout']) assert.equal((await s.json(p, {}, anon)).status, 404, p);
    assert.equal((await s.get('/', anon)).html.includes('href="/login"'), false);
  } finally { s.close(); }
  const closed = proxied();
  delete closed.roles.anonymous;
  delete closed.roles.can.guest;
  const c = await boot(tmpGraph(closed), { proxySecret: SECRET });
  try {
    assert.equal((await c.get('/Bike', as(undefined, undefined))).status, 403, 'without a guest role an anonymous visitor reads nothing');
  } finally { c.close(); }
});

test('the contract of a proxy app has no sign-in routes', () => {
  const keys = Object.keys(apiPaths(proxied(), { Staff: [], Bike: [] }));
  assert.ok(keys.includes('/api/me'));
  assert.equal(keys.some((k) => /\/api\/(login|logout|register)$/.test(k)), false);
});

test('the password mode is untouched: proxy headers mean nothing there', async () => {
  const s = await boot('tests/fixtures/v2.json', { proxySecret: SECRET });
  try {
    const me = JSON.parse((await s.get('/api/me', as('root@v2', 'admin'))).html);
    assert.deepEqual(me, { user: null, role: 'guest' }, 'a header is not a session');
    assert.equal((await s.get('/login')).status, 200);
    assert.equal((await s.login('root@v2', 'root')).status, 303);
    assert.equal(JSON.parse((await s.get('/api/me')).html).role, 'admin');
  } finally { s.close(); }
});

// fetch cannot repeat a header line; node:http can.
const rawGet = (base, p, headers) => new Promise((resolve, reject) => {
  const r = http.request(base + p, { headers }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  r.on('error', reject).end();
});

test('AC-09: a repeated user or role header is 403, a repeated secret 401, and nobody is created', async () => {
  const s = await boot(tmpGraph(proxied()), { proxySecret: SECRET });
  try {
    const base = `http://127.0.0.1:${s.app.server.address().port}`;
    const h = (o) => ({ 'x-canopy-proxy-secret': SECRET, 'x-canopy-proxy-user': 'a@x', 'x-canopy-proxy-role': 'owner', ...o });
    assert.equal((await rawGet(base, '/api/me', h({ 'x-canopy-proxy-user': ['a@x', 'b@x'] }))).status, 403);
    assert.equal((await rawGet(base, '/api/me', h({ 'x-canopy-proxy-role': ['owner', 'owner'] }))).status, 403);
    assert.equal((await rawGet(base, '/api/me', h({ 'x-canopy-proxy-secret': [SECRET, SECRET] }))).status, 401);
    assert.deepEqual(await s.app.store.list('Staff', {}), []);
    assert.equal((await rawGet(base, '/api/me', h({}))).status, 200, 'the same request sent once is fine');
  } finally { s.close(); }
});

test('AC-09: a seed error under proxy is told only to a request with the secret', async () => {
  const g = proxied(); g.seed = { Bike: [{ nope: 1 }] };
  const s = await boot(tmpGraph(g), { proxySecret: SECRET });
  try {
    const bad = await s.get('/', {});
    assert.equal(bad.status, 401);
    assert.doesNotMatch(bad.html, /nope|seed/i);
    const ok = await s.get('/', as('m@x', 'manager'));
    assert.equal(ok.status, 500);
  } finally { s.close(); }
});
