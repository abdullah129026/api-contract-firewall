// Capture pipeline tests — run in plain Node; capture.js has no
// Cloudflare-specific imports, so everything is directly testable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MASKED,
  MAX_BODY_BYTES,
  maskSensitive,
  isSensitiveName,
  templatePath,
  createSampler,
  shouldSample,
  buildSample,
} from '../capture.js';

test('maskSensitive redacts sensitive fields at any depth', () => {
  const input = {
    id: 1,
    email: 'a@b.com',
    password: 'hunter2',
    profile: { phone: '0300', name: 'Ab' },
    tokens: [{ token: 'abc' }, { kind: 'x' }],
  };
  const out = maskSensitive(input);
  assert.equal(out.email, MASKED);
  assert.equal(out.password, MASKED);
  assert.equal(out.profile.phone, MASKED);
  assert.equal(out.tokens[0].token, MASKED);
  // non-sensitive values pass through unchanged
  assert.equal(out.id, 1);
  assert.equal(out.profile.name, 'Ab');
  assert.equal(out.tokens[1].kind, 'x');
});

test('maskSensitive matching is case-insensitive on field names', () => {
  const out = maskSensitive({ Email: 'a@b.com', AUTHORIZATION: 'bearer x', sSn: '1' });
  assert.equal(out.Email, MASKED);
  assert.equal(out.AUTHORIZATION, MASKED);
  assert.equal(out.sSn, MASKED);
});

test('maskSensitive leaves scalars and empty structures alone', () => {
  assert.equal(maskSensitive('x'), 'x');
  assert.equal(maskSensitive(42), 42);
  assert.equal(maskSensitive(null), null);
  assert.deepEqual(maskSensitive([]), []);
  assert.deepEqual(maskSensitive({}), {});
});

test('isSensitiveName does not over-match', () => {
  assert.equal(isSensitiveName('tokenized'), false);
  assert.equal(isSensitiveName('my_email_address'), false);
  assert.equal(isSensitiveName('name'), false);
  assert.equal(isSensitiveName('api_key'), true); // hyphen/underscore variant
  assert.equal(isSensitiveName('authorization'), true);
});

test('isSensitiveName matches compound credential names', () => {
  for (const name of [
    'access_token',
    'refresh_token',
    'id_token',
    'session_token',
    'auth_token',
    'csrf_token',
    'client_secret',
    'app_secret',
    'secret_key',
    'new_password',
    'old_password',
    'confirm_password',
    'user_passwd',
  ]) {
    assert.equal(isSensitiveName(name), true, `${name} must be sensitive`);
  }
  assert.equal(isSensitiveName('tokenized'), false);
  assert.equal(isSensitiveName('my_email_address'), false);
});

test('buildSample masks OAuth token responses', () => {
  const sample = buildSample({
    method: 'POST',
    path: '/oauth/token',
    status: 200,
    durationMs: 5,
    proxyMs: 1,
    bodyJson: {
      access_token: 'tok-live-1',
      refresh_token: 'tok-live-2',
      token_type: 'Bearer',
      expires_in: 3600,
    },
  });
  const shipped = JSON.stringify(sample);
  assert.ok(!shipped.includes('tok-live-1'), 'access token leaked');
  assert.ok(!shipped.includes('tok-live-2'), 'refresh token leaked');
  assert.ok(shipped.includes('"token_type":"Bearer"'), 'non-sensitive fields survive');
  assert.ok(shipped.includes('"expires_in":3600'), 'non-sensitive fields survive');
});

test('templatePath normalizes numeric and UUID segments to {id}', () => {
  assert.equal(templatePath('/users/123'), '/users/{id}');
  assert.equal(
    templatePath('/orders/9f3a2b1c-4d5e-4f6a-8b9c-0d1e2f3a4b5c/items/7'),
    '/orders/{id}/items/{id}'
  );
  assert.equal(templatePath('/users/me'), '/users/me');
  assert.equal(templatePath('/health'), '/health');
});

test('shouldSample keeps 1-in-10 per endpoint and caps at 200/min', () => {
  const sampler = createSampler();
  let sampled = 0;
  // Anchor to the minute start: Date.now() near a boundary lets the
  // 3000 requests roll into the next minute, which lifts the cap.
  const base = Math.floor(Date.now() / 60_000) * 60_000;
  // Stub random for a deterministic 1-in-10.
  const real = Math.random;
  let n = 0;
  Math.random = () => (n++ % 10 === 0 ? 0.05 : 0.5);
  try {
    for (let i = 1; i <= 3000; i++) {
      if (shouldSample(sampler, 'GET /users/{id}', base + i)) sampled += 1;
    }
  } finally {
    Math.random = real;
  }
  assert.equal(sampled, 200, 'capped at 200 per minute window');
});

test('shouldSample holds ~1-in-10 with real randomness', () => {
  const sampler = createSampler();
  // Spread across minutes to avoid the cap: 10 minutes x 1000 requests.
  let sampled = 0;
  const base = Math.floor(Date.now() / 60_000) * 60_000;
  for (let m = 0; m < 10; m++) {
    for (let i = 0; i < 1000; i++) {
      if (shouldSample(sampler, 'GET /a', base + m * 60_000 + i)) sampled += 1;
    }
  }
  // 10,000 requests at 10%: expect ~1000; +/-300 is >10 sigma.
  assert.ok(sampled > 700 && sampled < 1300, `expected ~1000 samples, got ${sampled}`);
});

test('shouldSample is per-endpoint', () => {
  const sampler = createSampler();
  // Minute-aligned, same as the cap test: an unaligned now near a
  // boundary resets the window mid-test and drops the count.
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const real = Math.random;
  Math.random = () => 0.05; // always sample
  try {
    for (let i = 1; i <= 10; i++) shouldSample(sampler, 'GET /a', now + i);
    assert.equal(shouldSample(sampler, 'GET /b', now + 100), true, '/b samples on its own window');
    assert.equal(sampler.get('GET /a').sampled, 10);
    assert.equal(sampler.get('GET /b').sampled, 1);
  } finally {
    Math.random = real;
  }
});

test('buildSample masks PII in the body', () => {
  const sample = buildSample({
    method: 'GET',
    path: '/users/123',
    status: 200,
    durationMs: 42,
    proxyMs: 3,
    bodyJson: { id: 123, email: 'a@b.com' },
  });
  assert.equal(sample.path, '/users/{id}');
  assert.equal(sample.body.email, MASKED);
  assert.equal(sample.body.id, 123);
  assert.ok(!('bodyTruncated' in sample));
});

test('buildSample drops oversized bodies but keeps the sample', () => {
  const big = 'x'.repeat(MAX_BODY_BYTES * 2);
  const sample = buildSample({
    method: 'GET',
    path: '/users/123',
    status: 200,
    durationMs: 42,
    proxyMs: 3,
    bodyJson: { data: big },
  });
  assert.equal(sample.bodyTruncated, true);
  assert.ok(!('body' in sample)); // a sliced JSON prefix is invalid, ingest rejects it
});

test('buildSample omits scalar JSON bodies', () => {
  const sample = buildSample({
    method: 'GET',
    path: '/ping',
    status: 200,
    durationMs: 1,
    proxyMs: 1,
    bodyJson: 'ok',
  });
  assert.ok(!('body' in sample)); // ingest only accepts object bodies
  assert.ok(!('bodyTruncated' in sample));
});

test('buildSample without body omits the body field', () => {
  const sample = buildSample({ method: 'GET', path: '/health', status: 200, durationMs: 1, proxyMs: 1 });
  assert.ok(!('body' in sample));
  assert.ok(!('bodyTruncated' in sample));
});

test('masking leaves no raw secret anywhere in the shipped sample', () => {
  const body = {
    ok: true,
    user: {
      password: 's3cr3t-pw',
      Email: 'victim@example.com',
      api_key: 'sk-live-abc123',
      sessions: [{ authorization: 'Bearer xyz', deep: { ssn: '123-45-6789' } }],
    },
  };
  const sample = buildSample({
    method: 'POST',
    path: '/login',
    status: 200,
    durationMs: 5,
    proxyMs: 1,
    bodyJson: body,
  });
  const shipped = JSON.stringify(sample);
  for (const secret of ['s3cr3t-pw', 'victim@example.com', 'sk-live-abc123', 'Bearer xyz', '123-45-6789']) {
    assert.ok(!shipped.includes(secret), `secret leaked into shipped sample: ${secret}`);
  }
  assert.ok(shipped.includes(MASKED), 'masked marker present');
  assert.ok(shipped.includes('"ok":true'), 'non-sensitive fields survive');
});

test('maskSensitive does not mutate its input', () => {
  const input = { email: 'a@b.com', profile: { password: 'x' }, list: [{ token: 'y' }] };
  const before = JSON.stringify(input);
  maskSensitive(input);
  assert.equal(JSON.stringify(input), before, 'masking must copy, never rewrite the caller data');
});

test('maskSensitive redacts variant key spellings at any depth', () => {
  const out = maskSensitive({
    'API-KEY': 'k1',
    level1: { e_mail: 'e@x.com', level2: [{ 'Credit-Card': '4111', note: 'keep' }] },
  });
  assert.equal(out['API-KEY'], MASKED);
  assert.equal(out.level1.e_mail, MASKED);
  assert.equal(out.level1.level2[0]['Credit-Card'], MASKED);
  assert.equal(out.level1.level2[0].note, 'keep');
});

test('shouldSample resumes after the minute window rolls over', () => {
  const sampler = createSampler();
  const minute = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
  const real = Math.random;
  let n = 0;
  Math.random = () => (n++ % 10 === 0 ? 0.05 : 0.5);
  let sampled = 0;
  try {
    for (let i = 1; i <= 3000; i++) {
      if (shouldSample(sampler, 'GET /a', minute + i)) sampled += 1;
    }
    assert.equal(sampled, 200, 'capped within the minute');
    // Next minute: the cap lifts and 1-in-10 sampling resumes.
    sampled = 0;
    const next = minute + 60_000;
    for (let i = 1; i <= 100; i++) {
      if (shouldSample(sampler, 'GET /a', next + i)) sampled += 1;
    }
    assert.equal(sampled, 10, 'sampling resumes in the new window');
  } finally {
    Math.random = real;
  }
});

test('shouldSample evicts rolled-over endpoint windows', () => {
  const sampler = createSampler();
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  for (let i = 0; i < 500; i++) shouldSample(sampler, `GET /e${i}`, minute + i);
  assert.equal(sampler.size, 500);
  // A request in the next minute drops every stale window, so a long-lived
  // isolate does not accumulate one entry per endpoint it ever saw.
  shouldSample(sampler, 'GET /e0', minute + 60_000 + 1);
  assert.equal(sampler.size, 1, 'only the fresh window remains');
});
