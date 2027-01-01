// POST /api/ingest — receives masked samples shipped by the proxy.
//
// Auth: bearer INGEST_SECRET (shared secret, set on the Worker and here),
// compared in constant time. The proxy already masks PII before shipping;
// this route validates the payload shape and stores it. Failures here
// never reach the proxied user. Fail closed: no INGEST_SECRET, no ingest.

import { createDb } from '../../../lib/db.js';
import { ingestSample, ValidationError } from '../../../lib/ingest.js';
import { secretMatches } from '../../../lib/admin.js';

// The proxy caps bodies at 16KB and lib/ingest.js rejects bodies over
// 32KB; a whole payload past 64KB is not a sample. Content-Length can be
// absent (chunked), so this is a cheap first gate, not the only one.
const MAX_PAYLOAD_BYTES = 64 * 1024;

function db() {
  return createDb({
    url: process.env.SUPABASE_URL,
    serviceKey: process.env.SUPABASE_SERVICE_KEY,
  });
}

export async function POST(request) {
  const secret = process.env.INGEST_SECRET;
  if (!secret) return Response.json({ error: 'ingest_not_configured' }, { status: 503 });
  if (!secretMatches(request.headers.get('authorization'), `Bearer ${secret}`)) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_PAYLOAD_BYTES) {
    return Response.json({ error: 'payload_too_large' }, { status: 413 });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }

  try {
    const endpoint = await ingestSample(db(), payload);
    return Response.json({ ok: true, state: endpoint.state, sampleCount: endpoint.sample_count });
  } catch (err) {
    if (err instanceof ValidationError) {
      return Response.json({ error: 'invalid_sample', detail: err.message }, { status: 400 });
    }
    console.error('ingest failed:', err.message);
    return Response.json({ error: 'ingest_failed' }, { status: 500 });
  }
}
