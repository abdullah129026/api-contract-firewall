# Changelog

## 0.1.5 - 2026-12-12

- Fix drift detection blind spot: a root-array endpoint that switched to an object wrapper (`{data: [...]}`) raised no violation. `diffSchemas` walked properties when either side had them, so against an array baseline every observed field read as added and the root type change was never compared. Both sides must now be objects for the property walk; otherwise the root types are compared and the change reports as a breaking `type_changed` on `(body)`. An empty baseline still stays quiet. One new test covers the wrapper change and the empty baseline.

## 0.1.4 - 2026-12-10

- Fix ingest validation gap: `validateSample` never checked `sampledAt`, so a sample with an unparseable timestamp passed validation and then threw `RangeError: Invalid time value` in the store's date conversion, answered as a 500 instead of a 400. `sampledAt` must now be a finite epoch number or a parseable date string. Two new tests cover the rejection and the accepted forms.

- Fix proxy masking leak: sensitive-field matching was exact, so compound credential names shipped raw into stored samples (access_token, refresh_token, client_secret, new_password, id_token, session_token, secret_key). Credential patterns now match on the trailing word, and secret_key is covered too. An OAuth token response previously stored both tokens verbatim; it now ships fully masked.

## 0.1.2 - 2026-12-08

- Fix flaky proxy sampler tests: the cap test and the per-endpoint test used a raw `Date.now()` base, so a run starting within 3 seconds of a minute boundary rolled into the next minute, lifted the 200/min cap, and failed (300 samples instead of 200). Both tests now anchor to the start of the current minute, same as the other sampler tests.

## 0.1.1 - 2026-12-07

- Fix proxy/dashboard contract mismatch: oversized response bodies were shipped as a string prefix with `bodyTruncated`, which the ingest route rejects (400), so every truncated sample was dropped and never counted toward learning. The proxy now ships truncated samples without a body and keeps the flag, and scalar JSON bodies ship without a body too. The sample itself now lands.
