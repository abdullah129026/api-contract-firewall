// db.js reads against a fake PostgREST that enforces the Supabase
// 1000-row response cap: no single response ever carries more than
// 1000 rows, whatever limit the caller asked for. Unbounded list reads
// must page past it instead of silently truncating.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../lib/db.js';

const CAP = 1000;

// Minimal PostgREST stand-in: eq / in / gte / lt / is / not.is filters,
// order=a.asc,b.desc, limit, offset, and the hard 1000-row cap.
function fakePostgrest(tables) {
  return async (url) => {
    const u = new URL(url);
    const table = u.pathname.split('/').pop();
    let rows = [...(tables[table] || [])];
    for (const [key, value] of u.searchParams) {
      if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
      const dot = value.indexOf('.');
      const op = value.slice(0, dot);
      const arg = value.slice(dot + 1);
      if (op === 'eq') rows = rows.filter((r) => String(r[key]) === arg);
      else if (op === 'in') {
        const set = new Set(arg.replace(/^\(|\)$/g, '').split(','));
        rows = rows.filter((r) => set.has(String(r[key])));
      } else if (op === 'gte') rows = rows.filter((r) => r[key] >= Number(arg));
      else if (op === 'lt') rows = rows.filter((r) => r[key] < Number(arg));
      else if (op === 'is') rows = rows.filter((r) => String(r[key]) === arg);
      else if (op === 'not') {
        // not.is.null
        rows = rows.filter((r) => r[key] !== null && r[key] !== undefined);
      }
    }
    const order = u.searchParams.get('order');
    if (order) {
      const keys = order.split(',').map((p) => {
        const [col, dir] = p.split('.');
        return { col, desc: dir === 'desc' };
      });
      rows.sort((a, b) => {
        for (const { col, desc } of keys) {
          if (a[col] < b[col]) return desc ? 1 : -1;
          if (a[col] > b[col]) return desc ? -1 : 1;
        }
        return 0;
      });
    }
    const offset = Number(u.searchParams.get('offset') || 0);
    const limit = Math.min(Number(u.searchParams.get('limit') || CAP), CAP);
    const page = rows.slice(offset, offset + limit);
    return { ok: true, status: 200, text: async () => JSON.stringify(page) };
  };
}

function withDb(tables, fn) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakePostgrest(tables);
  const db = createDb({ url: 'http://db.test', serviceKey: 'k' });
  return fn(db).finally(() => {
    globalThis.fetch = realFetch;
  });
}

const pad = (n) => String(n).padStart(5, '0');

test('list reads page past the 1000-row cap', async () => {
  const services = Array.from({ length: 1005 }, (_, i) => ({
    id: `svc-${pad(i)}`,
    name: `s${i}`,
    origin: 'https://x.test',
    created_at: '2026-01-01T00:00:00Z', // all tied: order needs a tiebreaker
  }));
  const endpoints = Array.from({ length: 1003 }, (_, i) => ({
    id: `ep-${pad(i)}`,
    service_id: 'svc-00000',
    method: 'GET',
    path_template: `/p${i}`,
    state: 'ENFORCING',
    sample_count: 100,
    human_confirmed: false,
    last_seen_at: '2026-01-01T00:00:00Z',
  }));
  const apiKeys = Array.from({ length: 1002 }, (_, i) => ({
    key_hash: `hash-${pad(i)}`,
    service_id: 'svc-00000',
    label: 'default',
    created_at: '2026-01-01T00:00:00Z',
  }));
  const versions = Array.from({ length: 1004 }, (_, i) => ({
    endpoint_id: 'ep-00000',
    version: i + 1,
    schema: {},
    is_baseline: i === 0,
    source: 'detected',
    created_at: '2026-01-01T00:00:00Z',
  }));
  await withDb(
    { services, endpoints, api_keys: apiKeys, schema_versions: versions },
    async (db) => {
      assert.equal((await db.listServices()).length, 1005);
      assert.equal((await db.listEndpointsByService('svc-00000')).length, 1003);
      assert.equal((await db.listApiKeys('svc-00000')).length, 1002);
      const listed = await db.listSchemaVersions('ep-00000');
      assert.equal(listed.length, 1004);
      // Oldest row is the baseline; it must not fall off the end.
      assert.equal(listed[listed.length - 1].is_baseline, true);
    }
  );
});

test('gate read is scoped to the service and pages past the cap', async () => {
  const endpoints = [
    { id: 'ep-mine', service_id: 'svc-mine', last_seen_at: '2026-01-01T00:00:00Z' },
  ];
  const violations = [];
  // 1500 open breaking rows belonging to other services fill the first
  // capped page of a global query; this service's rows sit behind them.
  for (let i = 0; i < 1500; i++) {
    violations.push({
      id: `v-other-${pad(i)}`,
      endpoint_id: 'ep-other',
      field_path: 'x',
      summary: 's',
      status: 'open',
      severity: 'breaking',
    });
  }
  for (let i = 0; i < 1002; i++) {
    violations.push({
      id: `v-mine-${pad(i)}`,
      endpoint_id: 'ep-mine',
      field_path: 'x',
      summary: 's',
      status: 'open',
      severity: 'breaking',
    });
  }
  violations.push({
    id: 'v-closed',
    endpoint_id: 'ep-mine',
    field_path: 'x',
    summary: 's',
    status: 'approved',
    severity: 'breaking',
  });
  await withDb({ endpoints, violations }, async (db) => {
    const rows = await db.listOpenBreakingViolations('svc-mine');
    assert.equal(rows.length, 1002);
    assert.ok(rows.every((r) => r.endpoint_id === 'ep-mine'));
  });
});

test('baseline sample bodies are 2xx, complete, and present', async () => {
  const samples = [
    { endpoint_id: 'ep-1', status: 500, body: { error: 'boom' }, body_truncated: false, sampled_at: '2026-01-01T00:00:01Z' },
    { endpoint_id: 'ep-1', status: 404, body: { error: 'nope' }, body_truncated: false, sampled_at: '2026-01-01T00:00:02Z' },
    { endpoint_id: 'ep-1', status: 200, body: null, body_truncated: false, sampled_at: '2026-01-01T00:00:03Z' },
    { endpoint_id: 'ep-1', status: 200, body: { partial: true }, body_truncated: true, sampled_at: '2026-01-01T00:00:04Z' },
    { endpoint_id: 'ep-1', status: 200, body: { id: 1 }, body_truncated: false, sampled_at: '2026-01-01T00:00:05Z' },
    { endpoint_id: 'ep-1', status: 201, body: { id: 2 }, body_truncated: false, sampled_at: '2026-01-01T00:00:06Z' },
    { endpoint_id: 'ep-1', status: 301, body: { moved: true }, body_truncated: false, sampled_at: '2026-01-01T00:00:07Z' },
  ];
  await withDb({ samples }, async (db) => {
    assert.deepEqual(await db.getSampleBodies('ep-1', 100), [{ id: 1 }, { id: 2 }]);
  });
});
