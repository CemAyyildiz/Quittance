//! N-of-M action confirmation quorum.
//!
//! An escrow action (release or refund of an invoice amount) is confirmed only
//! once a quorum of the configured observer addresses has confirmed that exact
//! action descriptor. The observer set and threshold are stored on chain and
//! can be changed by the administrator with events and TTL extension.
//!
//! Confirmations are bound to an [`ActionDescriptor`] (escrow, invoice key, action
//! kind and amount), carry the ledger at which they were given, expire after a
//! configurable validity period, and can be revoked by their observer.

#![no_std]
#![deny(unsafe_code)]

mod errors;
mod observers;
mod quorum;
mod state;
mod types;

pub use crate::errors::Error;
pub use crate::quorum::action_reference;
pub use crate::types::{
    ActionDescriptor, ActionKind, AdminTransferProposedEvent, AdminTransferredEvent,
    ConfirmationRecord, ConfirmedEvent, DataKey, InitializedEvent, ObserverAddedEvent,
    ObserverRemovedEvent, RevokedEvent, ThresholdUpdatedEvent, ValidityPeriodUpdatedEvent,
    DEFAULT_VALIDITY_LEDGERS, MAX_OBSERVERS,
};

use soroban_sdk::{contract, contractimpl, Address, BytesN, Env, Vec};

use crate::types::ConfirmationRecord as StoredConfirmation;

/// Return whether a confirmation given at `given_ledger` has expired.
///
/// A confirmation is valid through `given_ledger + validity` inclusive and is
/// ignored on any ledger after that.
fn is_expired(given_ledger: u32, validity: u32, current_ledger: u32) -> bool {
    current_ledger > given_ledger.saturating_add(validity)
}

/// Return the active confirmation record for `observer`, if any.
///
/// A record is active when the observer's generation still matches and the
/// configured validity period has not elapsed.
fn active_confirmation(
    env: &Env,
    reference: &BytesN<32>,
    observer: &Address,
) -> Option<StoredConfirmation> {
    let record = state::confirmation(env, reference, observer)?;
    if record.epoch != state::observer_epoch(env, observer) {
        return None;
    }
    if is_expired(
        record.ledger,
        state::validity_period(env),
        env.ledger().sequence(),
    ) {
        return None;
    }
    Some(record)
}

/// Count active confirmations for `reference` across the current observer set.
fn live_confirmation_count(env: &Env, reference: &BytesN<32>) -> u32 {
    let observers = state::observers(env);
    let mut count = 0u32;
    for index in 0..observers.len() {
        let observer = observers.get_unchecked(index);
        if active_confirmation(env, reference, &observer).is_some() {
            count = count.saturating_add(1);
        }
    }
    count
}

/// Check that `admin` is the stored administrator and authorized the call.
fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    let current = state::admin(env).ok_or(Error::NotInitialized)?;
    if &current != admin {
        return Err(Error::Unauthorized);
    }
    admin.require_auth();
    Ok(())
}

/// N-of-M action confirmation quorum contract.
#[contract]
pub struct ConfirmationQuorum;

#[contractimpl]
impl ConfirmationQuorum {
    /// Configure the quorum exactly once.
    ///
    /// `admin` authorizes the call and is stored as administrator. `observers`
    /// is the observer set (M): it must not be empty, must not exceed
    /// `MAX_OBSERVERS` entries and must not contain duplicates. `threshold`
    /// (N) must be at least 1 and at most the number of observers.
    ///
    /// The confirmation validity period starts at
    /// [`DEFAULT_VALIDITY_LEDGERS`] and can be changed by the administrator.
    pub fn initialize(
        env: Env,
        admin: Address,
        observers: Vec<Address>,
        threshold: u32,
    ) -> Result<(), Error> {
        admin.require_auth();
        if state::is_initialized(&env) {
            return Err(Error::AlreadyInitialized);
        }
        observers::validate(&observers)?;
        if threshold == 0 {
            return Err(Error::InvalidThreshold);
        }
        if threshold > observers.len() {
            return Err(Error::ThresholdExceedsObservers);
        }

        state::set_admin(&env, &admin);
        state::set_observers(&env, &observers);
        state::set_threshold(&env, threshold);
        state::set_validity_period(&env, DEFAULT_VALIDITY_LEDGERS);
        state::set_initialized(&env);

        env.events().publish_event(&InitializedEvent {
            admin,
            observers,
            threshold,
            validity_period: DEFAULT_VALIDITY_LEDGERS,
        });
        Ok(())
    }

    /// Add an observer to the set.
    pub fn add_observer(env: Env, admin: Address, observer: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        let mut observers = state::observers(&env);
        if observers.contains(&observer) {
            return Err(Error::DuplicateObserver);
        }
        if observers.len() >= MAX_OBSERVERS {
            return Err(Error::TooManyObservers);
        }
        observers.push_back(observer.clone());
        state::set_observers(&env, &observers);
        env.events()
            .publish_event(&ObserverAddedEvent { admin, observer });
        Ok(())
    }

    /// Remove an observer from the set.
    ///
    /// The removal is rejected if it would leave fewer observers than the
    /// stored threshold. Removing an observer invalidates all of that
    /// observer's outstanding confirmations.
    pub fn remove_observer(env: Env, admin: Address, observer: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        let mut observers = state::observers(&env);
        let index = observers::index_of(&observers, &observer).ok_or(Error::ObserverNotFound)?;
        if observers.len() - 1 < state::threshold(&env) {
            return Err(Error::ThresholdExceedsObservers);
        }
        observers.remove(index);
        state::set_observers(&env, &observers);
        state::bump_observer_epoch(&env, &observer);
        env.events()
            .publish_event(&ObserverRemovedEvent { admin, observer });
        Ok(())
    }

    /// Change the stored threshold.
    ///
    /// The threshold must be at least 1 and at most the current observer
    /// count. Raising it after some confirmations were collected can make a
    /// previously confirmed action unconfirmed again.
    pub fn set_threshold(env: Env, admin: Address, threshold: u32) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if threshold == 0 {
            return Err(Error::InvalidThreshold);
        }
        if threshold > state::observers(&env).len() {
            return Err(Error::ThresholdExceedsObservers);
        }
        state::set_threshold(&env, threshold);
        env.events()
            .publish_event(&ThresholdUpdatedEvent { admin, threshold });
        Ok(())
    }

    /// Change how many ledgers a confirmation remains valid after it is given.
    pub fn set_validity_period(
        env: Env,
        admin: Address,
        validity_period: u32,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if validity_period == 0 {
            return Err(Error::InvalidValidityPeriod);
        }
        state::set_validity_period(&env, validity_period);
        env.events().publish_event(&ValidityPeriodUpdatedEvent {
            admin,
            validity_period,
        });
        Ok(())
    }

    /// Propose a new administrator. The transfer completes only when the
    /// proposed administrator calls [`ConfirmationQuorum::accept_admin`].
    pub fn propose_admin(env: Env, admin: Address, pending_admin: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        state::set_pending_admin(&env, &pending_admin);
        env.events().publish_event(&AdminTransferProposedEvent {
            admin,
            pending_admin,
        });
        Ok(())
    }

    /// Accept a pending administrator transfer.
    pub fn accept_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        if !state::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }
        let pending = state::pending_admin(&env).ok_or(Error::NoPendingAdmin)?;
        if pending != new_admin {
            return Err(Error::Unauthorized);
        }
        new_admin.require_auth();
        let old_admin = state::admin(&env).ok_or(Error::NotInitialized)?;
        state::set_admin(&env, &new_admin);
        state::clear_pending_admin(&env);
        env.events().publish_event(&AdminTransferredEvent {
            old_admin,
            new_admin,
        });
        Ok(())
    }

    /// Record one observer's confirmation of an action descriptor.
    ///
    /// The observer authorizes the call and must belong to the observer set.
    /// The action amount must be positive. Confirming an already active
    /// confirmation for the same observer and action fails with
    /// [`Error::AlreadyConfirmed`].
    pub fn confirm(env: Env, observer: Address, action: ActionDescriptor) -> Result<(), Error> {
        observer.require_auth();
        if !state::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }
        if !state::observers(&env).contains(&observer) {
            return Err(Error::NotObserver);
        }
        if action.amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let reference = quorum::action_reference(&env, &action);
        if active_confirmation(&env, &reference, &observer).is_some() {
            return Err(Error::AlreadyConfirmed);
        }

        let ledger = env.ledger().sequence();
        state::record_confirmation(&env, &reference, &observer, ledger);
        env.events().publish_event(&ConfirmedEvent {
            observer,
            reference,
            action,
            ledger,
        });
        Ok(())
    }

    /// Revoke the caller's own confirmation of an action descriptor.
    pub fn revoke(env: Env, observer: Address, action: ActionDescriptor) -> Result<(), Error> {
        observer.require_auth();
        if !state::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }
        if !state::observers(&env).contains(&observer) {
            return Err(Error::NotObserver);
        }
        if action.amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let reference = quorum::action_reference(&env, &action);
        let record = state::confirmation(&env, &reference, &observer).ok_or(Error::NotConfirmed)?;
        if record.epoch != state::observer_epoch(&env, &observer) {
            return Err(Error::NotConfirmed);
        }
        state::remove_confirmation(&env, &reference, &observer);
        env.events().publish_event(&RevokedEvent {
            observer,
            reference,
            action,
        });
        Ok(())
    }

    /// Return whether the action is confirmed by the stored threshold.
    pub fn is_confirmed(env: Env, action: ActionDescriptor) -> bool {
        if !state::is_initialized(&env) || action.amount <= 0 {
            return false;
        }
        let reference = quorum::action_reference(&env, &action);
        quorum::is_met(
            live_confirmation_count(&env, &reference),
            state::threshold(&env),
        )
    }

    /// Return how many active confirmations the action currently has.
    pub fn confirmation_count(env: Env, action: ActionDescriptor) -> u32 {
        if !state::is_initialized(&env) || action.amount <= 0 {
            return 0;
        }
        let reference = quorum::action_reference(&env, &action);
        live_confirmation_count(&env, &reference)
    }

    /// Return how many more confirmations the action needs to meet the stored
    /// threshold, or `0` once confirmed.
    pub fn confirmations_needed(env: Env, action: ActionDescriptor) -> u32 {
        if !state::is_initialized(&env) || action.amount <= 0 {
            return 0;
        }
        let reference = quorum::action_reference(&env, &action);
        quorum::remaining(
            live_confirmation_count(&env, &reference),
            state::threshold(&env),
        )
    }

    /// Return whether `observer` has an active confirmation for the action.
    pub fn has_confirmed(env: Env, observer: Address, action: ActionDescriptor) -> bool {
        if !state::is_initialized(&env) || action.amount <= 0 {
            return false;
        }
        if !state::observers(&env).contains(&observer) {
            return false;
        }
        let reference = quorum::action_reference(&env, &action);
        active_confirmation(&env, &reference, &observer).is_some()
    }

    /// Return the 32-byte reference hash for an action descriptor.
    pub fn action_reference(env: Env, action: ActionDescriptor) -> BytesN<32> {
        quorum::action_reference(&env, &action)
    }

    /// Return the configured observer set (M observers).
    pub fn observers(env: Env) -> Vec<Address> {
        state::observers(&env)
    }

    /// Return the size of the configured observer set (M).
    pub fn observer_count(env: Env) -> u32 {
        state::observers(&env).len()
    }

    /// Return whether `observer` belongs to the configured observer set.
    pub fn is_observer(env: Env, observer: Address) -> bool {
        observers::contains(&state::observers(&env), &observer)
    }

    /// Return the stored threshold, or `0` when not configured.
    pub fn threshold(env: Env) -> u32 {
        state::threshold(&env)
    }

    /// Return the confirmation validity period in ledgers.
    pub fn validity_period(env: Env) -> u32 {
        state::validity_period(&env)
    }

    /// Return the admin address, or `None` when the quorum is not configured.
    pub fn admin(env: Env) -> Option<Address> {
        state::admin(&env)
    }

    /// Return the pending administrator, if a transfer was proposed.
    pub fn pending_admin(env: Env) -> Option<Address> {
        state::pending_admin(&env)
    }
}
