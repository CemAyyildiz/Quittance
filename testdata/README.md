# Shared cross-language test vectors

`shared-vectors.json` holds the boundary cases used by the Rust, backend, and
frontend suites. Amounts and stroop totals are strings so JSON parsing cannot
round 64-bit values. Memo vectors record byte-length validity separately from
the Rust contract's printable-ASCII policy; that distinction is intentional.
Zero is a valid conversion boundary in Rust and backend math, while the
frontend payment conversion helper intentionally rejects non-positive amounts.
Receipt vectors use valid Stellar account addresses and cover absent, present,
and present-but-empty optional fields. The receipt generator uses a fixed
pseudo-random seed so it exercises varied inputs while producing stable,
reviewable output.

To add or update vectors, change the Rust generator in
`contracts/quittance_receipt_hash/examples/generate_shared_vectors.rs`, run it
from the repository root, and commit its output together with any relevant
boundary tests. CI regenerates the file and fails if the committed output
drifts.
