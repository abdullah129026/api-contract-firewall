// POST /api/admin/login — exchange the ADMIN_TOKEN for an httpOnly
// cookie so dashboard writes work from the browser. DELETE clears it.
import { ADMIN_COOKIE, adminCookieValue, checkAdminToken } from '../../../../lib/admin.js';

export const dynamic = 'force-dynamic';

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
  if (!checkAdminToken(typeof body.token === 'string' ? body.token : '')) {
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  }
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
