#![no_std]

mod escrow;
mod types;
mod window;

pub use escrow::EscrowClient;
pub use quittance_dispute_types::{BPS_DENOMINATOR, DISPUTE_WINDOW_SECS, MAX_DISPUTE_DURATION};
pub use types::{
    DisputeFlaggedEvent, DisputeOutcome, DisputeRecord, DisputeResolvedEvent, Error,
    EscrowBoundEvent, InvoiceRegisteredEvent, Payment, ResolverProposedEvent, ResolverUpdatedEvent,
};

use soroban_sdk::{contract, contractimpl, Address, BytesN, Env};
use types::DataKey;

const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

fn record_key(invoice_key: &BytesN<32>) -> DataKey {
    DataKey::PaymentV2(invoice_key.clone())
}

fn resolver_key() -> DataKey {
    DataKey::Resolver
}

fn pending_resolver_key() -> DataKey {
    DataKey::PendingResolver
}

fn escrow_key() -> DataKey {
    DataKey::Escrow
}

fn current_resolver(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&resolver_key())
        .expect("resolver not configured")
}

fn load_record(env: &Env, invoice_key: &BytesN<32>) -> Option<DisputeRecord> {
    let key = record_key(invoice_key);
    let record: Option<DisputeRecord> = env.storage().persistent().get(&key);
    if record.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    record
}

fn save_record(env: &Env, invoice_key: &BytesN<32>, record: &DisputeRecord) {
    let key = record_key(invoice_key);
    env.storage().persistent().set(&key, record);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Dispute contract for escrow-backed invoice payments.
#[contract]
pub struct DisputeFlag;

#[contractimpl]
impl DisputeFlag {
    /// Set the resolver allowed to settle disputes.
    pub fn __constructor(env: Env, resolver: Address) {
        env.storage().instance().set(&resolver_key(), &resolver);
        env.storage().instance().remove(&pending_resolver_key());
    }

    /// Return the current resolver address.
    pub fn resolver(env: Env) -> Address {
        current_resolver(&env)
    }

    /// Return the proposed next resolver, if any.
    pub fn pending_resolver(env: Env) -> Option<Address> {
        env.storage().instance().get(&pending_resolver_key())
    }

    /// Propose a replacement resolver. The current resolver authorizes it.
    pub fn propose_resolver(env: Env, new_resolver: Address) -> Result<(), Error> {
        let current = current_resolver(&env);
        current.require_auth();
        env.storage()
            .instance()
            .set(&pending_resolver_key(), &new_resolver);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish_event(&ResolverProposedEvent {
            current_resolver: current,
            pending_resolver: new_resolver,
        });
        Ok(())
    }

    /// Accept the resolver role. Only the proposed resolver can accept.
    pub fn accept_resolver(env: Env, new_resolver: Address) -> Result<(), Error> {
        new_resolver.require_auth();
        let pending: Option<Address> = env.storage().instance().get(&pending_resolver_key());
        let pending = pending.ok_or(Error::NoPendingResolver)?;
        if pending != new_resolver {
            return Err(Error::ResolverMismatch);
        }
        let old = current_resolver(&env);
        env.storage().instance().set(&resolver_key(), &new_resolver);
        env.storage().instance().remove(&pending_resolver_key());
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish_event(&ResolverUpdatedEvent {
            old_resolver: old,
            new_resolver,
        });
        Ok(())
    }

    /// Return the escrow contract bound to this dispute contract, if set.
    pub fn escrow(env: Env) -> Option<Address> {
        env.storage().instance().get(&escrow_key())
    }

    /// Bind the one escrow contract allowed to register invoices.
    ///
    /// The resolver authorizes the call. The binding is written once and can
    /// never be changed, so no other address can register an invoice key.
    pub fn set_escrow(env: Env, escrow: Address) -> Result<(), Error> {
        current_resolver(&env).require_auth();
        if env.storage().instance().has(&escrow_key()) {
            return Err(Error::EscrowAlreadySet);
        }
        env.storage().instance().set(&escrow_key(), &escrow);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish_event(&EscrowBoundEvent { escrow });
        Ok(())
    }

    /// Register a fully funded invoice from the bound escrow contract.
    ///
    /// Only the escrow bound with `set_escrow` is accepted, and it authorizes
    /// its own address. Its `contribution` entry point is later read on every
    /// flag to verify contributors.
    pub fn register_invoice(
        env: Env,
        escrow: Address,
        invoice_key: BytesN<32>,
        paid_at: u64,
        window_secs: u64,
    ) -> Result<(), Error> {
        let bound: Option<Address> = env.storage().instance().get(&escrow_key());
        let bound = bound.ok_or(Error::EscrowNotConfigured)?;
        if escrow != bound {
            return Err(Error::UnknownEscrow);
        }
        escrow.require_auth();
        let key = record_key(&invoice_key);
        if env.storage().persistent().has(&key) {
            return Err(Error::AlreadyRecorded);
        }
        let now = env.ledger().timestamp();
        if paid_at > now {
            return Err(Error::FuturePayment);
        }
        window::deadline(paid_at, window_secs)?;

        let record = DisputeRecord {
            escrow,
            paid_at,
            window_secs,
            disputed: false,
            flagged_at: 0,
            resolved: false,
            evidence_hash: None,
            outcome: DisputeOutcome::ReleaseToSeller,
        };
        save_record(&env, &invoice_key, &record);
        env.events().publish_event(&InvoiceRegisteredEvent {
            invoice_key,
            escrow: record.escrow,
            paid_at,
            window_secs,
        });
        Ok(())
    }

    /// Flag a dispute as any current contributor recorded by the escrow.
    ///
    /// The contribution is verified by a cross-contract read of the escrow,
    /// so a payer whose contribution was reclaimed can no longer flag.
    pub fn flag_dispute(
        env: Env,
        invoice_key: BytesN<32>,
        payer: Address,
        evidence_hash: BytesN<32>,
    ) -> Result<bool, Error> {
        payer.require_auth();
        let mut record = load_record(&env, &invoice_key).ok_or(Error::PaymentNotFound)?;

        if record.resolved {
            return Err(Error::AlreadyResolved);
        }
        if record.disputed {
            return Err(Error::AlreadyDisputed);
        }
        let now = env.ledger().timestamp();
        if !window::is_open(record.paid_at, record.window_secs, now)? {
            return Err(Error::WindowClosed);
        }

        let contribution =
            EscrowClient::new(&env, &record.escrow).contribution(&invoice_key, &payer);
        if contribution <= 0 {
            return Err(Error::NotContributor);
        }

        record.disputed = true;
        record.flagged_at = now;
        record.evidence_hash = Some(evidence_hash.clone());
        save_record(&env, &invoice_key, &record);
        env.events().publish_event(&DisputeFlaggedEvent {
            invoice_key,
            payer,
            evidence_hash,
            flagged_at: now,
        });
        Ok(true)
    }

    /// Resolve a flagged dispute and execute the outcome in the escrow.
    pub fn resolve_dispute(
        env: Env,
        invoice_key: BytesN<32>,
        outcome: DisputeOutcome,
    ) -> Result<bool, Error> {
        let resolver = current_resolver(&env);
        resolver.require_auth();
        let mut record = load_record(&env, &invoice_key).ok_or(Error::PaymentNotFound)?;

        if record.resolved {
            return Err(Error::AlreadyResolved);
        }
        if !record.disputed {
            return Err(Error::NotDisputed);
        }
        if let DisputeOutcome::Split(bps) = &outcome {
            let valid = i32::try_from(*bps)
                .map(quittance_fee_bps_clamp::is_valid_bps)
                .unwrap_or(false);
            if !valid {
                return Err(Error::InvalidOutcome);
            }
        }

        record.resolved = true;
        record.outcome = outcome.clone();
        save_record(&env, &invoice_key, &record);

        EscrowClient::new(&env, &record.escrow).settle_dispute(&invoice_key, &outcome);

        env.events().publish_event(&DisputeResolvedEvent {
            invoice_key,
            resolver,
            outcome,
        });
        Ok(true)
    }

    /// Return whether the escrow may release funds for this invoice.
    ///
    /// Finalizable means registered, dispute window closed, and no unresolved
    /// dispute. A resolved dispute is finalizable for accounting; the escrow
    /// has already executed the chosen outcome in that case.
    pub fn is_finalizable(env: Env, invoice_key: BytesN<32>) -> bool {
        let record = match load_record(&env, &invoice_key) {
            Some(record) => record,
            None => return false,
        };
        if record.resolved {
            return true;
        }
        if record.disputed {
            return false;
        }
        window::is_closed(record.paid_at, record.window_secs, env.ledger().timestamp())
    }

    /// Return whether an unresolved dispute is past the maximum duration.
    pub fn is_dispute_timed_out(env: Env, invoice_key: BytesN<32>) -> bool {
        let record = match load_record(&env, &invoice_key) {
            Some(record) => record,
            None => return false,
        };
        if !record.disputed || record.resolved {
            return false;
        }
        match record.flagged_at.checked_add(MAX_DISPUTE_DURATION) {
            Some(end) => env.ledger().timestamp() > end,
            None => false,
        }
    }

    /// Return the inclusive end of the dispute window.
    pub fn dispute_deadline(env: Env, invoice_key: BytesN<32>) -> Option<u64> {
        let record = load_record(&env, &invoice_key)?;
        window::deadline(record.paid_at, record.window_secs).ok()
    }

    /// Return the ledger timestamp after which an unresolved dispute may be
    /// reclaimed by payers.
    pub fn dispute_timeout(env: Env, invoice_key: BytesN<32>) -> Option<u64> {
        let record = load_record(&env, &invoice_key)?;
        if !record.disputed {
            return None;
        }
        record.flagged_at.checked_add(MAX_DISPUTE_DURATION)
    }

    /// Return the stored dispute record for `invoice_key`.
    pub fn record(env: Env, invoice_key: BytesN<32>) -> Option<DisputeRecord> {
        load_record(&env, &invoice_key)
    }

    /// Compatibility alias returning the stored dispute record.
    pub fn payment(env: Env, invoice_key: BytesN<32>) -> Option<DisputeRecord> {
        load_record(&env, &invoice_key)
    }

    /// Return the chosen outcome once the dispute is resolved.
    pub fn outcome(env: Env, invoice_key: BytesN<32>) -> Option<DisputeOutcome> {
        let record = load_record(&env, &invoice_key)?;
        if record.resolved {
            Some(record.outcome)
        } else {
            None
        }
    }

    /// Extend the TTL of the stored dispute record.
    pub fn extend_ttl(env: Env, invoice_key: BytesN<32>) -> Result<(), Error> {
        let key = record_key(&invoice_key);
        if !env.storage().persistent().has(&key) {
            return Err(Error::PaymentNotFound);
        }
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }
}
