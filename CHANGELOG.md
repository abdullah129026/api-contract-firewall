# Changelog

## 0.1.1 - 2026-12-07

- Fix proxy/dashboard contract mismatch: oversized response bodies were shipped as a string prefix with `bodyTruncated`, which the ingest route rejects (400), so every truncated sample was dropped and never counted toward learning. The proxy now ships truncated samples without a body and keeps the flag, and scalar JSON bodies ship without a body too. The sample itself now lands.
