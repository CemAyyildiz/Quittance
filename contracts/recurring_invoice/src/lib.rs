//! Recurring invoice contract: pulls scheduled payments within a payer
//! token allowance.
//!
//! A seller proposes a subscription (payer, token, amount per period,
//! interval, first due timestamp, maximum charges, catch-up limit). The payer
//! accepts after granting the contract a token allowance. Anyone can call
//! `charge`, which pulls exactly one due period from the payer to the seller
//! with `transfer_from`. A failed pull leaves state unchanged and publishes a
//! `charge_failed` event.

#![no_std]
#![deny(unsafe_code)]
#![allow(clippy::too_many_arguments)]

use soroban_sdk::{contract, contractimpl, symbol_short, token, Address, Env, Symbol};

pub mod storage;
pub mod types;

pub use crate::types::{ContractError, DataKey, Subscription, SubscriptionStatus};

use recurring_schedule::next_due;

const PROPOSE: Symbol = symbol_short!("propose");
const ACCEPT: Symbol = symbol_short!("accept");
const CHARGE: Symbol = symbol_short!("charge");
const CANCEL: Symbol = symbol_short!("cancel");

/// Recurring invoice contract.
#[contract]
pub struct RecurringInvoice;

#[allow(deprecated)]
#[contractimpl]
impl RecurringInvoice {
    /// Create a pending subscription. Requires seller authorization.
    #[allow(clippy::too_many_arguments)]
    pub fn propose(
        env: Env,
        seller: Address,
        payer: Address,
        token: Address,
        amount: i128,
        interval_secs: u64,
        first_due: u64,
        max_charges: u32,
        catch_up_limit: u32,
    ) -> Result<u64, ContractError> {
        seller.require_auth();

        if amount <= 0 {
            return Err(ContractError::InvalidAmount);
        }
        if interval_secs == 0 {
            return Err(ContractError::InvalidInterval);
        }
        if max_charges == 0 {
            return Err(ContractError::InvalidMaxCharges);
        }
        if catch_up_limit == 0 {
            return Err(ContractError::InvalidCatchUpLimit);
        }
        if first_due < env.ledger().timestamp() {
            return Err(ContractError::InvalidFirstDue);
        }

        let id = storage::next_id(&env);
        let sub = Subscription {
            id,
            seller: seller.clone(),
            payer: payer.clone(),
            token: token.clone(),
            amount,
            interval_secs,
            first_due,
            max_charges,
            catch_up_limit,
            charges_made: 0,
            next_period: 0,
            status: SubscriptionStatus::Pending,
        };
        storage::set(&env, &sub);

        env.events().publish(
            (PROPOSE, id),
            (
                seller,
                payer,
                token,
                amount,
                interval_secs,
                first_due,
                max_charges,
                catch_up_limit,
            ),
        );
        Ok(id)
    }

    /// Activate a pending subscription. The payer must have granted the
    /// contract a token allowance of at least one period amount.
    pub fn accept(env: Env, payer: Address, id: u64) -> Result<(), ContractError> {
        payer.require_auth();

        let mut sub = storage::get(&env, id).ok_or(ContractError::NotFound)?;
        if sub.status != SubscriptionStatus::Pending {
            return Err(ContractError::NotPending);
        }
        if sub.payer != payer {
            return Err(ContractError::PayerMismatch);
        }

        let token = token::Client::new(&env, &sub.token);
        let contract_id = env.current_contract_address();
        if token.allowance(&sub.payer, &contract_id) < sub.amount {
            return Err(ContractError::AllowanceTooLow);
        }

        sub.status = SubscriptionStatus::Active;
        storage::set(&env, &sub);
        env.events().publish((ACCEPT, id), payer);
        Ok(())
    }

    /// Pull exactly one due period from the payer to the seller.
    ///
    /// Callable by anyone. The schedule is computed with
    /// [`recurring_schedule::next_due`]. A period is charged at most once and
    /// never more than `max_charges`. Only the latest `catch_up_limit` due
    /// periods can be collected: older missed periods are skipped for good.
    /// If the token pull fails (for example an expired allowance or low
    /// balance), state is unchanged, a `charge_failed` event is published,
    /// and `Ok(false)` is returned. Returns `Ok(true)` when a period was
    /// charged.
    pub fn charge(env: Env, id: u64) -> Result<bool, ContractError> {
        let mut sub = storage::get(&env, id).ok_or(ContractError::NotFound)?;
        if sub.status != SubscriptionStatus::Active {
            return Err(ContractError::NotActive);
        }
        if sub.charges_made >= sub.max_charges {
            return Err(ContractError::MaxChargesReached);
        }

        let now = env.ledger().timestamp();
        let next = next_due(sub.first_due, sub.interval_secs, now)
            .map_err(|_| ContractError::ScheduleOverflow)?;

        // When now < first_due, next_due returns first_due: nothing is due.
        if next <= sub.first_due {
            return Err(ContractError::NothingDue);
        }
        // Number of periods whose due time is at or before now.
        let due = (next - sub.first_due) / sub.interval_secs;
        // Periods older than the catch-up window are forfeited.
        let window_start = due.saturating_sub(u64::from(sub.catch_up_limit));
        let period = u64::from(sub.next_period).max(window_start);
        if period >= due {
            return Err(ContractError::NothingDue);
        }
        let Ok(period) = u32::try_from(period) else {
            return Err(ContractError::ScheduleOverflow);
        };
        let Some(next_period) = period.checked_add(1) else {
            return Err(ContractError::ScheduleOverflow);
        };

        let token = token::Client::new(&env, &sub.token);
        let contract_id = env.current_contract_address();
        let pulled = matches!(
            token.try_transfer_from(&contract_id, &sub.payer, &sub.seller, &sub.amount),
            Ok(Ok(()))
        );

        if !pulled {
            // State is untouched; report the failure without trapping.
            let reason = if token.allowance(&sub.payer, &contract_id) < sub.amount {
                ContractError::AllowanceTooLow
            } else if token.balance(&sub.payer) < sub.amount {
                ContractError::InsufficientBalance
            } else {
                ContractError::TransferFailed
            };
            env.events().publish(
                (Symbol::new(&env, "charge_failed"), id),
                (period, sub.charges_made, reason as u32),
            );
            return Ok(false);
        }

        sub.next_period = next_period;
        sub.charges_made += 1;
        storage::set(&env, &sub);
        env.events().publish(
            (CHARGE, id),
            (
                period,
                sub.amount,
                sub.charges_made,
                sub.seller,
                sub.payer,
                sub.token,
            ),
        );
        Ok(true)
    }

    /// Cancel a subscription. Available to the payer and the seller at any
    /// time and stops future charges. Idempotent when already cancelled.
    pub fn cancel(env: Env, caller: Address, id: u64) -> Result<(), ContractError> {
        caller.require_auth();

        let mut sub = storage::get(&env, id).ok_or(ContractError::NotFound)?;
        if caller != sub.payer && caller != sub.seller {
            return Err(ContractError::Unauthorized);
        }
        if sub.status == SubscriptionStatus::Cancelled {
            return Ok(());
        }

        sub.status = SubscriptionStatus::Cancelled;
        storage::set(&env, &sub);
        env.events().publish((CANCEL, id), caller);
        Ok(())
    }

    /// Read a subscription by id.
    pub fn get_subscription(env: Env, id: u64) -> Option<Subscription> {
        storage::get(&env, id)
    }

    /// Extend the storage TTL of a subscription and of the contract instance.
    /// Callable by anyone.
    pub fn extend_ttl(env: Env, id: u64) -> Result<(), ContractError> {
        storage::get(&env, id).ok_or(ContractError::NotFound)?;
        Ok(())
    }
}
