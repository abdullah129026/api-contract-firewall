// Admin gate for dashboard writes. Reads stay public (resume demo);
// mutations need the single ADMIN_TOKEN env var, presented either as
// the x-admin-token header or as the httpOnly cookie set by
// /api/admin/login. Fail closed: no ADMIN_TOKEN set, no writes at all.

import { createHash, timingSafeEqual } from 'node:crypto';

export const ADMIN_COOKIE = 'acf_admin';

function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

// Constant-time secret comparison. Hash first so timingSafeEqual always
// sees equal-length buffers and length does not leak through timing.
export function secretMatches(presented, expected) {
  if (!presented || !expected) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

const matches = secretMatches;

// The cookie carries the token hash, never the token itself. It is
// still a bearer credential, so it is httpOnly + SameSite=Lax.
export function adminCookieValue(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function checkAdminToken(presented) {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return false;
  return matches(presented, token);
}

export function isAdmin(request) {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return false;
  if (matches(request.headers.get('x-admin-token'), token)) return true;
  const cookie = request.headers.get('cookie') || '';
  for (const part of cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === ADMIN_COOKIE) return matches(rest.join('='), adminCookieValue(token));
  }
  return false;
}

// Returns a 401 response to send, or null when the caller is admin.
export function requireAdmin(request) {
  if (isAdmin(request)) return null;
  return Response.json({ error: 'admin_required' }, { status: 401 });
}
