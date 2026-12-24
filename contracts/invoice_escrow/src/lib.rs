//! Invoice escrow contract.
//!
//! The contract takes custody of a payer's tokens for an invoice and releases
//! them to the seller or refunds them to the contributors under the stated
//! rules. Fully funded invoices are registered with the configured dispute
//! contract, which gates release and can settle a disputed invoice.

#![no_std]
#![deny(unsafe_code)]

mod dispute;
mod quorum;
mod state;
mod types;

pub use crate::dispute::DisputeClient;
pub use crate::quorum::{ActionDescriptor, ActionKind};
pub use crate::state::extend_invoice_ttl;
pub use crate::types::{
    CancelledEvent, DataKey, DisputeSettledEvent, EscrowCreatedEvent, EscrowError,
    EscrowError as ErrorCode, EscrowRecord, EscrowState, EscrowState as State, FundedEvent,
    QuorumUpdatedEvent, ReclaimedEvent, RefundClaimedEvent, RefundedEvent, ReleasedEvent,
};
pub use dispute_flag::{DisputeOutcome, MAX_DISPUTE_DURATION};

use soroban_sdk::{contract, contractimpl, token::TokenClient, Address, BytesN, Env, Vec};

use crate::quorum::QuorumClient;

/// Most distinct payers one escrow accepts, keeping per-escrow state bounded.
pub const MAX_CONTRIBUTORS: u32 = 32;

/// Most contributions `refund` pays back in one invocation so it stays inside
/// per-transaction resource limits. Additional contributions are claimable one
/// by one through `claim_refund`.
pub const MAX_DIRECT_REFUNDS: u32 = 20;

/// Dispute window after full funding, in seconds (7 days).
pub const DISPUTE_WINDOW_SECS: u64 = 7 * 24 * 60 * 60;

/// Basis-points denominator: 10_000 bps is 100%.
pub const BPS_DENOMINATOR: u32 = 10_000;

fn configured_dispute_contract(env: &Env) -> Result<Address, EscrowError> {
    env.storage()
        .instance()
        .get(&DataKey::DisputeContract)
        .ok_or(EscrowError::DisputeNotConfigured)
}

/// Shared implementation for `create` and `create_with_quorum`.
#[allow(clippy::too_many_arguments)]
fn create_escrow(
    env: &Env,
    seller: Address,
    invoice_key: BytesN<32>,
    token: Address,
    amount: i128,
    expires_at: u64,
    hold_secs: u64,
    quorum: Option<Address>,
) -> Result<(), EscrowError> {
    seller.require_auth();
    if state::has_invoice(env, &invoice_key) {
        return Err(EscrowError::AlreadyExists);
    }
    if amount <= 0 {
        return Err(EscrowError::InvalidAmount);
    }
    let now = env.ledger().timestamp();
    if expires_at <= now {
        return Err(EscrowError::InvalidExpiry);
    }
    let release_after = now.checked_add(hold_secs).ok_or(EscrowError::Overflow)?;

    let record = EscrowRecord {
        seller: seller.clone(),
        token: token.clone(),
        amount,
        expires_at,
        release_after,
        funded: 0,
        state: State::Open,
        quorum: quorum.clone(),
        contributors: Vec::new(env),
    };
    state::set_invoice(env, &invoice_key, &record);

    env.events().publish_event(&EscrowCreatedEvent {
        invoice_key,
        seller,
        token,
        amount,
        expires_at,
        release_after,
        quorum,
    });
    Ok(())
}

/// Floor `amount * bps / 10_000` with overflow checks.
fn mul_bps(amount: i128, bps: u32) -> Option<i128> {
    let denominator = i128::from(BPS_DENOMINATOR);
    let rate = i128::from(bps);
    let whole = (amount / denominator).checked_mul(rate)?;
    let fractional = (amount % denominator).checked_mul(rate)? / denominator;
    whole.checked_add(fractional)
}

/// Floor `a * b / c` with `c > 0`.
fn mul_div_floor(a: i128, b: i128, c: i128) -> Option<i128> {
    if c <= 0 || a < 0 || b < 0 {
        return None;
    }
    let quotient = a / c;
    let remainder = a % c;
    let whole = quotient.checked_mul(b)?;
    let fractional = remainder.checked_mul(b)? / c;
    whole.checked_add(fractional)
}

/// Refund contributions to the payers.
///
/// The invoice state is written before any token transfer. Up to
/// `MAX_DIRECT_REFUNDS` contributors are paid in this invocation; later
/// contributions stay recorded and can be claimed with `claim_refund`.
fn refund_payout(
    env: &Env,
    invoice_key: &BytesN<32>,
    invoice: &mut EscrowRecord,
) -> Result<(), EscrowError> {
    let refunded = invoice.funded;
    invoice.state = State::Refunded;
    invoice.funded = 0;
    state::set_invoice(env, invoice_key, invoice);

    let token = TokenClient::new(env, &invoice.token);
    let contributors = invoice.contributors.clone();
    let count = contributors.len();
    let direct_count = if count > MAX_DIRECT_REFUNDS {
        MAX_DIRECT_REFUNDS
    } else {
        count
    };
    // Only the direct batch reads its contribution entries. Later entries stay
    // untouched, keeping the invocation inside ledger footprint limits; they
    // remain claimable one by one through `claim_refund`.
    for index in 0..direct_count {
        let payer = contributors.get(index).unwrap();
        let paid = state::contribution(env, invoice_key, &payer);
        if paid <= 0 {
            continue;
        }
        state::set_contribution(env, invoice_key, &payer, 0);
        token.transfer(&env.current_contract_address(), &payer, &paid);
    }
    if count > MAX_DIRECT_REFUNDS {
        state::set_claimable(env, invoice_key, true);
    }

    env.events().publish_event(&RefundedEvent {
        invoice_key: invoice_key.clone(),
        seller: invoice.seller.clone(),
        amount: refunded,
    });
    Ok(())
}

/// Invoice escrow contract.
#[contract]
pub struct InvoiceEscrow;

#[contractimpl]
impl InvoiceEscrow {
    /// Store the dispute contract address at deployment.
    pub fn __constructor(env: Env, dispute_contract: Address) {
        env.storage()
            .instance()
            .set(&DataKey::DisputeContract, &dispute_contract);
        state::extend_instance_ttl(&env);
    }

    /// Return the configured dispute contract address, if any.
    pub fn dispute_contract(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::DisputeContract)
    }

    /// Create an escrow for `invoice_key`.
    ///
    /// `seller` authorizes the call. `expires_at` must be in the future and
    /// `amount` must be positive. `hold_secs` is added to the current ledger
    /// timestamp to form `release_after`.
    pub fn create(
        env: Env,
        seller: Address,
        invoice_key: BytesN<32>,
        token: Address,
        amount: i128,
        expires_at: u64,
        hold_secs: u64,
    ) -> Result<(), EscrowError> {
        create_escrow(
            &env,
            seller,
            invoice_key,
            token,
            amount,
            expires_at,
            hold_secs,
            None,
        )
    }

    /// Create an escrow with an optional confirmation quorum contract.
    ///
    /// Same rules as [`InvoiceEscrow::create`]. The quorum contract can gate
    /// `release` and `refund`; it can also be set later with `set_quorum`
    /// while nothing is funded.
    #[allow(clippy::too_many_arguments)]
    pub fn create_with_quorum(
        env: Env,
        seller: Address,
        invoice_key: BytesN<32>,
        token: Address,
        amount: i128,
        expires_at: u64,
        hold_secs: u64,
        quorum: Option<Address>,
    ) -> Result<(), EscrowError> {
        create_escrow(
            &env,
            seller,
            invoice_key,
            token,
            amount,
            expires_at,
            hold_secs,
            quorum,
        )
    }

    /// Fund an escrow. Partial funding is supported up to the total amount.
    ///
    /// Full funding registers the invoice with the dispute contract.
    pub fn fund(
        env: Env,
        payer: Address,
        invoice_key: BytesN<32>,
        amount: i128,
    ) -> Result<(), EscrowError> {
        payer.require_auth();
        if amount <= 0 {
            return Err(EscrowError::InvalidAmount);
        }

        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        if invoice.state != State::Open {
            return Err(EscrowError::InvalidState);
        }
        let now = env.ledger().timestamp();
        if now >= invoice.expires_at {
            return Err(EscrowError::Expired);
        }

        let new_funded = invoice
            .funded
            .checked_add(amount)
            .ok_or(EscrowError::Overflow)?;
        if new_funded > invoice.amount {
            return Err(EscrowError::Overfunded);
        }

        let existing = state::contribution(&env, &invoice_key, &payer);
        let new_contribution = existing.checked_add(amount).ok_or(EscrowError::Overflow)?;
        if existing == 0 && !invoice.contributors.contains(&payer) {
            if invoice.contributors.len() >= MAX_CONTRIBUTORS {
                return Err(EscrowError::TooManyContributors);
            }
            invoice.contributors.push_back(payer.clone());
        }

        let fully_funded = new_funded == invoice.amount;
        invoice.funded = new_funded;
        if fully_funded {
            invoice.state = State::Funded;
        }
        state::set_invoice(&env, &invoice_key, &invoice);
        state::set_contribution(&env, &invoice_key, &payer, new_contribution);

        TokenClient::new(&env, &invoice.token).transfer(
            &payer,
            env.current_contract_address(),
            &amount,
        );

        if fully_funded {
            let dispute = configured_dispute_contract(&env)?;
            DisputeClient::new(&env, &dispute).register_invoice(
                &env.current_contract_address(),
                &invoice_key,
                &now,
                &DISPUTE_WINDOW_SECS,
            );
        }

        env.events().publish_event(&FundedEvent {
            invoice_key,
            payer,
            amount,
            funded: new_funded,
        });
        Ok(())
    }

    /// Release the escrowed funds to the seller.
    ///
    /// The seller authorizes the call. The escrow must be fully funded, the
    /// hold period must have elapsed, and the dispute contract must report the
    /// invoice finalizable (window closed and no open dispute).
    pub fn release(env: Env, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        invoice.seller.require_auth();
        if invoice.state != State::Funded || invoice.funded != invoice.amount {
            return Err(EscrowError::InvalidState);
        }
        let now = env.ledger().timestamp();
        if now < invoice.release_after {
            return Err(EscrowError::HoldNotElapsed);
        }

        if let Some(quorum) = &invoice.quorum {
            let descriptor = ActionDescriptor {
                escrow: env.current_contract_address(),
                invoice_key: invoice_key.clone(),
                action: ActionKind::Release,
                amount: invoice.amount,
            };
            let client = QuorumClient::new(&env, quorum);
            if !client.is_confirmed(&descriptor) {
                return Err(EscrowError::QuorumNotConfirmed);
            }
        }

        let dispute = configured_dispute_contract(&env)?;
        let dispute_client = DisputeClient::new(&env, &dispute);
        if !dispute_client.is_finalizable(&invoice_key) {
            return Err(EscrowError::DisputeNotFinalizable);
        }

        invoice.state = State::Released;
        state::set_invoice(&env, &invoice_key, &invoice);

        TokenClient::new(&env, &invoice.token).transfer(
            &env.current_contract_address(),
            &invoice.seller,
            &invoice.amount,
        );

        env.events().publish_event(&ReleasedEvent {
            invoice_key,
            seller: invoice.seller,
            amount: invoice.amount,
        });
        Ok(())
    }

    /// Refund all contributors. The seller authorizes the call.
    pub fn refund(env: Env, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        invoice.seller.require_auth();
        if invoice.state == State::Released
            || invoice.state == State::Refunded
            || invoice.state == State::Cancelled
        {
            return Err(EscrowError::InvalidState);
        }
        if invoice.funded <= 0 {
            return Err(EscrowError::NothingFunded);
        }

        if let Some(quorum) = &invoice.quorum {
            let descriptor = ActionDescriptor {
                escrow: env.current_contract_address(),
                invoice_key: invoice_key.clone(),
                action: ActionKind::Refund,
                amount: invoice.amount,
            };
            let client = QuorumClient::new(&env, quorum);
            if !client.is_confirmed(&descriptor) {
                return Err(EscrowError::QuorumNotConfirmed);
            }
        }

        refund_payout(&env, &invoice_key, &mut invoice)
    }

    /// Execute a dispute outcome. Only the configured dispute contract can
    /// call this function.
    pub fn settle_dispute(
        env: Env,
        invoice_key: BytesN<32>,
        outcome: DisputeOutcome,
    ) -> Result<(), EscrowError> {
        let dispute = configured_dispute_contract(&env)?;
        dispute.require_auth();

        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        if invoice.state != State::Funded || invoice.funded != invoice.amount {
            return Err(EscrowError::InvalidState);
        }

        match outcome {
            DisputeOutcome::ReleaseToSeller => {
                let amount = invoice.amount;
                invoice.state = State::Released;
                state::set_invoice(&env, &invoice_key, &invoice);

                TokenClient::new(&env, &invoice.token).transfer(
                    &env.current_contract_address(),
                    &invoice.seller,
                    &amount,
                );

                env.events().publish_event(&ReleasedEvent {
                    invoice_key: invoice_key.clone(),
                    seller: invoice.seller.clone(),
                    amount,
                });
                env.events().publish_event(&DisputeSettledEvent {
                    invoice_key,
                    outcome,
                    seller_amount: amount,
                    payer_amount: 0,
                });
                Ok(())
            }
            DisputeOutcome::RefundToPayers => {
                let payer_amount = invoice.amount;
                refund_payout(&env, &invoice_key, &mut invoice)?;
                env.events().publish_event(&DisputeSettledEvent {
                    invoice_key,
                    outcome,
                    seller_amount: 0,
                    payer_amount,
                });
                Ok(())
            }
            DisputeOutcome::Split(bps) => {
                if bps > BPS_DENOMINATOR {
                    return Err(EscrowError::InvalidOutcome);
                }
                let total = invoice.amount;
                let seller_amount = mul_bps(total, bps).ok_or(EscrowError::Overflow)?;
                let payer_pool = total
                    .checked_sub(seller_amount)
                    .ok_or(EscrowError::Overflow)?;

                let contributors = invoice.contributors.clone();
                if contributors.is_empty() {
                    return Err(EscrowError::InvalidState);
                }

                let mut shares = Vec::new(&env);
                let mut allocated = 0_i128;
                for payer in contributors.iter() {
                    let contribution = state::contribution(&env, &invoice_key, &payer);
                    let share = if contribution > 0 {
                        mul_div_floor(payer_pool, contribution, total)
                            .ok_or(EscrowError::Overflow)?
                    } else {
                        0
                    };
                    allocated = allocated.checked_add(share).ok_or(EscrowError::Overflow)?;
                    shares.push_back(share);
                }

                // Any rounding dust goes to the last contributor in the list.
                let remainder = payer_pool
                    .checked_sub(allocated)
                    .ok_or(EscrowError::Overflow)?;
                if remainder > 0 {
                    let last_index = shares.len() - 1;
                    let last = shares.get(last_index).unwrap_or(0);
                    shares.set(
                        last_index,
                        last.checked_add(remainder).ok_or(EscrowError::Overflow)?,
                    );
                }

                // State is updated before any token call.
                invoice.state = State::Released;
                invoice.funded = 0;
                state::set_invoice(&env, &invoice_key, &invoice);

                let mut slots = 0_u32;
                let mut deferred = false;
                for (index, payer) in contributors.iter().enumerate() {
                    let share = shares.get(index as u32).unwrap_or(0);
                    if share > 0 && slots < MAX_DIRECT_REFUNDS {
                        state::set_contribution(&env, &invoice_key, &payer, 0);
                        slots = slots.saturating_add(1);
                    } else if share > 0 {
                        state::set_contribution(&env, &invoice_key, &payer, share);
                        deferred = true;
                    } else {
                        state::set_contribution(&env, &invoice_key, &payer, 0);
                    }
                }
                if deferred {
                    state::set_claimable(&env, &invoice_key, true);
                }

                let token = TokenClient::new(&env, &invoice.token);
                if seller_amount > 0 {
                    token.transfer(
                        &env.current_contract_address(),
                        &invoice.seller,
                        &seller_amount,
                    );
                }
                let mut sent = 0_u32;
                for (index, payer) in contributors.iter().enumerate() {
                    let share = shares.get(index as u32).unwrap_or(0);
                    if share > 0 && sent < MAX_DIRECT_REFUNDS {
                        token.transfer(&env.current_contract_address(), &payer, &share);
                        sent = sent.saturating_add(1);
                    }
                }

                env.events().publish_event(&DisputeSettledEvent {
                    invoice_key,
                    outcome,
                    seller_amount,
                    payer_amount: payer_pool,
                });
                Ok(())
            }
        }
    }

    /// Claim a refund after the seller started a large refund or a split
    /// left part of the payer share claimable.
    ///
    /// The payer authorizes the call.
    pub fn claim_refund(
        env: Env,
        payer: Address,
        invoice_key: BytesN<32>,
    ) -> Result<(), EscrowError> {
        payer.require_auth();
        let invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        let can_claim = match invoice.state {
            State::Refunded => true,
            State::Released => state::is_claimable(&env, &invoice_key),
            _ => false,
        };
        if !can_claim {
            return Err(EscrowError::InvalidState);
        }

        let paid = state::contribution(&env, &invoice_key, &payer);
        if paid <= 0 {
            return Err(EscrowError::NothingToReclaim);
        }
        state::set_contribution(&env, &invoice_key, &payer, 0);

        TokenClient::new(&env, &invoice.token).transfer(
            &env.current_contract_address(),
            &payer,
            &paid,
        );

        env.events().publish_event(&RefundClaimedEvent {
            invoice_key,
            payer,
            amount: paid,
        });
        Ok(())
    }

    /// Reclaim a contribution after expiry without full funding, or after a
    /// dispute remains unresolved past its maximum duration.
    pub fn reclaim(env: Env, payer: Address, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        payer.require_auth();
        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        let now = env.ledger().timestamp();
        let current_state = invoice.state;

        match current_state {
            State::Open => {
                if now < invoice.expires_at {
                    return Err(EscrowError::NotExpired);
                }
                if invoice.funded >= invoice.amount {
                    return Err(EscrowError::InvalidState);
                }
            }
            State::Funded => {
                let dispute = configured_dispute_contract(&env)?;
                let timed_out =
                    DisputeClient::new(&env, &dispute).is_dispute_timed_out(&invoice_key);
                if !timed_out {
                    return Err(EscrowError::InvalidState);
                }
            }
            _ => return Err(EscrowError::InvalidState),
        }

        let paid = state::contribution(&env, &invoice_key, &payer);
        if paid <= 0 {
            return Err(EscrowError::NothingToReclaim);
        }

        let new_funded = invoice
            .funded
            .checked_sub(paid)
            .ok_or(EscrowError::Overflow)?;
        invoice.funded = new_funded;
        if current_state == State::Funded && new_funded == 0 {
            invoice.state = State::Refunded;
        }
        state::set_invoice(&env, &invoice_key, &invoice);
        state::set_contribution(&env, &invoice_key, &payer, 0);

        TokenClient::new(&env, &invoice.token).transfer(
            &env.current_contract_address(),
            &payer,
            &paid,
        );

        env.events().publish_event(&ReclaimedEvent {
            invoice_key,
            payer,
            amount: paid,
        });
        Ok(())
    }

    /// Cancel an unfunded escrow. The seller authorizes the call.
    pub fn cancel(env: Env, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        invoice.seller.require_auth();
        if invoice.state != State::Open {
            return Err(EscrowError::InvalidState);
        }
        if invoice.funded != 0 {
            return Err(EscrowError::InvalidState);
        }

        invoice.state = State::Cancelled;
        state::set_invoice(&env, &invoice_key, &invoice);

        env.events().publish_event(&CancelledEvent {
            invoice_key,
            seller: invoice.seller,
        });
        Ok(())
    }

    /// Change the optional quorum contract while the escrow is open and no
    /// payer has funded it yet.
    pub fn set_quorum(
        env: Env,
        invoice_key: BytesN<32>,
        quorum: Option<Address>,
    ) -> Result<(), EscrowError> {
        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        invoice.seller.require_auth();
        if invoice.state != State::Open || invoice.funded != 0 {
            return Err(EscrowError::InvalidState);
        }
        invoice.quorum = quorum.clone();
        state::set_invoice(&env, &invoice_key, &invoice);

        env.events().publish_event(&QuorumUpdatedEvent {
            invoice_key,
            quorum,
        });
        Ok(())
    }

    /// Return the escrow record for `invoice_key`, if any.
    pub fn invoice(env: Env, invoice_key: BytesN<32>) -> Option<EscrowRecord> {
        state::invoice(&env, &invoice_key)
    }

    /// Return the contribution amount from `payer` for `invoice_key`.
    pub fn contribution(env: Env, invoice_key: BytesN<32>, payer: Address) -> i128 {
        state::contribution(&env, &invoice_key, &payer)
    }

    /// Return whether `payer` currently has a contribution for `invoice_key`.
    pub fn is_contributor(env: Env, invoice_key: BytesN<32>, payer: Address) -> bool {
        state::contribution(&env, &invoice_key, &payer) > 0
    }

    /// Extend the TTL of the escrow record and of every contribution entry.
    pub fn extend_ttl(env: Env, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        let invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        for payer in invoice.contributors.iter() {
            state::extend_contribution_ttl(&env, &invoice_key, &payer);
        }
        Ok(())
    }
}
