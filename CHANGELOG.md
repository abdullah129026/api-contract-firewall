# Changelog

## 0.1.11 - 2027-01-01

- Security/integrity hardening (see `SECURITY.md`): migration `0006_hardening.sql` enables RLS with no policies and revokes anon/authenticated on every table and function (the app only ever uses `service_role`), adds atomic `upsert_violation`/`triage_violation` RPCs and one-baseline + unique-service-name indexes; migration applied live 2027-01-01, anon/authenticated execute verified refused. Ingest bearer comparison is now constant-time and fails closed with 503 when unset, admin login is rate-limited per IP, the proxy fails closed on half-configured Supabase instead of falling back to the dev registry, service origins with embedded credentials or a path are rejected, baseline promotion recovers when version 1 exists as a non-baseline row, and the dashboard sends CSP/security headers. 12 new attack/isolation tests (dashboard 84 -> 94, proxy 39 -> 41).

## 0.1.10 - 2027-01-01

- Fix unauthenticated dashboard writes: creating a service (and its API key), minting keys for an existing service, triaging violations (approve promotes the latest schema to the enforced baseline), and test-request were all open to anyone who could reach the public dashboard. Writes now require the `ADMIN_TOKEN` env var, presented as the `x-admin-token` header or exchanged once in the sidebar Admin box for an httpOnly SameSite=Lax cookie carrying only the token hash. Reads stay public for the demo, the waitlist stays public, and gate/ingest keep their own keys. Unset `ADMIN_TOKEN` fails closed: no writes at all. Four new tests cover fail-closed, every mutation route rejecting missing/wrong tokens, header access, and the login cookie; the route tests fail on the old code.

## 0.1.9 - 2026-12-25

- Fix baseline inference learning from error bodies: `getSampleBodies` had no status filter, so non-2xx error bodies (and truncated or bodyless samples) entered the baseline even though drift detection only analyzes complete 2xx responses. Error fields diluted real fields under the required threshold, so removed-field detection could silently never fire, and a mostly-error learning window baselined the error shape itself. The query now takes complete 2xx bodies only, and an endpoint with no usable bodies yet stays in LEARNING instead of storing an empty baseline enforcement can never diff against. Two new tests cover the query filter and the error-only learning window; both fail on the old code.

- Fix unbounded reads truncating at the PostgREST 1000-row cap: services, endpoints, API keys, and schema versions were plain selects, so past 1000 rows the rest silently vanished (the baseline version is the oldest row, so it fell off first). Worst was the CI gate read, which fetched every service's open breaking violations in one capped global query and filtered in memory, so past 1000 open breaking rows system-wide a service's rows could be absent entirely and the gate false-passed. List reads now page with limit/offset under a unique tiebreaker order, and the gate read is scoped server-side to the service's endpoint ids in chunks. Two new tests run against a cap-enforcing fake PostgREST and fail on the old code.

## 0.1.8 - 2026-12-15

- Fix detector missing nullability drift inside arrays: the null check only ran when every observed value was null, so `rows: [{v: null}]` flagged but `rows: [{v: 1}, {v: null}]` and `tags: [1, null]` stayed silent, even though array elements merge into one node and the merged node is marked nullable. All-null array items (`tags: [null]`) were also treated as no information. A null observed on a non-nullable baseline now flags `nullability_changed` in the field and array-items paths whether or not real values sit beside it; a baseline that already had nulls stays quiet. One new test covers the mixed, all-null-items, and already-nullable cases; it fails on the old code.

## 0.1.7 - 2026-12-14

- Fix proxy leaking the ACF service key to the origin: forwarding stripped only `host`, so the plaintext `x-api-key` (the same key that authenticates the gate) arrived in the origin's request headers and any header logs there, and collided with origins that use `x-api-key` for their own auth. The key is now deleted from the forwarded headers after validation; the client's own headers still pass through. One assertion added to the forwarding test, fails on the old code. Needs `npx wrangler deploy` to reach the live Worker.

## 0.1.6 - 2026-12-13

- Fix detector blind spot: a new type inside an array was missed when it was not the first element. Array items merge across elements, so one sample like `tags: [1, "x"]` carries a union items type, but the detector only compared the first observed type and stayed silent; `["x", 1]` flagged correctly. The diff now picks the first observed type the baseline never had, in both the field and array-items paths, so element order no longer decides the verdict. One new test covers both orders for scalar items and for fields inside array-of-objects, plus a same-type control.

## 0.1.5 - 2026-12-12

- Fix drift detection blind spot: a root-array endpoint that switched to an object wrapper (`{data: [...]}`) raised no violation. `diffSchemas` walked properties when either side had them, so against an array baseline every observed field read as added and the root type change was never compared. Both sides must now be objects for the property walk; otherwise the root types are compared and the change reports as a breaking `type_changed` on `(body)`. An empty baseline still stays quiet. One new test covers the wrapper change and the empty baseline.

## 0.1.4 - 2026-12-10

- Fix ingest validation gap: `validateSample` never checked `sampledAt`, so a sample with an unparseable timestamp passed validation and then threw `RangeError: Invalid time value` in the store's date conversion, answered as a 500 instead of a 400. `sampledAt` must now be a finite epoch number or a parseable date string. Two new tests cover the rejection and the accepted forms.

- Fix proxy masking leak: sensitive-field matching was exact, so compound credential names shipped raw into stored samples (access_token, refresh_token, client_secret, new_password, id_token, session_token, secret_key). Credential patterns now match on the trailing word, and secret_key is covered too. An OAuth token response previously stored both tokens verbatim; it now ships fully masked.

## 0.1.2 - 2026-12-08

- Fix flaky proxy sampler tests: the cap test and the per-endpoint test used a raw `Date.now()` base, so a run starting within 3 seconds of a minute boundary rolled into the next minute, lifted the 200/min cap, and failed (300 samples instead of 200). Both tests now anchor to the start of the current minute, same as the other sampler tests.

## 0.1.1 - 2026-12-07

- Fix proxy/dashboard contract mismatch: oversized response bodies were shipped as a string prefix with `bodyTruncated`, which the ingest route rejects (400), so every truncated sample was dropped and never counted toward learning. The proxy now ships truncated samples without a body and keeps the flag, and scalar JSON bodies ship without a body too. The sample itself now lands.
