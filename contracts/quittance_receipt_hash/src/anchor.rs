//! On-chain anchor records for paid Quittance receipts.
//!
//! The hash module computes a canonical digest for a receipt; this module is
//! the write side of the same crate. It exposes the [`QuittanceAnchor`]
//! Soroban contract: an administrator-controlled, pausable, policy-aware
//! store for receipt digests, receipt-field anchors, Merkle batch roots and
//! upgrade/migration state.
//!
//! Entry points:
//!
//! ```text
//! anchor(env, seller, invoice_id, digest)
//! anchor_receipt(env, seller, fields, expected_digest)
//! anchor_batch(env, seller, root, leaf_count)
//! verify_inclusion(env, seller, root, leaf, proof, index)
//! get_anchor(env, seller, invoice_id)
//! get_legacy_anchor(env, invoice_id)
//! config(env)
//! version(env)
//! pause(env) / unpause(env)
//! set_policy(env, policy)
//! propose_admin(env, new) / accept_admin(env) / cancel_admin_proposal(env)
//! upgrade(env, new_wasm_hash) / record_wasm_hash(env, wasm_hash)
//! migrate(env, limit, mappings)
//! ```
//!
//! # Storage layout
//!
//! * Anchors are persistent entries keyed by `(seller, invoice_id)`
//!   ([`DataKey::Anchor`]). The seller is part of the key so one address
//!   cannot occupy another seller's slot.
//! * Batches are persistent, write-once entries keyed by `(seller, root)`
//!   ([`DataKey::Batch`]).
//! * Migration plan entries are persistent ([`DataKey::MigrationEntry`]);
//!   the cursor and count live in instance storage so the instance stays
//!   small.
//! * Administration and schema state are instance entries under short
//!   symbols (`ADMIN`, `PENDING`, `PAUSED`, `POLICY`, `SCHEMA`, ...).
//!
//! # Legacy layout
//!
//! The first deployed layout kept anchors in instance storage under
//! `DataKey::Anchor(String)` and had no seller in the record. Those entries
//! are read through [`LegacyDataKey::Anchor`] and moved by [`QuittanceAnchor::migrate`].
//! [`QuittanceAnchor::get_anchor`] falls back to the legacy entry while the
//! persistent key is missing, so historical digests stay readable before,
//! during and after migration.
//!
#![allow(deprecated)]

//! Archived entries are not deleted. A client that submits without
//! simulation, or a network before Protocol 23, needs a `RestoreFootprint`
//! for the key first. See the crate README.

use alloc::string::String as StdString;
use alloc::vec::Vec as StdVec;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Bytes, BytesN, Env,
    IntoVal, String, Symbol, Val, Vec,
};

use crate::domain::DomainSeparator;
use crate::encoding::{build_preimage_from_parts, PreimageParts};
use crate::merkle;

/// Fixed byte length of the canonical SHA-256 digest.
pub const DIGEST_LEN: usize = 32;

/// Remaining-TTL threshold (in ledgers) below which a stored entry is bumped.
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
/// TTL (in ledgers) a stored entry is extended to on write / read.
pub const TTL_EXTEND_TO: u32 = 90 * 17_280;

/// Event name emitted by a successful `anchor` call.
pub const ANCHORED_EVENT: &str = "anchored";

/// Human-readable contract code version returned by [`QuittanceAnchor::version`].
pub const CODE_VERSION: &str = "0.2.0";

/// Schema of the first deployed layout: anchors in instance storage under
/// `DataKey::Anchor(String)`, with no seller recorded.
pub const SCHEMA_VERSION_LEGACY: u32 = 0;
/// Schema while a migration plan is being processed.
pub const SCHEMA_VERSION_MIGRATING: u32 = 1;
/// Final schema: seller-scoped persistent anchors.
pub const SCHEMA_VERSION_CURRENT: u32 = 2;

/// Maximum invoice id length accepted in migration mappings (bytes).
pub const MAX_INVOICE_ID_LEN: usize = 128;
/// Maximum length of any string receipt field (bytes).
pub const MAX_FIELD_LEN: usize = 256;
/// Maximum Merkle proof length (siblings).
pub const MAX_PROOF_LEN: u32 = 32;
/// Maximum leaves in one batch.
pub const MAX_BATCH_LEAVES: u32 = 1_048_576;
/// Maximum legacy entries moved by one `migrate` call, regardless of `limit`.
pub const MAX_MIGRATION_BATCH: u32 = 50;
/// Maximum number of entries an administrator may put in one migration plan.
pub const MAX_MIGRATION_ENTRIES: u32 = 1_000;

const ADMIN: Symbol = symbol_short!("ADMIN");
const PENDING_ADMIN: Symbol = symbol_short!("PENDING");
const PAUSED: Symbol = symbol_short!("PAUSED");
const POLICY: Symbol = symbol_short!("POLICY");
const SCHEMA: Symbol = symbol_short!("SCHEMA");
const WASM_HASH: Symbol = symbol_short!("WASM");
const MIGRATION_COUNT: Symbol = symbol_short!("MIGCOUNT");
const MIGRATION_CURSOR: Symbol = symbol_short!("MIGCUR");

/// Errors returned by the anchor contract.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AnchorError {
    /// The invoice is not in the PAID state yet (checked by the caller before
    /// signing; the contract cannot see off-chain invoice state).
    InvoiceNotPaid = 1,
    /// This seller already anchored this invoice id; anchors are one-shot.
    AlreadyAnchored = 2,
    /// The submitted digest is not the canonical digest of the invoice.
    DigestMismatch = 3,
    /// The digest is not 32 bytes of hexadecimal.
    InvalidDigest = 4,
    /// The administrator paused writes.
    Paused = 5,
    /// The configured seller policy rejected the seller.
    SellerNotAllowed = 6,
    /// The contract has no administrator.
    NotInitialized = 7,
    /// `accept_admin` was called with no pending proposal.
    NoPendingAdmin = 8,
    /// The policy contract returned an error or could not be invoked.
    PolicyUnavailable = 9,
    /// Writes are rejected until the storage migration reaches the final schema.
    MigrationInProgress = 10,
    /// A legacy entry already has a different persistent anchor.
    MigrationConflict = 11,
    /// The migration plan is malformed, locked or too large.
    InvalidMigrationPlan = 12,
    /// A migration plan was supplied after processing had started.
    MigrationPlanLocked = 13,
    /// The proposed WASM hash is zero or otherwise invalid.
    InvalidWasmHash = 14,
    /// A WASM hash was already recorded for this deployment.
    WasmHashAlreadyRecorded = 15,
    /// This `(seller, root)` batch is already anchored.
    BatchAlreadyAnchored = 16,
    /// `leaf_count` is outside the accepted range.
    InvalidLeafCount = 17,
    /// The inclusion proof is longer than [`MAX_PROOF_LEN`].
    ProofTooLong = 18,
    /// A receipt string field exceeds its bound.
    FieldTooLong = 19,
    /// The seller inside `fields` does not match the authorizing address.
    SellerMismatch = 20,
    /// The submitted network passphrase is not this ledger's network.
    NetworkMismatch = 21,
    /// `anchor_receipt` needs an invoice id to key the anchor.
    MissingInvoiceId = 22,
    /// The invoice id in a receipt field is too long.
    InvalidInvoiceId = 23,
}

impl core::fmt::Display for AnchorError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let message = match self {
            AnchorError::InvoiceNotPaid => "invoice is not paid",
            AnchorError::AlreadyAnchored => "invoice already has an anchor",
            AnchorError::DigestMismatch => "digest does not match the invoice",
            AnchorError::InvalidDigest => "digest must be 32 bytes of hex",
            AnchorError::Paused => "contract is paused",
            AnchorError::SellerNotAllowed => "seller is not allowed by the policy",
            AnchorError::NotInitialized => "contract has no administrator",
            AnchorError::NoPendingAdmin => "no administrator proposal is pending",
            AnchorError::PolicyUnavailable => "seller policy is unavailable",
            AnchorError::MigrationInProgress => "storage migration is in progress",
            AnchorError::MigrationConflict => "legacy entry conflicts with an existing anchor",
            AnchorError::InvalidMigrationPlan => "invalid migration plan",
            AnchorError::MigrationPlanLocked => "migration plan is locked",
            AnchorError::InvalidWasmHash => "invalid WASM hash",
            AnchorError::WasmHashAlreadyRecorded => "WASM hash already recorded",
            AnchorError::BatchAlreadyAnchored => "batch root already anchored",
            AnchorError::InvalidLeafCount => "invalid leaf count",
            AnchorError::ProofTooLong => "inclusion proof is too long",
            AnchorError::FieldTooLong => "receipt field is too long",
            AnchorError::SellerMismatch => "receipt seller does not match the signer",
            AnchorError::NetworkMismatch => "receipt network does not match this ledger",
            AnchorError::MissingInvoiceId => "receipt has no invoice id",
            AnchorError::InvalidInvoiceId => "invoice id is too long",
        };
        f.write_str(message)
    }
}

/// The immutable anchor record: invoice id plus canonical digest.
///
/// The seller is part of the storage key and is not repeated in the record,
/// so its wire encoding stays the same as the first deployed layout.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReceiptAnchor {
    /// Quittance invoice UUID the proof belongs to.
    pub invoice_id: String,
    /// Canonical 32-byte receipt digest.
    pub digest: BytesN<32>,
}

impl ReceiptAnchor {
    /// Build an anchor from an invoice id and a lowercase/uppercase hex digest.
    pub fn new(env: &Env, invoice_id: &str, digest_hex: &str) -> Result<Self, AnchorError> {
        let raw = hex::decode(digest_hex).map_err(|_| AnchorError::InvalidDigest)?;
        if raw.len() != DIGEST_LEN {
            return Err(AnchorError::InvalidDigest);
        }
        let mut digest = [0u8; DIGEST_LEN];
        digest.copy_from_slice(&raw);
        Ok(Self {
            invoice_id: String::from_str(env, invoice_id),
            digest: BytesN::from_array(env, &digest),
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
    /// Build the canonical data payload for this event.
    pub fn data(&self, env: &Env) -> Val {
        (self.digest.clone(), self.ledger).into_val(env)
    }

    /// Publish this event from the contract.
    #[allow(deprecated)]
    pub fn publish(&self, env: &Env) {
        let topics = (
            Symbol::new(env, ANCHORED_EVENT),
            self.seller.clone(),
            self.invoice_id.clone(),
        );
        env.events().publish(topics, self.data(env));
    }
}

/// The write-once record stored for a Merkle batch root.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BatchAnchor {
    /// Merkle root over the batch's canonical receipt digests.
    pub root: BytesN<32>,
    /// Number of leaves committed under `root`.
    pub leaf_count: u32,
    /// Ledger at which the batch was anchored.
    pub ledger: u32,
}

/// Receipt fields accepted by [`QuittanceAnchor::anchor_receipt`].
///
/// The layout mirrors [`crate::ReceiptFields`] so the canonical encoding in
/// `src/encoding.rs` can be shared by both paths.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReceiptProofFields {
    /// Full Stellar network passphrase.
    pub network_passphrase: String,
    /// 32-byte transaction hash.
    pub tx_hash: BytesN<32>,
    /// Ledger sequence that closed the transaction.
    pub ledger: u32,
    /// Seller public key string; must equal the authorizing address.
    pub seller: String,
    /// Payer public key string.
    pub payer: String,
    /// Amount in stroops.
    pub amount_stroops: i64,
    /// Asset code (`"XLM"` for native).
    pub asset_code: String,
    /// Issuer for non-native assets; `None` for native XLM.
    pub asset_issuer: Option<String>,
    /// Memo text; `None` when absent, `Some("")` when present and empty.
    pub memo: Option<String>,
    /// Quittance invoice id; required by `anchor_receipt`.
    pub invoice_id: Option<String>,
}

/// One legacy invoice id mapped to the seller that owns it.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationEntry {
    /// Legacy invoice id as stored in instance storage.
    pub invoice_id: String,
    /// Seller the legacy anchor belongs to.
    pub seller: Address,
}

/// Result of a `migrate` call.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationStatus {
    /// Number of plan entries processed so far.
    pub migrated: u32,
    /// Number of plan entries still to process.
    pub remaining: u32,
    /// Schema version after this call.
    pub schema_version: u32,
}

/// One-read administrative configuration.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContractConfig {
    /// Current administrator.
    pub admin: Address,
    /// Proposed next administrator, if any.
    pub pending_admin: Option<Address>,
    /// Whether anchor writes are paused.
    pub paused: bool,
    /// Configured seller policy contract, if any.
    pub policy: Option<Address>,
}

/// Code and storage-schema version.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContractVersion {
    /// Contract code version string.
    pub code: String,
    /// Storage schema version.
    pub schema: u32,
}

/// Storage keys for new layouts.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DataKey {
    /// One anchor per `(seller, invoice_id)` pair, in persistent storage.
    Anchor(Address, String),
    /// One batch root per `(seller, root)` pair, in persistent storage.
    Batch(Address, BytesN<32>),
    /// One entry of the administrator-supplied migration plan.
    MigrationEntry(u32),
}

impl DataKey {
    /// Storage key of the anchor for `invoice_id` written by `seller`.
    pub fn anchor(seller: &Address, invoice_id: &String) -> Self {
        DataKey::Anchor(seller.clone(), invoice_id.clone())
    }

    /// Storage key of the batch anchored by `seller` under `root`.
    pub fn batch(seller: &Address, root: &BytesN<32>) -> Self {
        DataKey::Batch(seller.clone(), root.clone())
    }

    /// Storage key of migration plan entry `index`.
    pub fn migration_entry(index: u32) -> Self {
        DataKey::MigrationEntry(index)
    }
}

/// Storage key of the first deployed (legacy) layout.
///
/// The variant must stay first so its XDR encoding stays
/// `DataKey::Anchor(String)` of the original contract.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LegacyDataKey {
    /// Legacy anchor keyed by invoice id only, in instance storage.
    Anchor(String),
}

/// Administrator-controlled anchor contract.
#[contract]
pub struct QuittanceAnchor;

#[contractimpl]
impl QuittanceAnchor {
    /// Create the contract with `admin` as its first administrator.
    ///
    /// A fresh deployment is on [`SCHEMA_VERSION_CURRENT`] because it never
    /// had legacy instance anchors.
    pub fn __constructor(env: Env, admin: Address) {
        let storage = env.storage().instance();
        storage.set(&ADMIN, &admin);
        storage.set(&PAUSED, &false);
        storage.set(&SCHEMA, &SCHEMA_VERSION_CURRENT);
        env.events().publish((symbol_short!("init"),), admin);
    }

    // -----------------------------------------------------------------
    // Administration
    // -----------------------------------------------------------------

    /// Return the current administrator.
    pub fn admin(env: Env) -> Address {
        read_admin(&env).unwrap_or_else(|_| panic!("contract has no administrator"))
    }

    /// Propose `new` as the next administrator.
    ///
    /// Proposing the current administrator clears any pending proposal, so a
    /// self-proposal cannot be accepted later by accident.
    pub fn propose_admin(env: Env, new: Address) -> Result<(), AnchorError> {
        let current = require_admin(&env)?;
        let storage = env.storage().instance();
        if new == current {
            storage.remove(&PENDING_ADMIN);
            env.events()
                .publish((symbol_short!("admin"), symbol_short!("cancel")), current);
            return Ok(());
        }
        storage.set(&PENDING_ADMIN, &new);
        env.events().publish(
            (symbol_short!("admin"), symbol_short!("propose")),
            (current, new),
        );
        Ok(())
    }

    /// Accept the pending administrator proposal.
    ///
    /// The proposed address must authorize. Accepting always reads the
    /// *current* pending proposal, so an address whose proposal was replaced
    /// cannot accept the outdated one.
    pub fn accept_admin(env: Env) -> Result<(), AnchorError> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&PENDING_ADMIN)
            .ok_or(AnchorError::NoPendingAdmin)?;
        pending.require_auth();
        let previous = read_admin(&env)?;
        let storage = env.storage().instance();
        storage.set(&ADMIN, &pending);
        storage.remove(&PENDING_ADMIN);
        env.events().publish(
            (symbol_short!("admin"), symbol_short!("accept")),
            (previous, pending),
        );
        Ok(())
    }

    /// Cancel the pending administrator proposal. The current administrator
    /// must authorize.
    pub fn cancel_admin_proposal(env: Env) -> Result<(), AnchorError> {
        let current = require_admin(&env)?;
        env.storage().instance().remove(&PENDING_ADMIN);
        env.events()
            .publish((symbol_short!("admin"), symbol_short!("cancel")), current);
        Ok(())
    }

    /// Pause anchor writes. Repeated calls are no-ops but still require the
    /// administrator's authorization.
    pub fn pause(env: Env) -> Result<(), AnchorError> {
        require_admin(&env)?;
        env.storage().instance().set(&PAUSED, &true);
        env.events().publish((symbol_short!("pause"),), true);
        Ok(())
    }

    /// Resume anchor writes. Repeated calls are no-ops but still require the
    /// administrator's authorization.
    pub fn unpause(env: Env) -> Result<(), AnchorError> {
        require_admin(&env)?;
        env.storage().instance().set(&PAUSED, &false);
        env.events().publish((symbol_short!("pause"),), false);
        Ok(())
    }

    /// Configure the optional seller policy contract. `None` removes it.
    pub fn set_policy(env: Env, policy: Option<Address>) -> Result<(), AnchorError> {
        require_admin(&env)?;
        let storage = env.storage().instance();
        match policy.clone() {
            Some(address) => storage.set(&POLICY, &address),
            None => storage.remove(&POLICY),
        }
        env.events().publish((symbol_short!("policy"),), policy);
        Ok(())
    }

    /// Return administrator, pending administrator, paused state and policy
    /// address in one read.
    pub fn config(env: Env) -> Result<ContractConfig, AnchorError> {
        let admin = read_admin(&env)?;
        let storage = env.storage().instance();
        Ok(ContractConfig {
            admin,
            pending_admin: storage.get(&PENDING_ADMIN),
            paused: storage.get(&PAUSED).unwrap_or(false),
            policy: storage.get(&POLICY),
        })
    }

    // -----------------------------------------------------------------
    // Upgrade and schema
    // -----------------------------------------------------------------

    /// Return the contract code version and the storage schema version.
    ///
    /// A deployment without a schema entry predates schema versioning and is
    /// reported as [`SCHEMA_VERSION_LEGACY`].
    pub fn version(env: Env) -> ContractVersion {
        ContractVersion {
            code: String::from_str(&env, CODE_VERSION),
            schema: schema_version(&env),
        }
    }

    /// Record the WASM hash of the currently deployed code once, so the first
    /// `upgrade` event can name the old hash.
    pub fn record_wasm_hash(env: Env, wasm_hash: BytesN<32>) -> Result<(), AnchorError> {
        require_admin(&env)?;
        if wasm_hash.to_array() == [0u8; 32] {
            return Err(AnchorError::InvalidWasmHash);
        }
        let storage = env.storage().instance();
        if storage.has(&WASM_HASH) {
            return Err(AnchorError::WasmHashAlreadyRecorded);
        }
        storage.set(&WASM_HASH, &wasm_hash);
        env.events().publish((symbol_short!("wasm"),), wasm_hash);
        Ok(())
    }

    /// Replace the contract code with `new_wasm_hash`. Administrator only.
    ///
    /// The hash must already be uploaded to the ledger; an unknown hash makes
    /// the host reject the call, so no state is committed. The event carries
    /// the previous recorded hash (zero when it was never recorded) and the
    /// new one.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) -> Result<(), AnchorError> {
        require_admin(&env)?;
        if new_wasm_hash.to_array() == [0u8; 32] {
            return Err(AnchorError::InvalidWasmHash);
        }
        let storage = env.storage().instance();
        let old = storage
            .get(&WASM_HASH)
            .unwrap_or_else(|| BytesN::from_array(&env, &[0u8; 32]));
        env.events()
            .publish((symbol_short!("upgrade"),), (old, new_wasm_hash.clone()));
        env.deployer()
            .update_current_contract_wasm(new_wasm_hash.clone());
        storage.set(&WASM_HASH, &new_wasm_hash);
        Ok(())
    }

    /// Move up to `limit` legacy instance anchors into the seller-scoped
    /// persistent layout.
    ///
    /// `mappings` must be supplied on the first call and maps every legacy
    /// invoice id to its seller; it is validated entry by entry. Later calls
    /// pass an empty `mappings` vector and continue from the stored cursor.
    /// The work per call is capped at [`MAX_MIGRATION_BATCH`] entries. The
    /// schema version becomes [`SCHEMA_VERSION_CURRENT`] only after every plan
    /// entry has been processed.
    pub fn migrate(
        env: Env,
        limit: u32,
        mappings: Vec<MigrationEntry>,
    ) -> Result<MigrationStatus, AnchorError> {
        require_admin(&env)?;

        let storage = env.storage().instance();
        let mut schema = schema_version(&env);
        if schema == SCHEMA_VERSION_CURRENT {
            return Ok(MigrationStatus {
                migrated: storage.get(&MIGRATION_CURSOR).unwrap_or(0),
                remaining: 0,
                schema_version: schema,
            });
        }

        let mut count: u32 = storage.get(&MIGRATION_COUNT).unwrap_or(0);
        let mut cursor: u32 = storage.get(&MIGRATION_CURSOR).unwrap_or(0);

        if limit == 0 {
            return Ok(MigrationStatus {
                migrated: cursor,
                remaining: count.saturating_sub(cursor),
                schema_version: schema,
            });
        }

        if !mappings.is_empty() {
            if cursor > 0 || count > 0 {
                return Err(AnchorError::MigrationPlanLocked);
            }
            if mappings.len() > MAX_MIGRATION_ENTRIES {
                return Err(AnchorError::InvalidMigrationPlan);
            }
            let mut seen: Vec<String> = Vec::new(&env);
            for entry in mappings.iter() {
                let id_len = entry.invoice_id.len() as usize;
                if id_len == 0 || id_len > MAX_INVOICE_ID_LEN {
                    return Err(AnchorError::InvalidMigrationPlan);
                }
                if seen.contains(&entry.invoice_id) {
                    return Err(AnchorError::InvalidMigrationPlan);
                }
                seen.push_back(entry.invoice_id.clone());
            }
            let persistent = env.storage().persistent();
            for (index, entry) in mappings.iter().enumerate() {
                persistent.set(&DataKey::migration_entry(index as u32), &entry);
            }
            count = mappings.len();
            cursor = 0;
            storage.set(&MIGRATION_COUNT, &count);
            storage.set(&MIGRATION_CURSOR, &cursor);
            schema = SCHEMA_VERSION_MIGRATING;
            storage.set(&SCHEMA, &schema);
        }

        let batch = core::cmp::min(limit, MAX_MIGRATION_BATCH);
        let end = core::cmp::min(cursor.saturating_add(batch), count);
        let persistent = env.storage().persistent();
        let instance = env.storage().instance();

        while cursor < end {
            let entry: MigrationEntry = persistent
                .get(&DataKey::migration_entry(cursor))
                .ok_or(AnchorError::InvalidMigrationPlan)?;
            let legacy_key = LegacyDataKey::Anchor(entry.invoice_id.clone());
            if let Some(legacy) = instance.get::<_, ReceiptAnchor>(&legacy_key) {
                let target = DataKey::anchor(&entry.seller, &entry.invoice_id);
                if let Some(existing) = persistent.get::<_, ReceiptAnchor>(&target) {
                    if existing.digest != legacy.digest {
                        return Err(AnchorError::MigrationConflict);
                    }
                } else {
                    let record = ReceiptAnchor {
                        invoice_id: legacy.invoice_id.clone(),
                        digest: legacy.digest.clone(),
                    };
                    persistent.set(&target, &record);
                    persistent.extend_ttl(&target, TTL_THRESHOLD, TTL_EXTEND_TO);
                }
                instance.remove(&legacy_key);
            }
            cursor += 1;
            instance.set(&MIGRATION_CURSOR, &cursor);
        }

        if cursor >= count {
            schema = SCHEMA_VERSION_CURRENT;
            instance.set(&SCHEMA, &schema);
            env.events()
                .publish((symbol_short!("migrate"),), (cursor, schema));
        }
        bump_instance(&env);

        Ok(MigrationStatus {
            migrated: cursor,
            remaining: count.saturating_sub(cursor),
            schema_version: schema,
        })
    }

    // -----------------------------------------------------------------
    // Writes
    // -----------------------------------------------------------------

    /// Store the canonical digest for `invoice_id`, authorized by `seller`.
    pub fn anchor(
        env: Env,
        seller: Address,
        invoice_id: String,
        digest: Bytes,
    ) -> Result<(), AnchorError> {
        seller.require_auth();
        ensure_writable(&env)?;
        ensure_seller_allowed(&env, &seller)?;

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
        let ledger = env.ledger().sequence();
        let record_digest = BytesN::from_array(&env, &raw);
        let record = ReceiptAnchor {
            invoice_id: invoice_id.clone(),
            digest: record_digest.clone(),
        };

        storage.set(&key, &record);
        storage.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump_instance(&env);

        AnchoredEvent {
            seller,
            invoice_id,
            digest: record_digest,
            ledger,
        }
        .publish(&env);
        Ok(())
    }

    /// Recompute the canonical receipt digest from `fields` on chain and store
    /// it, authorized by `seller`.
    ///
    /// The encoding is the same [`build_preimage_from_parts`] implementation
    /// the off-chain hash API uses. `expected_digest`, when supplied, must
    /// equal the recomputed digest.
    pub fn anchor_receipt(
        env: Env,
        seller: Address,
        fields: ReceiptProofFields,
        expected_digest: Option<BytesN<32>>,
    ) -> Result<BytesN<32>, AnchorError> {
        seller.require_auth();
        ensure_writable(&env)?;
        ensure_seller_allowed(&env, &seller)?;

        validate_fields(&env, &fields)?;
        if fields.seller != seller.to_string() {
            return Err(AnchorError::SellerMismatch);
        }

        let submitted_network_id: BytesN<32> = env
            .crypto()
            .sha256(&fields.network_passphrase.to_bytes())
            .into();
        if submitted_network_id != env.ledger().network_id() {
            return Err(AnchorError::NetworkMismatch);
        }

        let invoice_id = fields
            .invoice_id
            .clone()
            .ok_or(AnchorError::MissingInvoiceId)?;

        let digest = receipt_digest(&env, &fields);
        if let Some(expected) = expected_digest {
            if expected != digest {
                return Err(AnchorError::DigestMismatch);
            }
        }

        let key = DataKey::anchor(&seller, &invoice_id);
        let storage = env.storage().persistent();
        if storage.has(&key) {
            return Err(AnchorError::AlreadyAnchored);
        }
        let record = ReceiptAnchor {
            invoice_id: invoice_id.clone(),
            digest: digest.clone(),
        };
        storage.set(&key, &record);
        storage.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump_instance(&env);

        env.events().publish(
            (symbol_short!("receipt"), seller),
            (
                invoice_id,
                digest.clone(),
                fields.tx_hash,
                fields.amount_stroops,
                fields.asset_code,
                fields.asset_issuer,
            ),
        );
        Ok(digest)
    }

    /// Recompute the canonical receipt digest from `fields` without writing.
    ///
    /// This is the same encoding `anchor_receipt` uses; it is exposed so
    /// off-chain tooling and tests can compare digests before signing.
    pub fn compute_receipt_digest(
        env: Env,
        fields: ReceiptProofFields,
    ) -> Result<BytesN<32>, AnchorError> {
        validate_fields(&env, &fields)?;
        Ok(receipt_digest(&env, &fields))
    }

    /// Anchor a Merkle root over `leaf_count` canonical receipt digests,
    /// authorized by `seller`. The record is write-once per `(seller, root)`.
    pub fn anchor_batch(
        env: Env,
        seller: Address,
        root: BytesN<32>,
        leaf_count: u32,
    ) -> Result<(), AnchorError> {
        seller.require_auth();
        ensure_writable(&env)?;
        ensure_seller_allowed(&env, &seller)?;
        if leaf_count == 0 || leaf_count > MAX_BATCH_LEAVES {
            return Err(AnchorError::InvalidLeafCount);
        }

        let key = DataKey::batch(&seller, &root);
        let storage = env.storage().persistent();
        if storage.has(&key) {
            return Err(AnchorError::BatchAlreadyAnchored);
        }
        let ledger = env.ledger().sequence();
        let record = BatchAnchor {
            root: root.clone(),
            leaf_count,
            ledger,
        };
        storage.set(&key, &record);
        storage.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump_instance(&env);

        env.events()
            .publish((symbol_short!("batch"), seller), (root, leaf_count, ledger));
        Ok(())
    }

    // -----------------------------------------------------------------
    // Reads and verification
    // -----------------------------------------------------------------

    /// Return the anchor `seller` recorded for `invoice_id`, or `None`.
    ///
    /// Reads the persistent seller-scoped layout first and falls back to the
    /// legacy instance layout, so historical digests stay readable before,
    /// during and after migration. A persistent record always wins, so the
    /// same invoice never reports two different digests.
    ///
    /// Needs no authorization and is available while paused. The only side
    /// effect is a TTL extension of a found persistent entry.
    pub fn get_anchor(env: Env, seller: Address, invoice_id: String) -> Option<ReceiptAnchor> {
        let key = DataKey::anchor(&seller, &invoice_id);
        let storage = env.storage().persistent();
        let record: Option<ReceiptAnchor> = storage.get(&key);
        if record.is_some() {
            storage.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            bump_instance(&env);
            return record;
        }

        let legacy = env
            .storage()
            .instance()
            .get::<_, ReceiptAnchor>(&LegacyDataKey::Anchor(invoice_id));
        if legacy.is_some() {
            bump_instance(&env);
        }
        legacy
    }

    /// Read a legacy instance anchor by invoice id.
    ///
    /// This is the read path for entries the administrator did not include in
    /// a migration plan. Legacy records do not store a seller, so this entry
    /// point does not take one.
    pub fn get_legacy_anchor(env: Env, invoice_id: String) -> Option<ReceiptAnchor> {
        env.storage()
            .instance()
            .get(&LegacyDataKey::Anchor(invoice_id))
    }

    /// Return the batch record for `(seller, root)`, if anchored.
    pub fn get_batch(env: Env, seller: Address, root: BytesN<32>) -> Option<BatchAnchor> {
        env.storage()
            .persistent()
            .get(&DataKey::batch(&seller, &root))
    }

    /// Verify that `leaf` is included at `index` under the batch root
    /// `(seller, root)`.
    ///
    /// Returns `false` when the batch is unknown, the index is out of range or
    /// the proof does not reproduce the root. Proofs longer than
    /// [`MAX_PROOF_LEN`] are rejected with [`AnchorError::ProofTooLong`].
    /// Verification writes nothing and is available while paused.
    pub fn verify_inclusion(
        env: Env,
        seller: Address,
        root: BytesN<32>,
        leaf: BytesN<32>,
        proof: Vec<BytesN<32>>,
        index: u32,
    ) -> Result<bool, AnchorError> {
        if proof.len() > MAX_PROOF_LEN {
            return Err(AnchorError::ProofTooLong);
        }
        let key = DataKey::batch(&seller, &root);
        let batch: Option<BatchAnchor> = env.storage().persistent().get(&key);
        let Some(batch) = batch else {
            return Ok(false);
        };
        if index >= batch.leaf_count {
            return Ok(false);
        }
        Ok(merkle::verify(
            &env,
            &batch.root,
            &leaf,
            &proof,
            index,
            batch.leaf_count,
        ))
    }
}

// ---------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------

fn read_admin(env: &Env) -> Result<Address, AnchorError> {
    env.storage()
        .instance()
        .get(&ADMIN)
        .ok_or(AnchorError::NotInitialized)
}

fn require_admin(env: &Env) -> Result<Address, AnchorError> {
    let admin = read_admin(env)?;
    admin.require_auth();
    Ok(admin)
}

fn schema_version(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&SCHEMA)
        .unwrap_or(SCHEMA_VERSION_LEGACY)
}

fn is_paused(env: &Env) -> bool {
    env.storage().instance().get(&PAUSED).unwrap_or(false)
}

/// Every write entry point goes through this check so no path bypasses pause
/// or the migration gate.
fn ensure_writable(env: &Env) -> Result<(), AnchorError> {
    if is_paused(env) {
        return Err(AnchorError::Paused);
    }
    if schema_version(env) != SCHEMA_VERSION_CURRENT {
        return Err(AnchorError::MigrationInProgress);
    }
    Ok(())
}

/// Call `is_allowed(seller)` on the configured policy contract, failing closed
/// when the policy errors, traps or is unavailable.
fn ensure_seller_allowed(env: &Env, seller: &Address) -> Result<(), AnchorError> {
    let Some(policy) = env.storage().instance().get::<_, Address>(&POLICY) else {
        return Ok(());
    };
    let result = env.try_invoke_contract::<bool, soroban_sdk::Error>(
        &policy,
        &Symbol::new(env, "is_allowed"),
        (seller.clone(),).into_val(env),
    );
    match result {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err(AnchorError::SellerNotAllowed),
        Ok(Err(_)) | Err(_) => Err(AnchorError::PolicyUnavailable),
    }
}

fn check_field_len(value: &String) -> Result<(), AnchorError> {
    if value.len() as usize > MAX_FIELD_LEN {
        return Err(AnchorError::FieldTooLong);
    }
    Ok(())
}

fn validate_fields(env: &Env, fields: &ReceiptProofFields) -> Result<(), AnchorError> {
    check_field_len(&fields.network_passphrase)?;
    check_field_len(&fields.seller)?;
    check_field_len(&fields.payer)?;
    check_field_len(&fields.asset_code)?;
    if let Some(issuer) = &fields.asset_issuer {
        check_field_len(issuer)?;
    }
    if let Some(memo) = &fields.memo {
        check_field_len(memo)?;
    }
    if let Some(invoice_id) = &fields.invoice_id {
        if invoice_id.len() as usize > MAX_INVOICE_ID_LEN {
            return Err(AnchorError::InvalidInvoiceId);
        }
    }
    let _ = env;
    Ok(())
}

/// Build the canonical preimage with the shared encoder and hash it with the
/// host's SHA-256.
fn receipt_digest(env: &Env, fields: &ReceiptProofFields) -> BytesN<32> {
    let domain = DomainSeparator::quittance_v1();
    let network = fields.network_passphrase.to_bytes().to_alloc_vec();
    let seller = fields.seller.to_bytes().to_alloc_vec();
    let payer = fields.payer.to_bytes().to_alloc_vec();
    let asset_code = fields.asset_code.to_bytes().to_alloc_vec();
    let issuer = fields
        .asset_issuer
        .as_ref()
        .map(|value| value.to_bytes().to_alloc_vec());
    let memo = fields
        .memo
        .as_ref()
        .map(|value| value.to_bytes().to_alloc_vec());
    let invoice_id = fields
        .invoice_id
        .as_ref()
        .map(|value| value.to_bytes().to_alloc_vec());
    let tx_hash = fields.tx_hash.to_array();

    let parts = PreimageParts {
        network_passphrase: &network,
        tx_hash: &tx_hash,
        ledger: fields.ledger,
        seller: &seller,
        payer: &payer,
        amount_stroops: fields.amount_stroops,
        asset_code: &asset_code,
        asset_issuer: issuer.as_deref(),
        memo: memo.as_deref(),
        invoice_id: invoice_id.as_deref(),
    };
    let preimage: StdVec<u8> = build_preimage_from_parts(domain.as_bytes(), &parts);
    env.crypto()
        .sha256(&Bytes::from_slice(env, &preimage))
        .into()
}

/// Keep the contract instance (and its code) alive while the contract is in
/// use. The instance holds only fixed-size configuration.
fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{compute_hex, Asset, DomainSeparator, ReceiptFieldsBuilder};
    use soroban_sdk::testutils::{Address as _, Events as _};
    use soroban_sdk::xdr::ContractEventBody;
    use soroban_sdk::{Bytes, Env, String, TryFromVal};

    const DIGEST: &str = "45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31";
    const INVOICE_ID: &str = "11111111-1111-1111-1111-111111111111";

    fn setup(env: &Env) -> (QuittanceAnchorClient<'_>, Address, String, Address) {
        env.mock_all_auths();
        let admin = Address::generate(env);
        let contract_id = env.register(QuittanceAnchor, (&admin,));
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
    fn publishes_the_anchored_event_with_exact_topics_and_data() {
        let env = Env::default();
        let (client, seller, invoice_id, _contract_id) = setup(&env);
        let digest = BytesN::from_array(&env, &[0xab; DIGEST_LEN]);
        let expected_ledger = env.ledger().sequence();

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
        assert_eq!(event_ledger, expected_ledger);
    }

    #[test]
    fn anchors_a_paid_invoice_with_the_canonical_digest() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);
        let digest = digest_bytes(&env);

        client.anchor(&seller, &invoice_id, &digest);

        let record = client
            .get_anchor(&seller, &invoice_id)
            .expect("anchor must persist");
        assert_eq!(record.invoice_id, invoice_id);
        assert_eq!(record.digest, BytesN::from_array(&env, &[0xab; DIGEST_LEN]));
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
        });
    }

    #[test]
    fn another_seller_cannot_block_an_invoice_id() {
        let env = Env::default();
        let (client, seller, invoice_id, _) = setup(&env);
        let attacker = Address::generate(&env);
        let junk = Bytes::from_array(&env, &[0x00; DIGEST_LEN]);

        client.anchor(&attacker, &invoice_id, &junk);
        client.anchor(&seller, &invoice_id, &digest_bytes(&env));

        assert_eq!(
            client.get_anchor(&seller, &invoice_id).unwrap().digest,
            BytesN::from_array(&env, &[0xab; DIGEST_LEN])
        );
        assert_eq!(
            client.get_anchor(&attacker, &invoice_id).unwrap().digest,
            BytesN::from_array(&env, &[0x00; DIGEST_LEN])
        );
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
    }

    #[test]
    fn seller_must_authorize_the_anchor() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let contract_id = env.register(QuittanceAnchor, (&admin,));
        let client = QuittanceAnchorClient::new(&env, &contract_id);
        let seller = Address::generate(&env);
        let invoice_id = String::from_str(&env, INVOICE_ID);

        assert!(client
            .try_anchor(&seller, &invoice_id, &digest_bytes(&env))
            .is_err());
        assert_eq!(client.get_anchor(&seller, &invoice_id), None);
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
        let record = ReceiptAnchor::new(&env, INVOICE_ID, &digest).unwrap();

        client.anchor(
            &seller,
            &invoice_id,
            &Bytes::from_array(&env, &record.digest.to_array()),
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
        let record = ReceiptAnchor::new(&env, INVOICE_ID, DIGEST).unwrap();
        assert_eq!(record.digest_hex(), DIGEST);
        assert!(ReceiptAnchor::new(&env, INVOICE_ID, "abcd").is_err());
    }
}
