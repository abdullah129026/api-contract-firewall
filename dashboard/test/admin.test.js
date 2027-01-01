// Admin gate: dashboard writes refuse unauthenticated callers, fail
// closed when ADMIN_TOKEN is unset, and accept the header or the
// login cookie. Regression test for the open mutation routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isAdmin, adminCookieValue } from '../lib/admin.js';
import { POST as login } from '../app/api/admin/login/route.js';
import { POST as createService } from '../app/api/services/route.js';
import { POST as mintKey } from '../app/api/services/[id]/keys/route.js';
import { POST as triage } from '../app/api/violations/[vid]/route.js';
import { POST as testRequest } from '../app/api/services/[id]/test-request/route.js';

const TOKEN = 'test-admin-token';

function req(headers = {}, body = 'not json') {
  return new Request('http://localhost/x', { method: 'POST', headers, body });
}

async function withToken(fn) {
  process.env.ADMIN_TOKEN = TOKEN;
  try {
    await fn();
  } finally {
    delete process.env.ADMIN_TOKEN;
  }
}

test('writes fail closed when ADMIN_TOKEN is unset', async () => {
  delete process.env.ADMIN_TOKEN;
  assert.equal(isAdmin(req({ 'x-admin-token': TOKEN })), false);
  assert.equal((await createService(req())).status, 401);
  assert.equal((await login(req({}, JSON.stringify({ token: TOKEN })))).status, 503);
});

test('every mutation route rejects unauthenticated and wrong-token callers', async () => {
  await withToken(async () => {
    for (const headers of [{}, { 'x-admin-token': 'wrong' }]) {
      assert.equal((await createService(req(headers))).status, 401);
      assert.equal(
        (await mintKey(req(headers), { params: Promise.resolve({ id: 's1' }) })).status,
        401
      );
      assert.equal(
        (await triage(req(headers), { params: Promise.resolve({ vid: 'v1' }) })).status,
        401
      );
      assert.equal((await testRequest(req(headers))).status, 401);
    }
  });
});

test('correct header passes the gate (route then validates the body)', async () => {
  await withToken(async () => {
    const res = await createService(req({ 'x-admin-token': TOKEN }));
    assert.equal(res.status, 400); // invalid_json, past the admin gate
  });
});

test('login sets an httpOnly cookie that passes the gate', async () => {
  await withToken(async () => {
    const bad = await login(req({}, JSON.stringify({ token: 'wrong' })));
    assert.equal(bad.status, 401);

    const ok = await login(req({}, JSON.stringify({ token: TOKEN })));
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.ok(!cookie.includes(TOKEN), 'raw token must not ride in the cookie');

    assert.equal(isAdmin(req({ cookie: `acf_admin=${adminCookieValue(TOKEN)}` })), true);
    assert.equal(isAdmin(req({ cookie: 'acf_admin=deadbeef' })), false);
    const res = await createService(req({ cookie: `other=1; acf_admin=${adminCookieValue(TOKEN)}` }));
    assert.equal(res.status, 400);
  });
});
