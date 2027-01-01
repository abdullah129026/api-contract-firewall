# Security model

What this system protects, what it deliberately does not, and the known
limits. Written from the code as of the January 2027 hardening pass;
if the code and this file disagree, the code is the truth and this file
is a bug.

## Shape of the system

Single-admin, not multi-tenant. There are no user accounts, no sign-up,
and no per-tenant data. One operator (the admin) registers services;
each service gets API keys that identify it to the proxy and the CI
gate. Everything else is a read-only public demo surface.

Three credentials exist, and they are not interchangeable:

| Credential | Held by | Grants |
|---|---|---|
| `ADMIN_TOKEN` | operator only | dashboard mutations (create service, mint key, triage, test request) |
| service API key (`acf_…`) | one service's clients/CI | proxy forwarding to that service's origin; that service's CI gate decision |
| `INGEST_SECRET` | proxy Worker + dashboard | posting masked samples to `/api/ingest` |

A service key cannot do admin actions, cannot read another service's
gate result, and cannot post ingest samples. The admin token is not a
service key. The ingest secret is neither. These isolations are covered
by tests (`dashboard/test/hardening.test.js`, `dashboard/test/admin.test.js`).

## What is protected

- **Dashboard mutations** require `ADMIN_TOKEN` (header or the httpOnly,
  SameSite=Lax cookie set by `/api/admin/login`; the cookie carries the
  token's SHA-256 hash, never the token). Comparison is constant-time.
  Fail closed: if `ADMIN_TOKEN` is unset, every write is refused (401)
  and login returns 503. Login failures are rate-limited per IP
  (20 per 10 minutes, per server instance — see limits).
- **Ingest** requires `Authorization: Bearer INGEST_SECRET`, compared in
  constant time. Unset secret = 503, wrong secret = 401. Payloads are
  shape-validated and size-capped before storage.
- **Proxy forwarding** requires a valid service key. Keys are stored
  only as SHA-256 hashes and shown once at issuance. The ACF key is
  stripped before forwarding to the origin. Key lookup fails closed:
  database unreachable, unknown key, or half-configured Supabase env
  all return 401 (the local-dev `SERVICES_JSON` registry is only used
  when Supabase is entirely unconfigured).
- **CI gate** requires a service key and only ever reports that
  service's open breaking violations. Database failure returns 502, so
  a pipeline using `curl -f` fails closed rather than passing blind.
- **Database**: the dashboard and Worker connect with the Supabase
  `service_role` key, server-side only; it never appears in client code
  or `NEXT_PUBLIC_*` vars. Migration `0006_hardening.sql` enables row
  level security on every table with no policies and revokes
  `anon`/`authenticated` (including function EXECUTE, which Postgres
  grants to PUBLIC by default). `service_role` bypasses RLS, so the app
  is unaffected and the anon key — if ever exposed — gets nothing.
  Until 0006 is applied on the live project, this paragraph describes
  the repo, not production.
- **Sample capture**: response bodies are PII-masked in the Worker
  before anything is shipped or stored (sensitive field names redacted
  at any depth, bodies capped at 16KB, 1-in-10 sampling). Plaintext API
  keys and the ingest secret are never stored or logged.
- **State integrity**: violation triage (status + baseline promotion +
  undo bookkeeping) is one row-locked transaction via the
  `triage_violation` RPC; violation sightings bump `occurrence_count`
  atomically via `upsert_violation`; exactly one baseline per endpoint
  and unique service names are enforced by indexes (all migration
  0006). Before 0006 is applied, code fallbacks claim transitions
  conditionally so concurrent triage cannot both apply, but the
  multi-write sequence is not crash-atomic.
- **Browser surface**: security headers on every dashboard response
  (CSP with `frame-ancestors 'none'`, nosniff, referrer policy,
  permissions policy, HSTS). No `dangerouslySetInnerHTML`, no server
  actions, no file uploads.

## Public by design

These are intentional for the resume demo, not oversights. Do not put
anything in this system that must stay private:

- All dashboard reads: service names and origins, endpoint paths and
  states, learned schemas, violation details, gate history, and API
  key *fingerprints* (first 12 hex chars of the hash; plaintext is
  never stored). Anyone who can reach the dashboard can enumerate
  services by id.
- Waitlist signup (`POST /api/waitlist`) is unauthenticated and answers
  `joined` vs `already`, which reveals whether an email is on the list.
- The proxy answers CORS preflights for any origin; the actual request
  still needs a valid service key, and proxied responses carry the
  origin's own CORS headers.

## Known limits

- **No rate limiting infrastructure.** Login limiting is in-memory per
  server instance; a distributed attacker or many instances dilute it.
  Waitlist and gate have no limiter at all (waitlist spam is possible;
  emails are unique-capped only). `ADMIN_TOKEN` and service keys must
  be long random values; there is no second factor.
- **Admin cookie is a 30-day bearer credential** (hash of the token).
  Logout clears the browser copy but cannot revoke a copied cookie;
  rotating `ADMIN_TOKEN` is the only revocation, and it invalidates
  every session at once.
- **Key revocation is manual** (delete the `api_keys` row) and the
  Worker's 60-second key cache means a revoked key can keep working
  for up to a minute. There is no per-key scope: a service key can
  both proxy traffic and call the gate.
- **The proxy forwards caller headers** (including `Authorization` and
  cookies) to the registered origin — that is what an API proxy is for,
  but it means a service key holder can send arbitrary requests to that
  origin through the proxy. Registering an origin is admin-only;
  origins with embedded credentials or a path are rejected, but an
  admin can still point a service at an internal-looking URL. The
  Worker runs on Cloudflare, so it cannot reach the operator's LAN.
- **Masking is name-based.** A sensitive value under an innocuous field
  name is stored as-is. Samples are a debugging aid, not a vault.
- **Sample retention** is not enforced by any job in this repo; rows
  accumulate until deleted manually.
- **Ingest trusts the proxy's service attribution.** Anyone holding
  `INGEST_SECRET` can post samples for any service name. It is a shared
  internal secret, not per-service.
- **`service_role` is all-powerful.** Anyone who obtains it (Vercel env,
  Worker secret) owns the database outright; RLS does not constrain it.
  Rotation is manual in Supabase + both deploy targets.

## Not applicable, and why

- **Multi-tenant RLS policies / cross-tenant IDOR**: no tenants, no
  user accounts, no client-side database access. The equivalent checks
  that do apply — service-key isolation on the gate, credential
  separation between admin/service/ingest — are tested.
- **Password storage, magic links, OAuth, sessions**: no accounts.
- **Money/billing integrity**: no payments, quotas, or billing. The
  state-integrity work above (atomic triage, counters, uniqueness) is
  the analogue that applies.
- **Webhook signature verification**: no inbound webhooks. Ingest is
  the closest surface and uses a bearer secret.
- **File upload / SSRF-from-user-input**: no uploads; the only
  server-side fetches are to the admin-registered origin (via the
  proxy), the configured proxy URL (admin-gated test request), and
  Supabase.

## Reporting

This is a personal portfolio project. If you find a hole, open a GitHub
issue on the repo (without exploit details for anything live) or
contact the owner through the repo profile.
