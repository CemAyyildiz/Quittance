//! Client interface for the dispute contract.
//!
//! The escrow stores the dispute contract address at deployment. It calls the
//! dispute contract to register fully funded invoices and to read whether an
//! invoice may be released or has timed out.

use soroban_sdk::{contractclient, Address, BytesN, Env};

/// The part of the dispute contract interface the escrow uses.
#[allow(dead_code)]
#[contractclient(name = "DisputeClient")]
pub trait DisputeInterface {
    /// Register a fully funded invoice. The escrow authorizes its own address.
    fn register_invoice(
        env: Env,
        escrow: Address,
        invoice_key: BytesN<32>,
        paid_at: u64,
        window_secs: u64,
    );

    /// Return whether the escrow may release funds for the invoice.
    fn is_finalizable(env: Env, invoice_key: BytesN<32>) -> bool;

    /// Return whether an unresolved dispute is past the maximum duration.
    fn is_dispute_timed_out(env: Env, invoice_key: BytesN<32>) -> bool;
}
