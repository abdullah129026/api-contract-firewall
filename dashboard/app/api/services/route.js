// POST /api/services — register a new service, issue its API key.
//
// Body: { name, origin }. Returns the service row and the plaintext key
// (shown once; only the sha256 hash is stored). The key goes in the
// x-api-key header of requests sent through the proxy.

import { createDb } from '../../../lib/db.js';
import { generateApiKey, hashApiKey } from '../../../lib/keys.js';
import { requireAdmin } from '../../../lib/admin.js';

export async function POST(request) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const origin = typeof body.origin === 'string' ? body.origin.trim() : '';
  if (!name) return Response.json({ error: 'name_required' }, { status: 400 });
  if (name.length > 128) return Response.json({ error: 'name_too_long' }, { status: 400 });

  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    return Response.json({ error: 'origin_must_be_url' }, { status: 400 });
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    return Response.json({ error: 'origin_must_be_http' }, { status: 400 });
  }
  // Origins are shown on the public read surface; embedded credentials
  // would be published with them. The proxy also forwards to the origin
  // root only, so a path would be silently dropped — reject it instead.
  if (originUrl.username || originUrl.password) {
    return Response.json({ error: 'origin_must_not_contain_credentials' }, { status: 400 });
  }
  if (originUrl.pathname !== '/') {
    return Response.json({ error: 'origin_must_be_root_url' }, { status: 400 });
  }

  const db = createDb({
    url: process.env.SUPABASE_URL,
    serviceKey: process.env.SUPABASE_SERVICE_KEY,
  });

  const existing = await db.getServiceByName(name);
  if (existing) return Response.json({ error: 'name_taken' }, { status: 409 });

  let service;
  try {
    service = await db.createService({ name, origin: originUrl.toString().replace(/\/$/, '') });
  } catch (err) {
    // Lost the name race: the check above is advisory, the unique index
    // on services(name) (migration 0006) is the arbiter.
    if (/^supabase 409/.test(err.message)) {
      return Response.json({ error: 'name_taken' }, { status: 409 });
    }
    throw err;
  }
  const apiKey = generateApiKey();
  await db.createApiKey({ keyHash: hashApiKey(apiKey), serviceId: service.id, label: 'default' });

  return Response.json({ service, apiKey }, { status: 201 });
}
