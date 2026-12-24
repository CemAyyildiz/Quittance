use soroban_sdk::{xdr::ToXdr, Bytes, BytesN, Env};

use crate::types::{ActionDescriptor, ActionKind};

/// Domain separator for action references.
const ACTION_DOMAIN: &[u8] = b"Quittance/ConfirmationAction/v1";

/// Return whether `confirmations` distinct observers satisfy a quorum of
/// `threshold` confirmations.
///
/// The comparison is inclusive: exactly `threshold` confirmations already form
/// a quorum.
pub fn is_met(confirmations: u32, threshold: u32) -> bool {
    confirmations >= threshold
}

/// Return how many confirmations are still missing to satisfy a quorum of
/// `threshold` confirmations.
///
/// Returns `0` once the quorum is satisfied.
pub fn remaining(confirmations: u32, threshold: u32) -> u32 {
    threshold.saturating_sub(confirmations)
}

/// Hash an action descriptor into the 32-byte reference used by storage and
/// events.
///
/// Preimage layout (all fields fixed-width after the domain):
///
/// ```text
/// u32_be(len(DOMAIN)) || DOMAIN ||
/// u32_be(len(escrow)) || escrow (ScAddress XDR) ||
/// invoice_key (32 bytes) ||
/// action code (1 byte) ||
/// amount (i128, 16 bytes big-endian)
/// ```
pub fn action_reference(env: &Env, action: &ActionDescriptor) -> BytesN<32> {
    let mut preimage = Bytes::new(env);
    preimage.append(&Bytes::from_slice(
        env,
        &(ACTION_DOMAIN.len() as u32).to_be_bytes(),
    ));
    preimage.append(&Bytes::from_slice(env, ACTION_DOMAIN));
    let escrow = action.escrow.clone().to_xdr(env);
    preimage.append(&Bytes::from_slice(env, &escrow.len().to_be_bytes()));
    preimage.append(&escrow);
    preimage.append(&Bytes::from_slice(env, &action.invoice_key.to_array()));
    let code: u8 = match action.action {
        ActionKind::Release => ActionKind::Release.code(),
        ActionKind::Refund => ActionKind::Refund.code(),
    };
    preimage.append(&Bytes::from_slice(env, &[code]));
    preimage.append(&Bytes::from_slice(env, &action.amount.to_be_bytes()));
    env.crypto().sha256(&preimage).to_bytes()
}
