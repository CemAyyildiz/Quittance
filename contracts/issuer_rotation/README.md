# issuer-rotation

A standalone Soroban contract that lets an invoice issuer transfer issuer rights
to one new address exactly once. It stores the issuer per 32-byte invoice key
(from `contracts/invoice_key`), requires authorization from the current issuer,
and prevents repeat rotations. Storage uses the versioned `IssuerV2` and
`RotatedV2` keys; the legacy `Issuer(Symbol)` and `Rotated(Symbol)` variants
stay in the enum so old Symbol-keyed entries cannot collide with v2 entries.

## API

- `initialize(invoice_key: BytesN<32>, issuer: Address) -> Result<(), Error>`
  binds an invoice key to its initial issuer after requiring that issuer's
  authorization. An invoice can only be initialized once.
- `rotate_issuer(invoice_key: BytesN<32>, current: Address, new_issuer: Address)
  -> Result<(), Error>` transfers the issuer after verifying authorization and
  stored ownership. The invoice can only be rotated once.
- `issuer(invoice_key: BytesN<32>) -> Option<Address>` returns the current
  issuer, or `None` if the invoice has not been initialized.

## Build and test

```sh
cargo test --manifest-path contracts/issuer_rotation/Cargo.toml
cargo clippy --manifest-path contracts/issuer_rotation/Cargo.toml --all-targets -- -D warnings
```

The crate is independent of the root Cargo workspace and is not connected to
the application or other contracts.