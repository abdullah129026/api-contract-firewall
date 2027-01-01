// Hardening attack tests: credential isolation (admin vs service key vs
// ingest secret), permission denial, gate scoping, and the atomicity
// fallbacks. Companion to admin.test.js, which covers the mutation gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { secretMatches } from '../lib/admin.js';
import { createDb } from '../lib/db.js';
import { hashApiKey } from '../lib/keys.js';
import { POST as ingest } from '../app/api/ingest/route.js';
import { GET as gate } from '../app/api/gate/route.js';
import { POST as login } from '../app/api/admin/login/route.js';
import { POST as createService } from '../app/api/services/route.js';

const ADMIN = 'test-admin-token';
const INGEST = 'test-ingest-secret';
const KEY_A = 'acf_service_a_key';
const KEY_B = 'acf_service_b_key';

function post(headers = {}, body = 'not json') {
  return new Request('http://localhost/x', { method: 'POST', headers, body });
}

async function withEnv(env, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('secretMatches is exact and rejects empty/missing', () => {
  assert.equal(secretMatches('abc', 'abc'), true);
  assert.equal(secretMatches('abc', 'abd'), false);
  assert.equal(secretMatches('abc', 'abcd'), false);
  assert.equal(secretMatches('', 'abc'), false);
  assert.equal(secretMatches(null, 'abc'), false);
  assert.equal(secretMatches('abc', ''), false);
  assert.equal(secretMatches('abc', undefined), false);
});

test('ingest fails closed unset, and only the ingest secret opens it', async () => {
  await withEnv({ INGEST_SECRET: undefined }, async () => {
    const res = await ingest(post({ authorization: `Bearer ${INGEST}` }));
    assert.equal(res.status, 503);
  });
  await withEnv({ INGEST_SECRET: INGEST, ADMIN_TOKEN: ADMIN }, async () => {
    // Missing, wrong, and other credentials presented as the bearer.
    for (const headers of [
      {},
      { authorization: 'Bearer wrong' },
      { authorization: INGEST }, // no Bearer prefix
      { authorization: `bearer ${INGEST}` }, // scheme is case-sensitive here
      { authorization: `Bearer ${ADMIN}` }, // admin token is not ingest auth
      { authorization: `Bearer ${KEY_A}` }, // service key is not ingest auth
      { 'x-admin-token': ADMIN },
      { 'x-api-key': KEY_A },
    ]) {
      assert.equal((await ingest(post(headers))).status, 401, JSON.stringify(headers));
    }
    // Correct secret passes auth and reaches body validation.
    const ok = await ingest(post({ authorization: `Bearer ${INGEST}` }));
    assert.equal(ok.status, 400); // invalid_json, past the auth gate
    // Oversized declared payload is refused before parsing.
    const big = await ingest(
      post({ authorization: `Bearer ${INGEST}`, 'content-length': '999999' })
    );
    assert.equal(big.status, 413);
  });
});

// Fake PostgREST for the gate: key hash -> service, endpoints per service,
// violations per endpoint. Records every URL so the test can prove the
// gate never even queries another service's rows.
function gateFetch(seen) {
  const services = {
    [hashApiKey(KEY_A)]: { id: 'svc-a', name: 'alpha', origin: 'https://a.test' },
    [hashApiKey(KEY_B)]: { id: 'svc-b', name: 'beta', origin: 'https://b.test' },
  };
  return async (url, init = {}) => {
    seen.push(String(url));
    const u = new URL(url);
    const table = u.pathname.split('/').pop();
    let rows = [];
    if (table === 'api_keys') {
      const hash = (u.searchParams.get('key_hash') || '').replace('eq.', '');
      if (services[hash]) rows = [{ key_hash: hash, service: services[hash] }];
    } else if (table === 'endpoints') {
      const svc = (u.searchParams.get('service_id') || '').replace('eq.', '');
      rows = [{ id: `ep-${svc.slice(4)}`, service_id: svc, last_seen_at: '2026-01-01T00:00:00Z' }];
    } else if (table === 'violations') {
      const inList = u.searchParams.get('endpoint_id') || '';
      if (inList.includes('ep-a')) {
        rows = [{ id: 'v-a', endpoint_id: 'ep-a', field_path: 'id', summary: 'a broke' }];
      } else if (inList.includes('ep-b')) {
        rows = [{ id: 'v-b', endpoint_id: 'ep-b', field_path: 'id', summary: 'b broke' }];
      }
    } else if (table === 'gate_evaluations') {
      rows = [];
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(rows) };
  };
}

test('gate key sees only its own service, other credentials are denied', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = gateFetch(seen);
  try {
    await withEnv(
      { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_KEY: 'svc-role', ADMIN_TOKEN: ADMIN, INGEST_SECRET: INGEST },
      async () => {
        const asA = await gate(
          new Request('http://localhost/api/gate', { headers: { 'x-api-key': KEY_A } })
        );
        assert.equal(asA.status, 200);
        const bodyA = await asA.json();
        assert.equal(bodyA.service, 'alpha');
        assert.equal(bodyA.decision, 'blocked');
        assert.deepEqual(bodyA.open_breaking.map((v) => v.id), ['v-a']);
        assert.ok(!seen.some((u) => u.includes('svc-b') || u.includes('ep-b')),
          'gate for A must never query B rows');

        // Admin token and ingest secret are not service keys.
        for (const key of [ADMIN, INGEST, 'acf_unknown', '']) {
          const res = await gate(
            new Request('http://localhost/api/gate', { headers: { 'x-api-key': key } })
          );
          assert.equal(res.status, 401, key || '(empty)');
        }
      }
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('service creation rejects credential-bearing and path origins before any db write', async () => {
  await withEnv({ ADMIN_TOKEN: ADMIN }, async () => {
    const headers = { 'x-admin-token': ADMIN, 'content-type': 'application/json' };
    for (const [body, error] of [
      [{ name: 'x', origin: 'https://user:pass@api.test' }, 'origin_must_not_contain_credentials'],
      [{ name: 'x', origin: 'https://api.test/v1' }, 'origin_must_be_root_url'],
      [{ name: 'n'.repeat(129), origin: 'https://api.test' }, 'name_too_long'],
    ]) {
      const res = await createService(post(headers, JSON.stringify(body)));
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, error);
    }
  });
});

test('login rate-limits repeated failures per IP', async () => {
  await withEnv({ ADMIN_TOKEN: ADMIN }, async () => {
    const headers = { 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/json' };
    let last;
    for (let i = 0; i < 21; i++) {
      last = await login(post(headers, JSON.stringify({ token: 'wrong' })));
    }
    assert.equal(last.status, 429);
    // Even the right token is refused while limited; another IP is not.
    const stillLimited = await login(post(headers, JSON.stringify({ token: ADMIN })));
    assert.equal(stillLimited.status, 429);
    const otherIp = await login(
      post({ 'x-forwarded-for': '203.0.113.10' }, JSON.stringify({ token: ADMIN }))
    );
    assert.equal(otherIp.status, 200);
  });
});

// --- db atomicity paths against a scripted fake PostgREST ---

function scriptedDb(handler) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
    return handler(String(url), init);
  };
  const db = createDb({ url: 'http://db.test', serviceKey: 'k' });
  return { db, calls, restore: () => { globalThis.fetch = realFetch; } };
}

const jsonRes = (rows, status = 200) => ({
  ok: status < 300,
  status,
  text: async () => JSON.stringify(rows),
});

test('upsertViolation uses the atomic RPC and reports created', async () => {
  const { db, calls, restore } = scriptedDb(async () => jsonRes([{ created: false }]));
  try {
    const res = await db.upsertViolation({
      endpointId: 'ep-1', severity: 'breaking', kind: 'field_removed',
      fieldPath: 'id', summary: 's', detail: {},
    });
    assert.deepEqual(res, { created: false });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /rpc\/upsert_violation$/);
  } finally { restore(); }
});

test('upsertViolation falls back to read-modify-write before migration 0006', async () => {
  const { db, calls, restore } = scriptedDb(async (url, init) => {
    if (url.includes('rpc/upsert_violation')) return jsonRes({ message: 'not found' }, 404);
    if ((init.method || 'GET') === 'GET') return jsonRes([{ id: 'v-1', occurrence_count: 3 }]);
    return jsonRes([]);
  });
  try {
    const res = await db.upsertViolation({
      endpointId: 'ep-1', severity: 'breaking', kind: 'field_removed',
      fieldPath: 'id', summary: 's', detail: {},
    });
    assert.deepEqual(res, { created: false });
    const patch = calls.find((c) => c.method === 'PATCH');
    assert.equal(JSON.parse(patch.body).occurrence_count, 4);
  } finally { restore(); }
});

test('triageViolation uses the atomic RPC; invalid transition maps through', async () => {
  const ok = scriptedDb(async () => jsonRes([{ status: 'approved' }]));
  try {
    assert.deepEqual(await ok.db.triageViolation('v-1', 'approved'), { status: 'approved' });
    assert.match(ok.calls[0].url, /rpc\/triage_violation$/);
  } finally { ok.restore(); }

  const bad = scriptedDb(async () =>
    jsonRes({ code: 'P0001', message: 'invalid_transition' }, 400));
  try {
    await assert.rejects(() => bad.db.triageViolation('v-1', 'open'),
      /invalid_transition/);
  } finally { bad.restore(); }

  const missing = scriptedDb(async () => jsonRes([]));
  try {
    assert.equal(await missing.db.triageViolation('nope', 'approved'), null);
  } finally { missing.restore(); }
});

test('triage fallback claims the transition conditionally and loses races cleanly', async () => {
  // RPC missing (pre-0006). Violation is open; the conditional PATCH
  // returns no rows because a concurrent triage already claimed it.
  const { db, calls, restore } = scriptedDb(async (url, init) => {
    if (url.includes('rpc/triage_violation')) return jsonRes({ message: 'nf' }, 404);
    if (url.includes('violations?id=eq.v-1') && (init.method || 'GET') === 'GET') {
      return jsonRes([{
        id: 'v-1', endpoint_id: 'ep-1', status: 'open', detail: {},
        endpoint: { id: 'ep-1', method: 'GET', path_template: '/x', service_id: 'svc-a', service: { id: 'svc-a', name: 'alpha' } },
      }]);
    }
    if ((init.method || 'GET') === 'PATCH') return jsonRes([]); // claim lost
    return jsonRes([]);
  });
  try {
    await assert.rejects(() => db.triageViolation('v-1', 'approved'),
      /invalid_transition/);
    const patch = calls.find((c) => c.method === 'PATCH');
    assert.match(patch.url, /status=eq\.open/, 'claim must be conditional on current status');
    // Nothing else was written: no baseline promotion after a lost claim.
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
  } finally { restore(); }
});

test('baseline promotion recovers when version 1 exists as a non-baseline row', async () => {
  const { ingestSample } = await import('../lib/ingest.js');
  const versions = [{ endpointId: 'ep-1', version: 1, schema: {}, isBaseline: false }];
  const db = {
    async getServiceByName() { return { id: 'svc-1', name: 'demo' }; },
    async getOrCreateEndpoint() {
      return { id: 'ep-1', state: 'LEARNING', sample_count: 99, human_confirmed: false };
    },
    async insertSample() {},
    async bumpEndpointSampleCount() {
      return { id: 'ep-1', state: 'LEARNING', sample_count: 100, human_confirmed: false };
    },
    async setEndpointEnforcing(id) { return { id, state: 'ENFORCING', sample_count: 100 }; },
    async getSampleBodies() { return [{ id: 1 }]; },
    async getBaselineSchemaVersion() {
      return versions.find((v) => v.isBaseline) || null;
    },
    async getMaxSchemaVersion() {
      return versions.reduce((m, v) => Math.max(m, v.version), 0);
    },
    async insertSchemaVersion(v) {
      if (versions.some((x) => x.version === v.version)) {
        throw new Error('supabase 409: duplicate key');
      }
      versions.push(v);
      return v;
    },
    async upsertViolation() { return { created: false }; },
  };
  const endpoint = await ingestSample(db, {
    v: 1, service: 'demo', method: 'GET', path: '/users/{id}',
    status: 200, durationMs: 1, proxyMs: 1, body: { id: 1 },
  });
  assert.equal(endpoint.state, 'ENFORCING');
  const baseline = versions.find((v) => v.isBaseline);
  assert.ok(baseline, 'a baseline must exist after promotion');
  assert.equal(baseline.version, 2);
});
