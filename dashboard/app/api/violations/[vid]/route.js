// POST /api/violations/[vid] — triage action: approve, false_positive, reopen.
//
// Approving accepts the change: the latest observed schema becomes the
// enforced baseline, and the previous baseline id is saved in the
// violation's detail so reopening (undo) can restore it. Dismissing a
// false positive touches nothing. Transition rules live in
// lib/triage.js; the transition + baseline effect apply atomically in
// db.triageViolation (RPC, migration 0006; claim-then-apply fallback
// until it is applied).
import { dbFromEnv } from '../../../../lib/db.js';
import { actionTarget } from '../../../../lib/triage.js';
import { requireAdmin } from '../../../../lib/admin.js';

export const dynamic = 'force-dynamic';

export async function POST(request, { params }) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const { vid } = await params;
  const db = dbFromEnv();
  if (!db) return Response.json({ error: 'database_not_configured' }, { status: 503 });

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  const target = actionTarget(typeof body.action === 'string' ? body.action : '');
  if (!target) return Response.json({ error: 'invalid_action' }, { status: 400 });

  try {
    const updated = await db.triageViolation(vid, target);
    if (!updated) return Response.json({ error: 'not_found' }, { status: 404 });
    return Response.json({ status: updated.status });
  } catch (err) {
    if (err.message === 'invalid_transition') {
      return Response.json({ error: 'invalid_transition' }, { status: 409 });
    }
    return Response.json({ error: 'database_unreachable' }, { status: 502 });
  }
}
