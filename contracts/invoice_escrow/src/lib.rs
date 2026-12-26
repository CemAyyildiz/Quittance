//! Invoice escrow contract.
//!
//! The contract takes custody of a payer's tokens for an invoice and releases
//! them to the seller or refunds them to the contributors under the stated
//! rules. An optional confirmation quorum contract can gate release and refund.

#![no_std]
#![deny(unsafe_code)]

mod quorum;
mod state;
mod types;

pub use crate::quorum::{ActionDescriptor, ActionKind};
pub use crate::state::extend_invoice_ttl;
pub use crate::types::{
    CancelledEvent, DataKey, EscrowCreatedEvent, EscrowError, EscrowError as ErrorCode,
    EscrowRecord, EscrowState, EscrowState as State, FundedEvent, QuorumUpdatedEvent,
    ReclaimedEvent, RefundClaimedEvent, RefundedEvent, ReleasedEvent,
};

use soroban_sdk::{contract, contractimpl, token::TokenClient, Address, BytesN, Env, Vec};

use crate::quorum::QuorumClient;

/// Most distinct payers one escrow accepts, keeping per-escrow state bounded.
pub const MAX_CONTRIBUTORS: u32 = 32;

/// Most contributions `refund` pays back in one invocation so it stays inside
/// per-transaction resource limits. Additional contributions are claimable one
/// by one through `claim_refund`.
pub const MAX_DIRECT_REFUNDS: u32 = 20;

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

/// Invoice escrow contract.
#[contract]
pub struct InvoiceEscrow;

#[contractimpl]
impl InvoiceEscrow {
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

        invoice.funded = new_funded;
        if new_funded == invoice.amount {
            invoice.state = State::Funded;
        }
        state::set_invoice(&env, &invoice_key, &invoice);
        state::set_contribution(&env, &invoice_key, &payer, new_contribution);

        TokenClient::new(&env, &invoice.token).transfer(
            &payer,
            env.current_contract_address(),
            &amount,
        );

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
    /// The seller authorizes the call. The escrow must be fully funded and the
    /// hold period must have elapsed.
    pub fn release(env: Env, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        invoice.seller.require_auth();
        if invoice.state != State::Funded {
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

        let refunded = invoice.funded;
        invoice.state = State::Refunded;
        invoice.funded = 0;
        state::set_invoice(&env, &invoice_key, &invoice);

        let token = TokenClient::new(&env, &invoice.token);
        let contributors = invoice.contributors.clone();
        let mut paid_directly = 0_u32;
        for payer in contributors.iter() {
            if paid_directly >= MAX_DIRECT_REFUNDS {
                break;
            }
            let paid = state::contribution(&env, &invoice_key, &payer);
            if paid <= 0 {
                continue;
            }
            state::set_contribution(&env, &invoice_key, &payer, 0);
            token.transfer(&env.current_contract_address(), &payer, &paid);
            paid_directly = paid_directly.saturating_add(1);
        }

        env.events().publish_event(&RefundedEvent {
            invoice_key,
            seller: invoice.seller,
            amount: refunded,
        });
        Ok(())
    }

    /// Claim a refund after the seller started a large refund.
    ///
    /// `refund` pays up to [`MAX_DIRECT_REFUNDS`] contributors immediately.
    /// Contributors beyond that batch claim their own contribution with this
    /// function. The payer authorizes the call.
    pub fn claim_refund(
        env: Env,
        payer: Address,
        invoice_key: BytesN<32>,
    ) -> Result<(), EscrowError> {
        payer.require_auth();
        let invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        if invoice.state != State::Refunded {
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

    /// Reclaim a contribution after expiry without full funding.
    pub fn reclaim(env: Env, payer: Address, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        payer.require_auth();
        let mut invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        if invoice.state != State::Open {
            return Err(EscrowError::InvalidState);
        }
        let now = env.ledger().timestamp();
        if now < invoice.expires_at {
            return Err(EscrowError::NotExpired);
        }
        if invoice.funded >= invoice.amount {
            return Err(EscrowError::InvalidState);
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

    /// Extend the TTL of the escrow record and of every contribution entry.
    pub fn extend_ttl(env: Env, invoice_key: BytesN<32>) -> Result<(), EscrowError> {
        let invoice = state::invoice(&env, &invoice_key).ok_or(EscrowError::NotFound)?;
        for payer in invoice.contributors.iter() {
            state::extend_contribution_ttl(&env, &invoice_key, &payer);
        }
        Ok(())
    }
}
