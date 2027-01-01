// Proxy hardening: half-configured Supabase must fail closed, never
// fall back to the SERVICES_JSON local-dev registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { lookupService } from '../worker.js';

const registry = JSON.stringify({
  'dev-key-hardening': { origin: 'http://origin.test', name: 'dev' },
});

test('registry fallback works only when Supabase is entirely unconfigured', async () => {
  const service = await lookupService('dev-key-hardening', { SERVICES_JSON: registry });
  assert.equal(service.name, 'dev');
});

test('partial Supabase config fails closed instead of using the registry', async () => {
  for (const env of [
    { SERVICES_JSON: registry, SUPABASE_URL: 'https://db.test' },
    { SERVICES_JSON: registry, SUPABASE_SERVICE_KEY: 'service-role' },
  ]) {
    // Distinct keys per case: lookupService caches successes for 60s.
    const key = `dev-key-${Math.random()}`;
    const envWithKey = {
      ...env,
      SERVICES_JSON: JSON.stringify({ [key]: { origin: 'http://origin.test', name: 'dev' } }),
    };
    assert.equal(await lookupService(key, envWithKey), null);
  }
});
