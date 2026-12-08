# Changelog

## 0.1.2 - 2026-12-08

- Fix flaky proxy sampler tests: the cap test and the per-endpoint test used a raw `Date.now()` base, so a run starting within 3 seconds of a minute boundary rolled into the next minute, lifted the 200/min cap, and failed (300 samples instead of 200). Both tests now anchor to the start of the current minute, same as the other sampler tests.

## 0.1.1 - 2026-12-07

- Fix proxy/dashboard contract mismatch: oversized response bodies were shipped as a string prefix with `bodyTruncated`, which the ingest route rejects (400), so every truncated sample was dropped and never counted toward learning. The proxy now ships truncated samples without a body and keeps the flag, and scalar JSON bodies ship without a body too. The sample itself now lands.
