//! Administrator, pause and seller-policy tests (issue #1233).
//!
//! Authorization is exercised with recorded auths (`MockAuth`) rather than
//! `mock_all_auths`, so dropping or widening a `require_auth` fails here.

mod common;

use common::{digest, AnchorHarness};
use quittance_receipt_hash::{
    AnchorError, ContractConfig, DIGEST_LEN, SCHEMA_VERSION_CURRENT, TTL_EXTEND_TO,
};
use seller_suspension_flag::{SellerSuspensionFlag, SellerSuspensionFlagClient};
use soroban_sdk::testutils::{
    Address as _, AuthorizedFunction, AuthorizedInvocation, Events, MockAuth, MockAuthInvoke,
};
use soroban_sdk::xdr::ContractEventBody;
use soroban_sdk::{
    contract, contractimpl, symbol_short, Address, Env, IntoVal, Symbol, TryFromVal, Val, Vec,
};

/// Build a `MockAuth` for `signer` authorizing one anchor-contract call.
///
/// Used inline so the borrowed `MockAuthInvoke` lives for the whole call
/// expression.
macro_rules! auth {
    ($h:expr, $signer:expr, $fn_name:expr, $args:expr) => {
        MockAuth {
            address: $signer,
            invoke: &MockAuthInvoke {
                contract: &$h.contract_id,
                fn_name: $fn_name,
                args: $args,
                sub_invokes: &[],
            },
        }
    };
}

fn last_event(h: &AnchorHarness) -> Symbol {
    let events = h.env.events().all();
    let event = events.events().last().expect("an event must be published");
    let ContractEventBody::V0(body) = &event.body;
    let topics = &body.topics;
    let first = topics.first().expect("event must have a topic");
    let value = Val::try_from_val(&h.env, first).unwrap();
    Symbol::try_from_val(&h.env, &value).unwrap()
}

fn event_count(h: &AnchorHarness) -> usize {
    h.env.events().all().events().len()
}

fn sample_digest(h: &AnchorHarness) -> soroban_sdk::Bytes {
    digest(&h.env, 0xab, DIGEST_LEN)
}

#[test]
fn constructor_initializes_the_administrator_and_final_schema() {
    let h = AnchorHarness::new(false);

    assert_eq!(
        h.client().config(),
        ContractConfig {
            admin: h.admin.clone(),
            pending_admin: None,
            paused: false,
            policy: None,
        }
    );
    let version = h.client().version();
    assert_eq!(version.schema, SCHEMA_VERSION_CURRENT);
    assert_eq!(version.code, soroban_sdk::String::from_str(&h.env, "0.2.0"));
    assert_eq!(h.client().admin(), h.admin);
}

#[test]
fn propose_admin_requires_the_current_administrator() {
    let h = AnchorHarness::new(false);
    let new_admin = Address::generate(&h.env);

    assert!(h.client().try_propose_admin(&new_admin).is_err());

    let args: Vec<Val> = (new_admin.clone(),).into_val(&h.env);
    assert!(h
        .client()
        .mock_auths(&[auth!(h, &h.sellers[0], "propose_admin", args.clone())])
        .try_propose_admin(&new_admin)
        .is_err());

    h.client()
        .mock_auths(&[auth!(h, &h.admin, "propose_admin", args)])
        .propose_admin(&new_admin);
    assert_eq!(h.client().config().pending_admin, Some(new_admin));
}

#[test]
fn accept_admin_requires_the_proposed_address() {
    let h = AnchorHarness::new(false);
    let new_admin = Address::generate(&h.env);
    let propose_args: Vec<Val> = (new_admin.clone(),).into_val(&h.env);
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "propose_admin", propose_args)])
        .propose_admin(&new_admin);

    let no_args: Vec<Val> = Vec::new(&h.env);
    assert!(h
        .client()
        .mock_auths(&[auth!(h, &h.admin, "accept_admin", no_args.clone())])
        .try_accept_admin()
        .is_err());

    h.client()
        .mock_auths(&[auth!(h, &new_admin, "accept_admin", no_args)])
        .accept_admin();
    assert_eq!(h.client().config().admin, new_admin);
    assert_eq!(h.client().config().pending_admin, None);
}

#[test]
fn a_replaced_proposal_cannot_be_accepted() {
    let h = AnchorHarness::new(false);
    let first = Address::generate(&h.env);
    let second = Address::generate(&h.env);

    let first_args: Vec<Val> = (first.clone(),).into_val(&h.env);
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "propose_admin", first_args)])
        .propose_admin(&first);
    let second_args: Vec<Val> = (second.clone(),).into_val(&h.env);
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "propose_admin", second_args)])
        .propose_admin(&second);

    let no_args: Vec<Val> = Vec::new(&h.env);
    assert!(h
        .client()
        .mock_auths(&[auth!(h, &first, "accept_admin", no_args.clone())])
        .try_accept_admin()
        .is_err());

    h.client()
        .mock_auths(&[auth!(h, &second, "accept_admin", no_args)])
        .accept_admin();
    assert_eq!(h.client().config().admin, second);
}

#[test]
fn self_proposal_clears_the_pending_proposal() {
    let h = AnchorHarness::new(true);
    let other = Address::generate(&h.env);

    h.client().propose_admin(&other);
    h.client().propose_admin(&h.admin);

    let config = h.client().config();
    assert_eq!(config.admin, h.admin);
    assert_eq!(config.pending_admin, None);
    assert_eq!(
        h.client().try_accept_admin().unwrap_err().unwrap(),
        AnchorError::NoPendingAdmin
    );
}

#[test]
fn cancel_requires_the_administrator_and_clears_the_proposal() {
    let h = AnchorHarness::new(false);
    let new_admin = Address::generate(&h.env);
    let propose_args: Vec<Val> = (new_admin.clone(),).into_val(&h.env);
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "propose_admin", propose_args)])
        .propose_admin(&new_admin);

    assert!(h.client().try_cancel_admin_proposal().is_err());
    let no_args: Vec<Val> = Vec::new(&h.env);
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "cancel_admin_proposal", no_args)])
        .cancel_admin_proposal();
    assert_eq!(h.client().config().pending_admin, None);
}

#[test]
fn pause_and_unpause_require_auth_and_reject_writes() {
    let h = AnchorHarness::new(false);
    let seller = &h.sellers[0];
    let invoice = &h.invoices[0];
    let no_args: Vec<Val> = Vec::new(&h.env);

    assert!(h.client().try_pause().is_err());

    h.client()
        .mock_auths(&[auth!(h, &h.admin, "pause", no_args.clone())])
        .pause();
    assert!(h.client().config().paused);

    assert!(h.client().try_pause().is_err());
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "pause", no_args.clone())])
        .pause();

    h.env.mock_all_auths();
    assert_eq!(
        h.client()
            .try_anchor(seller, invoice, &sample_digest(&h))
            .unwrap_err()
            .unwrap(),
        AnchorError::Paused
    );
    h.env.set_auths(&[]);

    h.client()
        .mock_auths(&[auth!(h, &h.admin, "unpause", no_args.clone())])
        .unpause();
    assert!(!h.client().config().paused);
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "unpause", no_args)])
        .unpause();
}

#[test]
fn reads_and_ttl_extension_work_while_paused() {
    let h = AnchorHarness::new(true);
    let seller = &h.sellers[0];
    let invoice = &h.invoices[0];
    h.client().anchor(seller, invoice, &sample_digest(&h));
    h.client().pause();

    let before = h.ttl(0, 0);
    let record = h
        .client()
        .get_anchor(seller, invoice)
        .expect("reads stay available while paused");
    assert_eq!(record.digest.to_array(), [0xab; DIGEST_LEN]);
    assert!(h.ttl(0, 0) >= before);
    assert!(h.ttl(0, 0) >= TTL_EXTEND_TO);

    assert_eq!(
        h.client()
            .try_anchor(&h.sellers[1], invoice, &sample_digest(&h))
            .unwrap_err()
            .unwrap(),
        AnchorError::Paused
    );
}

#[test]
fn set_policy_requires_the_administrator() {
    let h = AnchorHarness::new(false);
    let policy = Address::generate(&h.env);

    assert!(h.client().try_set_policy(&Some(policy.clone())).is_err());
    let args: Vec<Val> = (Some(policy.clone()),).into_val(&h.env);
    h.client()
        .mock_auths(&[auth!(h, &h.admin, "set_policy", args)])
        .set_policy(&Some(policy.clone()));
    assert_eq!(h.client().config().policy, Some(policy));
}

#[test]
fn allowed_and_suspended_sellers_are_checked_by_the_policy() {
    let h = AnchorHarness::new(true);
    let policy_admin = Address::generate(&h.env);
    let policy_id = h.env.register(SellerSuspensionFlag, (&policy_admin,));
    let policy = SellerSuspensionFlagClient::new(&h.env, &policy_id);
    h.client().set_policy(&Some(policy_id));

    let seller = &h.sellers[0];
    h.client()
        .anchor(seller, &h.invoices[0], &sample_digest(&h));

    policy.suspend(seller);
    assert_eq!(
        h.client()
            .try_anchor(seller, &h.invoices[1], &sample_digest(&h))
            .unwrap_err()
            .unwrap(),
        AnchorError::SellerNotAllowed
    );
    assert!(h.client().get_anchor(seller, &h.invoices[1]).is_none());

    policy.reinstate(seller);
    h.client()
        .anchor(seller, &h.invoices[1], &sample_digest(&h));
}

/// A policy that traps on every call.
#[contract]
pub struct TrapPolicy;

#[contractimpl]
impl TrapPolicy {
    pub fn is_allowed(_env: Env, _seller: Address) -> bool {
        panic!("policy trap")
    }
}

#[test]
fn a_trapping_policy_fails_closed() {
    let h = AnchorHarness::new(true);
    let policy_id = h.env.register(TrapPolicy, ());
    h.client().set_policy(&Some(policy_id));

    let result = h
        .client()
        .try_anchor(&h.sellers[0], &h.invoices[0], &sample_digest(&h));
    assert!(
        result.is_err(),
        "a trapping policy must not allow the write"
    );
    assert!(h
        .client()
        .get_anchor(&h.sellers[0], &h.invoices[0])
        .is_none());
}

#[test]
fn an_unavailable_policy_fails_closed() {
    let h = AnchorHarness::new(true);
    let missing = Address::generate(&h.env);
    h.client().set_policy(&Some(missing));

    assert_eq!(
        h.client()
            .try_anchor(&h.sellers[0], &h.invoices[0], &sample_digest(&h))
            .unwrap_err()
            .unwrap(),
        AnchorError::PolicyUnavailable
    );
}

/// A contract that does not export `is_allowed`.
#[contract]
pub struct NoInterfacePolicy;

#[contractimpl]
impl NoInterfacePolicy {
    pub fn something_else(_env: Env) -> bool {
        true
    }
}

#[test]
fn a_policy_that_cannot_be_queried_fails_closed() {
    let h = AnchorHarness::new(true);
    let policy_id = h.env.register(NoInterfacePolicy, ());
    h.client().set_policy(&Some(policy_id));

    assert_eq!(
        h.client()
            .try_anchor(&h.sellers[0], &h.invoices[0], &sample_digest(&h))
            .unwrap_err()
            .unwrap(),
        AnchorError::PolicyUnavailable
    );
    assert!(h
        .client()
        .get_anchor(&h.sellers[0], &h.invoices[0])
        .is_none());
}

#[test]
fn every_admin_action_publishes_an_event() {
    let h = AnchorHarness::new(true);

    let proposed = Address::generate(&h.env);
    h.client().propose_admin(&proposed);
    assert_eq!(event_count(&h), 1);
    assert_eq!(last_event(&h), symbol_short!("admin"));

    h.client().accept_admin();
    assert_eq!(event_count(&h), 1);
    assert_eq!(last_event(&h), symbol_short!("admin"));

    h.client().pause();
    assert_eq!(event_count(&h), 1);
    assert_eq!(last_event(&h), symbol_short!("pause"));
    h.client().unpause();
    assert_eq!(event_count(&h), 1);
    assert_eq!(last_event(&h), symbol_short!("pause"));

    h.client().set_policy(&None);
    assert_eq!(event_count(&h), 1);
    assert_eq!(last_event(&h), symbol_short!("policy"));

    h.client().propose_admin(&proposed);
    h.client().cancel_admin_proposal();
    assert_eq!(event_count(&h), 1);
    assert_eq!(last_event(&h), symbol_short!("admin"));

    let new_hash = soroban_sdk::BytesN::from_array(&h.env, &[0x11; 32]);
    h.client().record_wasm_hash(&new_hash);
    assert_eq!(event_count(&h), 1);
    assert_eq!(last_event(&h), symbol_short!("wasm"));
}

#[test]
fn existing_error_discriminants_are_unchanged() {
    assert_eq!(AnchorError::InvoiceNotPaid as u32, 1);
    assert_eq!(AnchorError::AlreadyAnchored as u32, 2);
    assert_eq!(AnchorError::DigestMismatch as u32, 3);
    assert_eq!(AnchorError::InvalidDigest as u32, 4);
    assert_eq!(AnchorError::Paused as u32, 5);
}

#[test]
fn anchor_authorization_is_still_a_single_seller_entry() {
    let h = AnchorHarness::new(false);
    let seller = &h.sellers[0];
    let invoice = &h.invoices[0];
    let d = sample_digest(&h);
    let args: Vec<Val> = (seller.clone(), invoice.clone(), d.clone()).into_val(&h.env);

    h.client()
        .mock_auths(&[auth!(h, seller, "anchor", args)])
        .anchor(seller, invoice, &d);

    assert_eq!(
        h.env.auths(),
        std::vec![(
            seller.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    h.contract_id.clone(),
                    Symbol::new(&h.env, "anchor"),
                    (seller.clone(), invoice.clone(), d.clone()).into_val(&h.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
}
