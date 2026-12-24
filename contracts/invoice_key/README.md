# invoice-key

Shared, 32-byte on-chain identity for a Quittance invoice.

The backend stores invoice ids as UUID text (`uuid.v4()`) and imported backups
can contain other strings. Soroban `Symbol` cannot hold a 36-character UUID,
and the anchor contract previously stored an unbounded `String`. This crate
defines one fixed-width key that every contract and off-chain service uses.

## Derivation

```
key = SHA256(
    u32_be(len(DOMAIN))     || DOMAIN bytes ||
    u32_be(len(network_id)) || network_id UTF-8 ||
    u32_be(len(invoice_id)) || invoice_id UTF-8
)
```

- `DOMAIN` is `Quittance/InvoiceKey/v1`.
- `network_id` is the canonical Stellar network passphrase:
  - testnet: `Test SDF Network ; September 2015`
  - public: `Public Global Stellar Network ; September 2015`
- `invoice_id` is the exact UTF-8 invoice id string.

The length prefixes make field boundaries unambiguous, so `("ab", "c")` and
`("a", "bc")` cannot collide. The network is part of the preimage, so the same
invoice id on testnet and public yields different keys.

### Case sensitivity

No case folding or normalisation is applied. Upper-case and lower-case UUID
text hash to different keys. Callers must use the id exactly as stored. Ids
from imported backups that are not UUIDs are accepted as raw UTF-8.

### Ordering

`InvoiceKey` derives `Ord` over the raw 32 bytes (unsigned byte value, byte 0
first). `settlement_batch_id` sorts keys in this order before hashing.

## Constructors

- `InvoiceKey::derive(network_id, invoice_id)` — pure Rust (`sha2`), no
  `soroban-sdk` dependency.
- `invoice_key_from_env!(&env, network_id, invoice_id)` — Soroban on-chain
  constructor using `env.crypto().sha256`. The macro expands in the caller's
  crate and uses the caller's `soroban-sdk`, so crates pinned to SDK 25 and SDK
  27 both compile against this crate.

Both constructors produce the same bytes.

## TypeScript mirrors and fixture

- Backend: `backend/src/utils/invoice-key.ts`
- Frontend: `frontend/lib/invoiceKey.ts`

All implementations are tested against the shared fixture
`fixtures/invoice_key_vectors.tsv` (tab-separated:
`network_id<TAB>invoice_id<TAB>expected_hex_key`).

## Run tests

```bash
cd contracts/invoice_key
cargo test
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
```
