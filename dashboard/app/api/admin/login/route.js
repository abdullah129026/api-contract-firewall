// POST /api/admin/login — exchange the ADMIN_TOKEN for an httpOnly
// cookie so dashboard writes work from the browser. DELETE clears it.
import { ADMIN_COOKIE, adminCookieValue, checkAdminToken } from '../../../../lib/admin.js';

export const dynamic = 'force-dynamic';

// Brute-force brake: 20 failed logins per IP per 10 minutes, then 429.
// In-memory per server instance (serverless instances do not share it and
// a distributed attacker rotates IPs), so this slows guessing, it does
// not stop it — the token itself must be long and random.
const MAX_FAILURES = 20;
const WINDOW_MS = 10 * 60 * 1000;
const failures = new Map(); // ip -> { count, windowStart }

function clientIp(request) {
  const forwarded = request.headers.get('x-forwarded-for');
  return forwarded ? forwarded.split(',')[0].trim() : 'unknown';
}

function rateLimited(ip) {
  const entry = failures.get(ip);
  if (!entry || Date.now() - entry.windowStart > WINDOW_MS) return false;
  return entry.count >= MAX_FAILURES;
}

function recordFailure(ip) {
  const now = Date.now();
  const entry = failures.get(ip);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    failures.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
  // Bound the map: expired windows are worthless.
  if (failures.size > 1000) {
    for (const [key, value] of failures) {
      if (now - value.windowStart > WINDOW_MS) failures.delete(key);
    }
  }
}

export async function POST(request) {
  if (!process.env.ADMIN_TOKEN) {
    return Response.json({ error: 'admin_not_configured' }, { status: 503 });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  const ip = clientIp(request);
  if (rateLimited(ip)) {
    return Response.json({ error: 'too_many_attempts' }, { status: 429 });
  }
  if (!checkAdminToken(typeof body.token === 'string' ? body.token : '')) {
    recordFailure(ip);
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  }
  failures.delete(ip);
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return Response.json(
    { ok: true },
    {
      headers: {
        'set-cookie': `${ADMIN_COOKIE}=${adminCookieValue(process.env.ADMIN_TOKEN)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}${secure}`,
      },
    }
  );
}

export async function DELETE() {
  return Response.json(
    { ok: true },
    { headers: { 'set-cookie': `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` } }
  );
}
