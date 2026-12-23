//! On-chain anchor record for a paid Quittance receipt.
//!
//! The hash module computes a canonical digest for a receipt; this module is
//! the write-side of the same crate: it exposes [`QuittanceAnchor`], the
//! Soroban contract entry a wallet calls to store the invoice id, its 32-byte
//! invoice key and the digest on chain.
//!
//! The contract entry point is:
//!
//! ```text
//! anchor(env, seller: Address, invoice_id: String, invoice_key: BytesN<32>, digest: Bytes)
//!     -> Result<(), AnchorError>
//! ```
//!
//! The seller's address must authorize that host-function call; the server
//! never holds a signing key. The digest is the canonical 32-byte receipt hash
//! the backend recomputed and checked against the confirmed payment before the
//! wallet was asked to sign.
//!
//! The invoice key (`contracts/invoice_key`) is accepted alongside the id
//! string so the `anchor` event can use the fixed-width 32-byte key as a
//! topic and log filters can subscribe to one invoice without parsing strings.
//! Storage is keyed by the invoice key in the versioned [`DataKey::AnchorV2`]
//! slot; the old `Anchor(String)` slot is retained so the layouts cannot
//! collide.

use alloc::string::String as StdString;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, Bytes, BytesN, Env, String,
    Symbol,
};

/// Fixed byte length of the canonical SHA-256 digest.
pub const DIGEST_LEN: usize = 32;

/// Ledgers a stored anchor is bumped by when it falls below the threshold.
///
/// Same 30/90 day convention as the other Quittance contracts: the entry is
/// extended whenever it is within ~30 days of archiving, out to ~90 days.
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

/// Errors returned when an anchor is written.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AnchorError {
    /// The invoice is not in the PAID state yet (checked by the caller before
    /// signing; the contract cannot see off-chain invoice state).
    InvoiceNotPaid = 1,
    /// This invoice already has an anchor; anchors are one-shot.
    AlreadyAnchored = 2,
    /// The submitted digest is not the canonical digest of the invoice
    /// (checked by the caller before signing).
    DigestMismatch = 3,
    /// The digest is not 32 bytes of hexadecimal.
    InvalidDigest = 4,
}

impl core::fmt::Display for AnchorError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let message = match self {
            AnchorError::InvoiceNotPaid => "invoice is not paid",
            AnchorError::AlreadyAnchored => "invoice already has an anchor",
            AnchorError::DigestMismatch => "digest does not match the invoice",
            AnchorError::InvalidDigest => "digest must be 32 bytes of hex",
        };
        f.write_str(message)
    }
}

/// The immutable record written on chain: invoice id, its fixed-width key and
/// canonical digest.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReceiptAnchor {
    /// Quittance invoice id string the proof belongs to.
    pub invoice_id: String,
    /// 32-byte invoice key derived from domain, network id and id.
    pub invoice_key: BytesN<32>,
    /// Canonical 32-byte receipt digest.
    pub digest: BytesN<32>,
}

impl ReceiptAnchor {
    /// Build an anchor from an invoice id, its 32-byte key and a
    /// lowercase/uppercase hex digest.
    pub fn new(
        env: &Env,
        invoice_id: &str,
        invoice_key: BytesN<32>,
        digest_hex: &str,
    ) -> Result<Self, AnchorError> {
        let raw = hex::decode(digest_hex).map_err(|_| AnchorError::InvalidDigest)?;
        if raw.len() != DIGEST_LEN {
            return Err(AnchorError::InvalidDigest);
        }
        let mut digest = [0u8; DIGEST_LEN];
        digest.copy_from_slice(&raw);
        Ok(Self {
            invoice_id: String::from_str(env, invoice_id),
            invoice_key,
            digest: BytesN::from_array(env, &digest),
        })
    }

    /// Lowercase hex representation of the anchored digest.
    pub fn digest_hex(&self) -> StdString {
        hex::encode(self.digest.to_array())
    }
}

/// Storage keys used by the anchor contract.
#[contracttype]
#[derive(Clone)]
pub(crate) enum DataKey {
    /// Legacy v1 anchor keyed by the unbounded invoice id string. Retained so
    /// v2 keys cannot collide with the old layout.
    #[allow(dead_code)]
    Anchor(String),
    /// v2 anchor keyed by the fixed-width 32-byte invoice key.
    AnchorV2(BytesN<32>),
}

/// Write-once on-chain anchor for paid Quittance invoices.
#[contract]
pub struct QuittanceAnchor;

#[allow(deprecated)]
#[contractimpl]
impl QuittanceAnchor {
    /// Store the canonical digest for `invoice_id`, authorized by `seller`.
    ///
    /// `invoice_key` is the fixed-width key derived off chain from the domain,
    /// network id and `invoice_id` (`contracts/invoice_key`). The call persists
    /// [`ReceiptAnchor`] in instance storage under the key and publishes an
    /// `anchor` event whose second topic is the 32-byte key.
    ///
    /// A second anchor for the same invoice key is rejected with
    /// [`AnchorError::AlreadyAnchored`]; a digest that is not exactly
    /// [`DIGEST_LEN`] bytes is rejected with [`AnchorError::InvalidDigest`]
    /// and nothing is written.
    pub fn anchor(
        env: Env,
        seller: Address,
        invoice_id: String,
        invoice_key: BytesN<32>,
        digest: Bytes,
    ) -> Result<(), AnchorError> {
        seller.require_auth();

        let key = DataKey::AnchorV2(invoice_key.clone());
        if env.storage().instance().has(&key) {
            return Err(AnchorError::AlreadyAnchored);
        }
        if digest.len() as usize != DIGEST_LEN {
            return Err(AnchorError::InvalidDigest);
        }

        let mut raw = [0u8; DIGEST_LEN];
        digest.copy_into_slice(&mut raw);
        let record = ReceiptAnchor {
            invoice_id,
            invoice_key: invoice_key.clone(),
            digest: BytesN::from_array(&env, &raw),
        };

        env.storage().instance().set(&key, &record);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish(
            (Symbol::new(&env, "anchor"), invoice_key),
            (record.invoice_id.clone(), record.digest.clone()),
        );
        Ok(())
    }

    /// Return the anchor recorded for `invoice_key`, or `None` when the
    /// invoice has not been anchored yet.
    pub fn get_anchor(env: Env, invoice_key: BytesN<32>) -> Option<ReceiptAnchor> {
        let key = DataKey::AnchorV2(invoice_key);
        let record: Option<ReceiptAnchor> = env.storage().instance().get(&key);
        if record.is_some() {
            env.storage()
                .instance()
                .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        record
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{compute_hex, Asset, DomainSeparator, ReceiptFieldsBuilder};
    use invoice_key::{InvoiceKey, TESTNET_PASSPHRASE};
    use soroban_sdk::testutils::{Address as _, Events};
    use soroban_sdk::{vec, Bytes, BytesN, Env, IntoVal, String, Symbol, Val};

    const DIGEST: &str = "45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31";
    const INVOICE_ID: &str = "11111111-1111-1111-1111-111111111111";

    fn invoice_key(env: &Env, id: &str) -> BytesN<32> {
        let key = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
        BytesN::from_array(env, key.as_bytes())
    }

    fn setup(
        env: &Env,
    ) -> (
        QuittanceAnchorClient<'_>,
        Address,
        String,
        BytesN<32>,
        Address,
    ) {
        env.mock_all_auths();
        let contract_id = env.register(QuittanceAnchor, ());
        let client = QuittanceAnchorClient::new(env, &contract_id);
        (
            client,
            Address::generate(env),
            String::from_str(env, INVOICE_ID),
            invoice_key(env, INVOICE_ID),
            contract_id,
        )
    }

    fn digest_bytes(env: &Env) -> Bytes {
        Bytes::from_array(env, &[0xab; DIGEST_LEN])
    }

    #[test]
    fn anchors_a_paid_invoice_with_the_canonical_digest() {
        let env = Env::default();
        let (client, seller, invoice_id, key, _) = setup(&env);
        let digest = digest_bytes(&env);

        client.anchor(&seller, &invoice_id, &key, &digest);

        let record = client.get_anchor(&key).expect("anchor must persist");
        assert_eq!(record.invoice_id, invoice_id);
        assert_eq!(record.invoice_key, key);
        assert_eq!(record.digest, BytesN::from_array(&env, &[0xab; DIGEST_LEN]));
    }

    #[test]
    fn writes_the_record_to_instance_storage() {
        let env = Env::default();
        let (client, seller, invoice_id, key, contract_id) = setup(&env);
        let digest = digest_bytes(&env);

        client.anchor(&seller, &invoice_id, &key, &digest);

        env.as_contract(&contract_id, || {
            let stored: Option<ReceiptAnchor> = env
                .storage()
                .instance()
                .get(&DataKey::AnchorV2(key.clone()));
            let stored = stored.expect("anchor must be in instance storage");
            assert_eq!(stored.invoice_id, invoice_id);
        });
    }

    #[test]
    fn refuses_a_second_anchor_for_the_same_invoice() {
        let env = Env::default();
        let (client, seller, invoice_id, key, _) = setup(&env);
        let digest = digest_bytes(&env);

        client.anchor(&seller, &invoice_id, &key, &digest);

        assert_eq!(
            client
                .try_anchor(&seller, &invoice_id, &key, &digest)
                .unwrap_err()
                .unwrap(),
            AnchorError::AlreadyAnchored
        );
        assert!(client.get_anchor(&key).is_some());
    }

    #[test]
    fn refuses_a_digest_that_is_not_32_bytes() {
        let env = Env::default();
        let (client, seller, invoice_id, key, _) = setup(&env);
        let short = Bytes::from_array(&env, &[0xab; DIGEST_LEN - 1]);

        assert_eq!(
            client
                .try_anchor(&seller, &invoice_id, &key, &short)
                .unwrap_err()
                .unwrap(),
            AnchorError::InvalidDigest
        );
        assert_eq!(client.get_anchor(&key), None);
    }

    #[test]
    fn seller_must_authorize_the_anchor() {
        let env = Env::default();
        let contract_id = env.register(QuittanceAnchor, ());
        let client = QuittanceAnchorClient::new(&env, &contract_id);
        let seller = Address::generate(&env);
        let invoice_id = String::from_str(&env, INVOICE_ID);
        let key = invoice_key(&env, INVOICE_ID);

        // No `mock_all_auths`: the seller's authorization is required.
        assert!(client
            .try_anchor(&seller, &invoice_id, &key, &digest_bytes(&env))
            .is_err());
        assert_eq!(client.get_anchor(&key), None);
    }

    #[test]
    fn accepts_a_digest_produced_by_the_hash_module() {
        let env = Env::default();
        let (client, seller, invoice_id, key, _) = setup(&env);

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
            &key,
            &Bytes::from_array(&env, &hex_to_array(&digest)),
        );

        assert_eq!(client.get_anchor(&key).unwrap().digest_hex(), digest);
    }

    #[test]
    fn receipt_anchor_parses_and_re_encodes_hex() {
        let env = Env::default();
        let key = invoice_key(&env, INVOICE_ID);
        let record = ReceiptAnchor::new(&env, INVOICE_ID, key.clone(), DIGEST).unwrap();
        assert_eq!(record.digest_hex(), DIGEST);
        assert_eq!(record.invoice_key, key);
        assert!(ReceiptAnchor::new(&env, INVOICE_ID, key, "abcd").is_err());
    }

    #[test]
    fn anchor_event_uses_the_fixed_width_invoice_key_topic() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(QuittanceAnchor, ());
        let client = QuittanceAnchorClient::new(&env, &contract_id);
        let seller = Address::generate(&env);
        let invoice_id = String::from_str(&env, INVOICE_ID);
        let key = invoice_key(&env, INVOICE_ID);

        client.anchor(&seller, &invoice_id, &key, &digest_bytes(&env));

        let expected_topics: soroban_sdk::Vec<Val> = vec![
            &env,
            Symbol::new(&env, "anchor").into_val(&env),
            key.clone().into_val(&env),
        ];
        let expected_data: Val = (
            invoice_id.clone(),
            BytesN::from_array(&env, &[0xab; DIGEST_LEN]),
        )
            .into_val(&env);
        let expected = vec![&env, (contract_id.clone(), expected_topics, expected_data)];
        assert_eq!(env.events().all(), expected);
    }

    fn hex_to_array(hex: &str) -> [u8; 32] {
        let bytes = hex.as_bytes();
        let mut out = [0u8; 32];
        for (index, pair) in bytes.chunks_exact(2).enumerate() {
            let high = (pair[0] as char).to_digit(16).unwrap() as u8;
            let low = (pair[1] as char).to_digit(16).unwrap() as u8;
            out[index] = (high << 4) | low;
        }
        out
    }
}
