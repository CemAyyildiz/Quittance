//! On-chain anchor record for a paid Quittance receipt.
//!
//! The hash module computes a canonical digest for a receipt; this module is
//! the write-side of the same crate: it exposes [`QuittanceAnchor`], the
//! Soroban contract entry a wallet calls to store the invoice id and digest on
//! chain. Reusing the crate keeps the digest and the anchor on the same wire
//! format — no second crate and no second hashing implementation.
//!
//! The contract entry points are:
//!
//! ```text
//! anchor(env, seller: Address, invoice_id: String, digest: Bytes) -> Result<(), AnchorError>
//! get_anchor(env, seller: Address, invoice_id: String) -> Option<ReceiptAnchor>
//! extend_anchor_ttl(env, seller: Address, invoice_id: String) -> Result<(), AnchorError>
//! anchor_count(env, seller: Address) -> u32
//! ```
//!
//! The seller's address must authorize the `anchor` host-function call; the
//! server never holds a signing key. The digest is the canonical 32-byte
//! receipt hash the backend recomputed and checked against the confirmed
//! payment before the wallet was asked to sign. `get_anchor` and
//! `anchor_count` are reads and need no authorization. `extend_anchor_ttl`
//! needs no authorization either: anyone can pay to keep a known entry alive.
//!
//! # Storage layout
//!
//! * **Keyed by `(seller, invoice_id)`.** Each seller has its own namespace:
//!   [`DataKey::Anchor`] carries the seller address as well as the invoice id.
//!   An earlier version keyed records by invoice id only, which let any
//!   address anchor someone else's invoice id first and permanently block the
//!   real seller (front-running / griefing). With the seller in the key a
//!   write can only ever occupy the caller's own slot.
//! * **One persistent entry per record.** Records live in *persistent*
//!   storage, not instance storage. Instance storage is a single ledger entry
//!   that is loaded on every invocation, so keeping every anchor there made
//!   each call more expensive as the contract was used and would eventually
//!   hit the entry size limit. Each persistent entry has its own TTL, which is
//!   extended to [`TTL_EXTEND_TO`] on write and by [`QuittanceAnchor::extend_anchor_ttl`].
//!   Reads never write: `get_anchor` and `anchor_count` perform no TTL
//!   extension.
//! * **Per-seller counter.** A successful write also increments
//!   [`DataKey::AnchorCount`] for the seller in persistent storage, read by
//!   `anchor_count`.
//! * **Instance holds only configuration.** The contract instance no longer
//!   holds anchors; it is bumped by writes and by `extend_anchor_ttl` so the
//!   contract itself stays live while it is used.
//!
//! Each `(seller, invoice_id)` pair can be anchored once. The stored
//! [`ReceiptAnchor`] records the seller, the invoice id, the digest, and the
//! ledger sequence and timestamp of the anchoring write. The value never
//! changes after the first successful write.
//!
//! An entry whose TTL lapses is *archived*, not deleted. While archived it
//! cannot be read or overwritten from a contract call; it has to be restored
//! with a `RestoreFootprint` operation first (or automatically by a
//! simulated transaction under Protocol 23). See the crate README.
//!
//! # Events
//!
//! `anchor` publishes [`AnchoredEvent`] (`anchored`) and `extend_anchor_ttl`
//! publishes [`AnchorTtlExtendedEvent`] (`anchor_ttl_extended`). Both use the
//! topic layout `(event name, seller, invoice_id)`.

use alloc::string::String as StdString;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, Bytes, BytesN, Env, IntoVal,
    String, Symbol, Val, Vec,
};

/// Fixed byte length of the canonical SHA-256 digest.
pub const DIGEST_LEN: usize = 32;

/// Maximum byte length accepted for an invoice id.
///
/// Quittance invoice ids are 36-byte UUIDs. Bounding the id keeps the
/// `(seller, invoice_id)` storage key inside the network's contract-data key
/// limit and rejects oversized input with [`AnchorError::InvalidInvoiceId`]
/// instead of a resource-limit failure.
pub const MAX_INVOICE_ID_LEN: usize = 128;

/// Remaining-TTL threshold (in ledgers) below which a stored anchor is bumped.
///
/// Same 30/90 day convention as the other Quittance contracts: the entry is
/// extended whenever it is within ~30 days of archiving, out to ~90 days
/// (17 280 ledgers ≈ one day at 5 s per ledger).
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
/// TTL (in ledgers) a stored anchor is extended to on write or extension.
pub const TTL_EXTEND_TO: u32 = 90 * 17_280;

/// Event name emitted by a successful `anchor` call.
pub const ANCHORED_EVENT: &str = "anchored";
/// Event name emitted by a successful `extend_anchor_ttl` call.
pub const ANCHOR_TTL_EXTENDED_EVENT: &str = "anchor_ttl_extended";

/// Errors returned when an anchor is written or extended.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AnchorError {
    /// The invoice is not in the PAID state yet (checked by the caller before
    /// signing; the contract cannot see off-chain invoice state).
    InvoiceNotPaid = 1,
    /// This seller already anchored this invoice id; anchors are one-shot.
    AlreadyAnchored = 2,
    /// The submitted digest is not the canonical digest of the invoice
    /// (checked by the caller before signing).
    DigestMismatch = 3,
    /// The digest is not 32 bytes of hexadecimal.
    InvalidDigest = 4,
    /// The invoice id is empty or longer than [`MAX_INVOICE_ID_LEN`] bytes.
    InvalidInvoiceId = 5,
    /// No anchor exists for this `(seller, invoice_id)` pair.
    AnchorNotFound = 6,
}

impl core::fmt::Display for AnchorError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let message = match self {
            AnchorError::InvoiceNotPaid => "invoice is not paid",
            AnchorError::AlreadyAnchored => "invoice already has an anchor",
            AnchorError::DigestMismatch => "digest does not match the invoice",
            AnchorError::InvalidDigest => "digest must be 32 bytes of hex",
            AnchorError::InvalidInvoiceId => "invoice id must be between 1 and 128 bytes",
            AnchorError::AnchorNotFound => "anchor not found",
        };
        f.write_str(message)
    }
}

/// The immutable record written on chain.
///
/// Added in the seller-bound storage change: `seller` is also part of the
/// storage key and `anchored_ledger` / `anchored_at` record when the anchor
/// was written. `anchored_ledger` is the ledger sequence and `anchored_at` is
/// the host-ledger timestamp in seconds.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReceiptAnchor {
    /// Quittance invoice UUID the proof belongs to.
    pub invoice_id: String,
    /// Seller address that wrote the anchor and owns this storage slot.
    pub seller: Address,
    /// Canonical 32-byte receipt digest.
    pub digest: BytesN<32>,
    /// Ledger sequence at which the anchor was written.
    pub anchored_ledger: u32,
    /// Ledger timestamp (seconds) at which the anchor was written.
    pub anchored_at: u64,
}

impl ReceiptAnchor {
    /// Build an anchor from its fields and a lowercase/uppercase hex digest.
    ///
    /// The invoice id is not validated here; use [`QuittanceAnchor::anchor`]
    /// for the contract validation rules.
    pub fn new(
        env: &Env,
        seller: Address,
        invoice_id: &str,
        digest_hex: &str,
        anchored_ledger: u32,
        anchored_at: u64,
    ) -> Result<Self, AnchorError> {
        let raw = hex::decode(digest_hex).map_err(|_| AnchorError::InvalidDigest)?;
        if raw.len() != DIGEST_LEN {
            return Err(AnchorError::InvalidDigest);
        }
        let mut digest = [0u8; DIGEST_LEN];
        digest.copy_from_slice(&raw);
        Ok(Self {
            invoice_id: String::from_str(env, invoice_id),
            seller,
            digest: BytesN::from_array(env, &digest),
            anchored_ledger,
            anchored_at,
        })
    }

    /// Lowercase hex representation of the anchored digest.
    pub fn digest_hex(&self) -> StdString {
        hex::encode(self.digest.to_array())
    }
}

/// Typed payload of the `anchored` contract event.
///
/// Topics: `(Symbol("anchored"), seller, invoice_id)`.
/// Data: `(digest: BytesN<32>, ledger: u32)`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnchoredEvent {
    /// Seller that wrote the anchor.
    pub seller: Address,
    /// Invoice id that was anchored.
    pub invoice_id: String,
    /// Canonical 32-byte receipt digest.
    pub digest: BytesN<32>,
    /// Ledger sequence of the anchoring call.
    pub ledger: u32,
}

impl AnchoredEvent {
    /// Build the canonical topic vector for this event.
    pub fn topics(&self, env: &Env) -> Vec<Val> {
        Vec::from_array(
            env,
            [
                Symbol::new(env, ANCHORED_EVENT).into_val(env),
                self.seller.clone().into_val(env),
                self.invoice_id.clone().into_val(env),
            ],
        )
    }

    /// Build the canonical data payload for this event.
    pub fn data(&self, env: &Env) -> Val {
        (self.digest.clone(), self.ledger).into_val(env)
    }

    /// Publish this event from the contract.
    #[allow(deprecated)]
    pub fn publish(&self, env: &Env) {
        env.events().publish(self.topics(env), self.data(env));
    }
}

/// Typed payload of the `anchor_ttl_extended` contract event.
///
/// Topics: `(Symbol("anchor_ttl_extended"), seller, invoice_id)`.
/// Data: `(extended_to: u32, ledger: u32)`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnchorTtlExtendedEvent {
    /// Seller that owns the extended anchor.
    pub seller: Address,
    /// Invoice id of the extended anchor.
    pub invoice_id: String,
    /// TTL in ledgers the anchor was extended to.
    pub extended_to: u32,
    /// Ledger sequence of the extension call.
    pub ledger: u32,
}

impl AnchorTtlExtendedEvent {
    /// Build the canonical topic vector for this event.
    pub fn topics(&self, env: &Env) -> Vec<Val> {
        Vec::from_array(
            env,
            [
                Symbol::new(env, ANCHOR_TTL_EXTENDED_EVENT).into_val(env),
                self.seller.clone().into_val(env),
                self.invoice_id.clone().into_val(env),
            ],
        )
    }

    /// Build the canonical data payload for this event.
    pub fn data(&self, env: &Env) -> Val {
        (self.extended_to, self.ledger).into_val(env)
    }

    /// Publish this event from the contract.
    #[allow(deprecated)]
    pub fn publish(&self, env: &Env) {
        env.events().publish(self.topics(env), self.data(env));
    }
}

/// Storage keys used by the anchor contract.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DataKey {
    /// One anchor per `(seller, invoice_id)` pair, in persistent storage.
    ///
    /// The seller is part of the key so one seller can never occupy (and so
    /// block) another seller's slot for the same invoice id.
    Anchor(Address, String),
    /// Number of anchors written by a seller, in persistent storage.
    AnchorCount(Address),
}

impl DataKey {
    /// Storage key of the anchor for `invoice_id` written by `seller`.
    ///
    /// Public so tests and off-chain tooling (e.g. building a
    /// `RestoreFootprint` for an archived anchor) can derive the ledger key.
    pub fn anchor(seller: &Address, invoice_id: &String) -> Self {
        DataKey::Anchor(seller.clone(), invoice_id.clone())
    }

    /// Storage key of the per-seller anchor counter for `seller`.
    pub fn anchor_count(seller: &Address) -> Self {
        DataKey::AnchorCount(seller.clone())
    }
}

/// Reject an empty invoice id or one longer than [`MAX_INVOICE_ID_LEN`] bytes.
fn validate_invoice_id(invoice_id: &String) -> Result<(), AnchorError> {
    let len = invoice_id.len() as usize;
    if len == 0 || len > MAX_INVOICE_ID_LEN {
        return Err(AnchorError::InvalidInvoiceId);
    }
    Ok(())
}

/// Write-once on-chain anchor for paid Quittance invoices.
#[contract]
pub struct QuittanceAnchor;

#[contractimpl]
impl QuittanceAnchor {
    /// Store the canonical digest for `invoice_id`, authorized by `seller`.
    ///
    /// The call persists [`ReceiptAnchor`] in persistent storage under
    /// `(seller, invoice_id)`, increments the seller's persistent anchor
    /// counter, extends the TTL of the new entries and of the contract
    /// instance, and publishes an [`AnchoredEvent`].
    ///
    /// A second anchor by the same seller for the same invoice is rejected
    /// with [`AnchorError::AlreadyAnchored`] and leaves the first record
    /// untouched; a digest that is not exactly [`DIGEST_LEN`] bytes is
    /// rejected with [`AnchorError::InvalidDigest`]; an empty id or one longer
    /// than [`MAX_INVOICE_ID_LEN`] bytes is rejected with
    /// [`AnchorError::InvalidInvoiceId`]. A rejected call writes nothing and
    /// emits no event. Another seller anchoring the same invoice id does not
    /// affect this seller's slot.
    pub fn anchor(
        env: Env,
        seller: Address,
        invoice_id: String,
        digest: Bytes,
    ) -> Result<(), AnchorError> {
        seller.require_auth();
        validate_invoice_id(&invoice_id)?;

        let key = DataKey::anchor(&seller, &invoice_id);
        let storage = env.storage().persistent();
        if storage.has(&key) {
            return Err(AnchorError::AlreadyAnchored);
        }
        if digest.len() as usize != DIGEST_LEN {
            return Err(AnchorError::InvalidDigest);
        }

        let mut raw = [0u8; DIGEST_LEN];
        digest.copy_into_slice(&mut raw);
        let anchored_ledger = env.ledger().sequence();
        let anchored_at = env.ledger().timestamp();
        let record_digest = BytesN::from_array(&env, &raw);
        let record = ReceiptAnchor {
            invoice_id: invoice_id.clone(),
            seller: seller.clone(),
            digest: record_digest.clone(),
            anchored_ledger,
            anchored_at,
        };

        storage.set(&key, &record);
        // A freshly created persistent entry starts at the network's minimum
        // TTL; extend it right away so the anchor outlives that minimum.
        storage.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        // Per-seller counter, also persistent with its own TTL.
        let count_key = DataKey::anchor_count(&seller);
        let count: u32 = storage.get(&count_key).unwrap_or(0);
        storage.set(&count_key, &count.saturating_add(1));
        storage.extend_ttl(&count_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        bump_instance(&env);

        AnchoredEvent {
            seller,
            invoice_id,
            digest: record_digest,
            ledger: anchored_ledger,
        }
        .publish(&env);

        Ok(())
    }

    /// Return the anchor `seller` recorded for `invoice_id`, or `None` when
    /// that seller has not anchored the invoice.
    ///
    /// Read-only: needs no authorization, performs no TTL extension and writes
    /// no storage. Use [`QuittanceAnchor::extend_anchor_ttl`] to keep an entry
    /// alive.
    pub fn get_anchor(env: Env, seller: Address, invoice_id: String) -> Option<ReceiptAnchor> {
        // Invalid ids can never have been written; return `None` before
        // building a key that could exceed the ledger-key size limit.
        validate_invoice_id(&invoice_id).ok()?;
        let key = DataKey::anchor(&seller, &invoice_id);
        env.storage().persistent().get(&key)
    }

    /// Extend the TTL of an existing anchor and of the contract instance.
    ///
    /// Needs no authorization: anyone can pay to keep an entry alive. Returns
    /// [`AnchorError::AnchorNotFound`] when the `(seller, invoice_id)` entry
    /// does not exist; an empty or oversized invoice id returns
    /// [`AnchorError::InvalidInvoiceId`]. On success the anchor entry is
    /// extended to [`TTL_EXTEND_TO`], the instance is bumped, and an
    /// [`AnchorTtlExtendedEvent`] is published.
    pub fn extend_anchor_ttl(
        env: Env,
        seller: Address,
        invoice_id: String,
    ) -> Result<(), AnchorError> {
        validate_invoice_id(&invoice_id)?;
        let key = DataKey::anchor(&seller, &invoice_id);
        let storage = env.storage().persistent();
        if !storage.has(&key) {
            return Err(AnchorError::AnchorNotFound);
        }

        storage.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump_instance(&env);

        AnchorTtlExtendedEvent {
            seller,
            invoice_id,
            extended_to: TTL_EXTEND_TO,
            ledger: env.ledger().sequence(),
        }
        .publish(&env);

        Ok(())
    }

    /// Number of anchors `seller` has written.
    ///
    /// Read-only: performs no TTL extension and writes no storage.
    pub fn anchor_count(env: Env, seller: Address) -> u32 {
        let key = DataKey::anchor_count(&seller);
        env.storage().persistent().get(&key).unwrap_or(0)
    }
}

/// Keep the contract instance (and its code) alive while the contract is in
/// use. The instance no longer holds any anchors, so this bump is a fixed,
/// small cost; without it the instance would archive after the network's
/// minimum TTL and every call would fail until it was restored.
fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{compute_hex, Asset, DomainSeparator, ReceiptFieldsBuilder};
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
    use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};
    use soroban_sdk::xdr::ContractEventBody;
    use soroban_sdk::{Bytes, Env, String, TryFromVal};

    const DIGEST: &str = "45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31";
    const INVOICE_ID: &str = "11111111-1111-1111-1111-111111111111";
    const LEDGER_SEQ: u32 = 12_345;
    const LEDGER_TIME: u64 = 1_700_000_000;

    fn setup(env: &Env) -> (QuittanceAnchorClient<'_>, Address, String, Address) {
        env.mock_all_auths();
        let contract_id = env.register(QuittanceAnchor, ());
        let client = QuittanceAnchorClient::new(env, &contract_id);
        (
            client,
            Address::generate(env),
            String::from_str(env, INVOICE_ID),
            contract_id,
        )
    }

    fn digest_bytes(env: &Env) -> Bytes {
        Bytes::from_array(env, &[0xab; DIGEST_LEN])
    }

    fn advance(env: &Env, ledgers: u32) {
        env.ledger().with_mut(|l| l.sequence_number += ledgers);
    }

    fn entry_ttl(env: &Env, contract_id: &Address, seller: &Address, invoice_id: &String) -> u32 {
        env.as_contract(contract_id, || {
            env.storage()
                .persistent()
                .get_ttl(&DataKey::anchor(seller, invoice_id))
        })
    }

    fn instance_ttl(env: &Env, contract_id: &Address) -> u32 {
        env.as_contract(contract_id, || env.storage().instance().get_ttl())
    }

    /// Decode every emitted contract event into SDK `(topics, data)` values.
    fn emitted_events(env: &Env) -> std::vec::Vec<(Vec<Val>, Val)> {
        let all = env.events().all();
        all.events()
            .iter()
            .map(|event| {
                let ContractEventBody::V0(v0) = &event.body;
                let mut topics = Vec::new(env);
                for topic in v0.topics.iter() {
                    topics.push_back(Val::try_from_val(env, topic).unwrap());
                }
                let data = Val::try_from_val(env, &v0.data).unwrap();
                (topics, data)
            })
            .collect()
    }

    #[test]
    fn anchors_a_paid_invoice_with_the_canonical_digest() {
        let env = Env::default();
        env.ledger().with_mut(|l| {
            l.sequence_number = LEDGER_SEQ;
            l.timestamp = LEDGER_TIME;
        });
        let (client, seller, invoice_id, _) = setup(&env);
        let digest = digest_bytes(&env);

        client.anchor(&seller, &invoice_id, &digest);

        let record = client
            .get_anchor(&seller, &invoice_id)
            .expect("anchor must persist");
        assert_eq!(record.invoice_id, invoice_id);
        assert_eq!(record.seller, seller);
        assert_eq!(record.digest, BytesN::from_array(&env, &[0xab; DIGEST_LEN]));
        assert_eq!(record.anchored_ledger, LEDGER_SEQ);
        assert_eq!(record.anchored_at, LEDGER_TIME);
    }

    #[test]
    fn writes_the_record_to_persistent_storage_not_instance() {
        let env = Env::default();
        let (client, seller, invoice_id, contract_id) = setup(&env);
        let digest = digest_bytes(&env);

        client.anchor(&seller, &invoice_id, &digest);

        env.as_contract(&contract_id, || {
            let key = DataKey::anchor(&seller, &invoice_id);
            let stored: Option<ReceiptAnchor> = env.storage().persistent().get(&key);
            let stored = stored.expect("anchor must be in persistent storage");
            assert_eq!(stored.invoice_id, invoice_id);
            assert!(
                !env.storage().instance().has(&key),
                "anchors must not grow instance storage"
            );
            let count_key = DataKey::anchor_count(&seller);
            let count: u32 = env.storage().persistent().get(&count_key).unwrap();
            assert_eq!(count, 1);
            assert!(!env.storage().instance().has(&count_key));
        });
    }

    #[test]
    fn another_seller_cannot_block_an_invoice_id() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);
        let attacker = Address::generate(&env);
        let junk = Bytes::from_array(&env, &[0x00; DIGEST_LEN]);

        // The attacker anchors the victim's invoice id first...
        client.anchor(&attacker, &invoice_id, &junk);
        // ...and the real seller can still anchor it in their own slot.
        client.anchor(&seller, &invoice_id, &digest_bytes(&env));

        assert_eq!(
            client.get_anchor(&seller, &invoice_id).unwrap().digest,
            BytesN::from_array(&env, &[0xab; DIGEST_LEN])
        );
        assert_eq!(
            client.get_anchor(&attacker, &invoice_id).unwrap().digest,
            BytesN::from_array(&env, &[0x00; DIGEST_LEN])
        );
        assert_eq!(client.anchor_count(&seller), 1);
        assert_eq!(client.anchor_count(&attacker), 1);
    }

    #[test]
    fn refuses_a_second_anchor_for_the_same_invoice() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);
        let digest = digest_bytes(&env);

        client.anchor(&seller, &invoice_id, &digest);

        assert_eq!(
            client
                .try_anchor(&seller, &invoice_id, &digest)
                .unwrap_err()
                .unwrap(),
            AnchorError::AlreadyAnchored
        );
        assert!(client.get_anchor(&seller, &invoice_id).is_some());
        assert_eq!(client.anchor_count(&seller), 1);
    }

    #[test]
    fn refuses_a_digest_that_is_not_32_bytes() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);
        let short = Bytes::from_array(&env, &[0xab; DIGEST_LEN - 1]);

        assert_eq!(
            client
                .try_anchor(&seller, &invoice_id, &short)
                .unwrap_err()
                .unwrap(),
            AnchorError::InvalidDigest
        );
        assert_eq!(client.get_anchor(&seller, &invoice_id), None);
        assert_eq!(client.anchor_count(&seller), 0);
    }

    #[test]
    fn rejects_empty_and_oversized_invoice_ids_without_writing() {
        let env = Env::default();
        let (client, seller, _, _) = setup(&env);
        let digest = digest_bytes(&env);
        let empty = String::from_str(&env, "");
        let max = String::from_str(&env, &"x".repeat(MAX_INVOICE_ID_LEN));
        let too_long = String::from_str(&env, &"x".repeat(256));

        assert_eq!(
            client
                .try_anchor(&seller, &empty, &digest)
                .unwrap_err()
                .unwrap(),
            AnchorError::InvalidInvoiceId
        );
        assert_eq!(
            client
                .try_anchor(&seller, &too_long, &digest)
                .unwrap_err()
                .unwrap(),
            AnchorError::InvalidInvoiceId
        );
        // A 256-byte id is rejected with the error variant, not a resource limit.
        assert_eq!(client.anchor_count(&seller), 0);
        assert_eq!(client.get_anchor(&seller, &empty), None);
        assert_eq!(client.get_anchor(&seller, &too_long), None);

        // The maximum accepted length is stored normally.
        client.anchor(&seller, &max, &digest);
        assert!(client.get_anchor(&seller, &max).is_some());
    }

    #[test]
    fn preserves_error_discriminants() {
        assert_eq!(AnchorError::InvoiceNotPaid as u32, 1);
        assert_eq!(AnchorError::AlreadyAnchored as u32, 2);
        assert_eq!(AnchorError::DigestMismatch as u32, 3);
        assert_eq!(AnchorError::InvalidDigest as u32, 4);
        assert_eq!(AnchorError::InvalidInvoiceId as u32, 5);
        assert_eq!(AnchorError::AnchorNotFound as u32, 6);
    }

    #[test]
    fn write_extends_entry_and_instance_ttl() {
        let env = Env::default();
        let (client, seller, invoice_id, contract_id) = setup(&env);

        client.anchor(&seller, &invoice_id, &digest_bytes(&env));

        assert!(entry_ttl(&env, &contract_id, &seller, &invoice_id) >= TTL_EXTEND_TO);
        assert!(instance_ttl(&env, &contract_id) >= TTL_EXTEND_TO);
    }

    #[test]
    fn get_anchor_leaves_ttl_unchanged() {
        let env = Env::default();
        let (client, seller, invoice_id, contract_id) = setup(&env);
        client.anchor(&seller, &invoice_id, &digest_bytes(&env));

        // Advance until well below the extension threshold.
        advance(&env, TTL_EXTEND_TO - TTL_THRESHOLD + 1);
        let before = entry_ttl(&env, &contract_id, &seller, &invoice_id);
        let instance_before = instance_ttl(&env, &contract_id);
        assert!(before < TTL_THRESHOLD);

        assert!(client.get_anchor(&seller, &invoice_id).is_some());

        assert_eq!(
            entry_ttl(&env, &contract_id, &seller, &invoice_id),
            before,
            "get_anchor must not extend the entry TTL"
        );
        assert_eq!(
            instance_ttl(&env, &contract_id),
            instance_before,
            "get_anchor must not bump the instance"
        );
    }

    #[test]
    fn extend_anchor_ttl_extends_entry_and_instance_without_auth() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(QuittanceAnchor, ());
        let client = QuittanceAnchorClient::new(&env, &contract_id);
        let seller = Address::generate(&env);
        let invoice_id = String::from_str(&env, INVOICE_ID);
        let digest = digest_bytes(&env);
        client.anchor(&seller, &invoice_id, &digest);

        advance(&env, TTL_EXTEND_TO - TTL_THRESHOLD + 1);
        assert!(entry_ttl(&env, &contract_id, &seller, &invoice_id) < TTL_THRESHOLD);

        // Any caller may pay to extend; no authorization is required.
        client.extend_anchor_ttl(&seller, &invoice_id);

        assert_eq!(
            entry_ttl(&env, &contract_id, &seller, &invoice_id),
            TTL_EXTEND_TO
        );
        assert!(instance_ttl(&env, &contract_id) >= TTL_EXTEND_TO);
    }

    #[test]
    fn extend_anchor_ttl_rejects_a_missing_anchor() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);

        assert_eq!(
            client
                .try_extend_anchor_ttl(&seller, &invoice_id)
                .unwrap_err()
                .unwrap(),
            AnchorError::AnchorNotFound
        );
    }

    #[test]
    fn publishes_the_anchored_event_with_exact_topics_and_data() {
        let env = Env::default();
        env.ledger().with_mut(|l| {
            l.sequence_number = LEDGER_SEQ;
            l.timestamp = LEDGER_TIME;
        });
        let (client, seller, invoice_id, _contract_id) = setup(&env);
        let digest = BytesN::from_array(&env, &[0xab; DIGEST_LEN]);

        client.anchor(
            &seller,
            &invoice_id,
            &Bytes::from_array(&env, &[0xab; DIGEST_LEN]),
        );

        let events = emitted_events(&env);
        assert_eq!(events.len(), 1);
        let (topics, data) = &events[0];
        assert_eq!(topics.len(), 3);
        let name: Symbol = topics.get(0).unwrap().into_val(&env);
        let event_seller: Address = topics.get(1).unwrap().into_val(&env);
        let event_invoice: String = topics.get(2).unwrap().into_val(&env);
        let (event_digest, event_ledger): (BytesN<32>, u32) = data.into_val(&env);

        assert_eq!(name, Symbol::new(&env, ANCHORED_EVENT));
        assert_eq!(event_seller, seller);
        assert_eq!(event_invoice, invoice_id);
        assert_eq!(event_digest, digest);
        assert_eq!(event_ledger, LEDGER_SEQ);
    }

    #[test]
    fn publishes_the_ttl_extended_event_with_exact_topics_and_data() {
        let env = Env::default();
        let (client, seller, invoice_id, _contract_id) = setup(&env);
        client.anchor(&seller, &invoice_id, &digest_bytes(&env));
        env.ledger().with_mut(|l| l.sequence_number = 99);

        client.extend_anchor_ttl(&seller, &invoice_id);

        // `all()` contains the event of the latest top-level invocation only.
        let events = emitted_events(&env);
        assert_eq!(events.len(), 1);
        let (topics, data) = &events[0];
        assert_eq!(topics.len(), 3);
        let name: Symbol = topics.get(0).unwrap().into_val(&env);
        let event_seller: Address = topics.get(1).unwrap().into_val(&env);
        let event_invoice: String = topics.get(2).unwrap().into_val(&env);
        let (extended_to, ledger): (u32, u32) = data.into_val(&env);

        assert_eq!(name, Symbol::new(&env, ANCHOR_TTL_EXTENDED_EVENT));
        assert_eq!(event_seller, seller);
        assert_eq!(event_invoice, invoice_id);
        assert_eq!(extended_to, TTL_EXTEND_TO);
        assert_eq!(ledger, 99);
    }

    #[test]
    fn seller_must_authorize_the_anchor() {
        let env = Env::default();
        let contract_id = env.register(QuittanceAnchor, ());
        let client = QuittanceAnchorClient::new(&env, &contract_id);
        let seller = Address::generate(&env);
        let invoice_id = String::from_str(&env, INVOICE_ID);

        // No `mock_all_auths`: the seller's authorization is required.
        assert!(client
            .try_anchor(&seller, &invoice_id, &digest_bytes(&env))
            .is_err());
        assert_eq!(client.get_anchor(&seller, &invoice_id), None);
    }

    #[test]
    fn counts_anchors_per_seller() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);
        let other = Address::generate(&env);

        assert_eq!(client.anchor_count(&seller), 0);
        client.anchor(&seller, &invoice_id, &digest_bytes(&env));
        client.anchor(
            &seller,
            &String::from_str(&env, "inv-2"),
            &digest_bytes(&env),
        );
        client.anchor(&other, &invoice_id, &digest_bytes(&env));

        assert_eq!(client.anchor_count(&seller), 2);
        assert_eq!(client.anchor_count(&other), 1);
    }

    #[test]
    fn accepts_a_digest_produced_by_the_hash_module() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);

        let fields = ReceiptFieldsBuilder::default()
            .network_passphrase("Test SDF Network ; September 2015")
            .tx_hash([0xab; 32])
            .ledger(12_345)
            .seller("SellerA")
            .payer("PayerA")
            .amount_stroops(100_000_000)
            .asset(Asset::native())
            .invoice_id(INVOICE_ID)
            .build()
            .unwrap();
        let digest = compute_hex(&DomainSeparator::quittance_v1(), &fields);

        client.anchor(
            &seller,
            &invoice_id,
            &Bytes::from_slice(&env, &hex::decode(&digest).unwrap()),
        );

        assert_eq!(
            client
                .get_anchor(&seller, &invoice_id)
                .unwrap()
                .digest_hex(),
            digest
        );
    }

    #[test]
    fn receipt_anchor_parses_and_re_encodes_hex() {
        let env = Env::default();
        env.mock_all_auths();
        let seller = Address::generate(&env);
        let record = ReceiptAnchor::new(&env, seller.clone(), INVOICE_ID, DIGEST, 7, 8).unwrap();
        assert_eq!(record.digest_hex(), DIGEST);
        assert_eq!(record.seller, seller);
        assert_eq!(record.anchored_ledger, 7);
        assert_eq!(record.anchored_at, 8);
        assert!(ReceiptAnchor::new(&env, seller, INVOICE_ID, "abcd", 0, 0).is_err());
    }
}
