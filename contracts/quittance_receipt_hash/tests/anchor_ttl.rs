//! Ledger-time manipulation: TTL extension and archival of anchors.
//!
//! Writes and `extend_anchor_ttl` extend the entry and the instance. Reads
//! (`get_anchor`, `anchor_count`) never write and never extend TTL.
//!
//! Ledger sequence numbers are advanced directly; nothing here depends on
//! wall-clock time.

mod common;

use common::{digest, AnchorHarness};
use quittance_receipt_hash::{AnchorError, DIGEST_LEN, TTL_EXTEND_TO, TTL_THRESHOLD};
use soroban_sdk::testutils::Ledger as _;

fn advance(h: &AnchorHarness, ledgers: u32) {
    h.env.ledger().with_mut(|l| l.sequence_number += ledgers);
}

fn anchored(seller: usize, invoice: usize) -> AnchorHarness {
    let h = AnchorHarness::new(true);
    let d = digest(&h.env, 0xab, DIGEST_LEN);
    h.client()
        .anchor(&h.sellers[seller], &h.invoices[invoice], &d);
    h
}

#[test]
fn anchor_extends_the_entry_and_the_instance_to_the_full_ttl() {
    let h = anchored(0, 0);
    assert!(h.ttl(0, 0) >= TTL_EXTEND_TO);
    assert!(h.instance_ttl() >= TTL_EXTEND_TO);
}

#[test]
fn read_above_threshold_leaves_ttl_alone() {
    let h = anchored(0, 0);
    // Still above the threshold after this advance.
    advance(&h, TTL_EXTEND_TO - TTL_THRESHOLD - 1);
    let before = h.ttl(0, 0);
    assert!(before > TTL_THRESHOLD);

    assert!(h
        .client()
        .get_anchor(&h.sellers[0], &h.invoices[0])
        .is_some());
    assert_eq!(h.ttl(0, 0), before);
}

#[test]
fn read_below_threshold_does_not_extend_ttl() {
    let h = anchored(0, 0);
    advance(&h, TTL_EXTEND_TO - TTL_THRESHOLD + 1);
    let ttl = h.ttl(0, 0);
    let instance_ttl = h.instance_ttl();
    let record = h.stored(0, 0);
    assert!(ttl < TTL_THRESHOLD);

    assert!(h
        .client()
        .get_anchor(&h.sellers[0], &h.invoices[0])
        .is_some());
    assert_eq!(h.client().anchor_count(&h.sellers[0]), 1);

    // Read paths never write: neither the entry nor the instance is bumped.
    assert_eq!(h.ttl(0, 0), ttl);
    assert_eq!(h.instance_ttl(), instance_ttl);
    assert_eq!(h.stored(0, 0), record);
}

#[test]
fn extend_anchor_ttl_bumps_entry_and_instance_from_any_caller() {
    let h = anchored(0, 0);
    advance(&h, TTL_EXTEND_TO - TTL_THRESHOLD + 1);
    assert!(h.ttl(0, 0) < TTL_THRESHOLD);

    // No auth is needed: any caller can pay to keep the entry alive.
    h.client().extend_anchor_ttl(&h.sellers[0], &h.invoices[0]);

    assert_eq!(h.ttl(0, 0), TTL_EXTEND_TO);
    assert!(h.instance_ttl() >= TTL_EXTEND_TO);
}

#[test]
fn extend_anchor_ttl_on_a_missing_entry_returns_anchor_not_found() {
    let h = anchored(0, 0);

    assert_eq!(
        h.client()
            .try_extend_anchor_ttl(&h.sellers[1], &h.invoices[0])
            .unwrap_err()
            .unwrap(),
        AnchorError::AnchorNotFound
    );
}

#[test]
fn a_miss_does_not_create_or_bump_anything() {
    let h = anchored(0, 0);
    advance(&h, TTL_EXTEND_TO - TTL_THRESHOLD + 1);
    let ttl = h.ttl(0, 0);
    let instance_ttl = h.instance_ttl();

    assert!(h
        .client()
        .get_anchor(&h.sellers[1], &h.invoices[0])
        .is_none());

    assert_eq!(h.ttl(0, 0), ttl);
    assert_eq!(h.instance_ttl(), instance_ttl);
    assert!(h.stored(1, 0).is_none());
}

/// Anchor (0, 0), then keep the contract instance alive with a later write
/// while (0, 0) itself is never touched again, until it archives.
fn with_archived_anchor() -> AnchorHarness {
    let h = anchored(0, 0);
    advance(&h, TTL_EXTEND_TO - TTL_THRESHOLD + 1);
    // Bumps the instance (below threshold now) but not entry (0, 0).
    h.client().anchor(
        &h.sellers[1],
        &h.invoices[1],
        &digest(&h.env, 0xcd, DIGEST_LEN),
    );
    advance(&h, TTL_THRESHOLD + 1);
    assert!(h.instance_ttl() > 0, "instance must still be live");
    h
}

/// TTL a persistent entry gets when the host restores it from the archive.
fn restored_ttl(h: &AnchorHarness) -> u32 {
    h.env.ledger().get().min_persistent_entry_ttl - 1
}

/// Known limitation (README): once an anchor's TTL lapses the entry is
/// archived. Since Protocol 23 a transaction that touches an archived entry
/// restores it automatically (simulation puts it in the footprint and the
/// transaction pays the restore fee); soroban-sdk 25 testutils emulate this.
/// The read therefore returns the original record, not `None`. Because reads
/// perform no TTL extension, the restored entry stays at the network minimum
/// until a write or `extend_anchor_ttl` extends it.
#[test]
fn reading_an_archived_anchor_restores_it_with_the_original_record() {
    let h = with_archived_anchor();

    let record = h
        .client()
        .get_anchor(&h.sellers[0], &h.invoices[0])
        .expect("archived anchor is restored, not lost");

    assert_eq!(record.digest.to_array(), [0xab; DIGEST_LEN]);
    assert_eq!(h.stored(0, 0).unwrap().seller, h.sellers[0]);
    assert_eq!(h.ttl(0, 0), restored_ttl(&h));

    // Anyone can still pay to extend the restored entry.
    h.client().extend_anchor_ttl(&h.sellers[0], &h.invoices[0]);
    assert_eq!(h.ttl(0, 0), TTL_EXTEND_TO);
}

/// Known limitation (README): archival does not reopen the slot. A second
/// write by the same seller after archival restores the old entry and fails
/// with `AlreadyAnchored`; the original record is kept, so write-once holds
/// across archival. The failed write does not extend the TTL.
#[test]
fn writing_over_an_archived_anchor_fails_rather_than_overwriting() {
    let h = with_archived_anchor();

    let res = h.client().try_anchor(
        &h.sellers[0],
        &h.invoices[0],
        &digest(&h.env, 0xef, DIGEST_LEN),
    );

    assert_eq!(res, Err(Ok(AnchorError::AlreadyAnchored)));
    // Restored at the network minimum: proof it was archived, not live.
    assert_eq!(h.ttl(0, 0), restored_ttl(&h));
    assert_eq!(
        h.stored(0, 0).unwrap().digest.to_array(),
        [0xab; DIGEST_LEN]
    );
}

/// Other sellers' entries are independent of the archived one.
#[test]
fn an_archived_anchor_does_not_affect_other_keys() {
    let h = with_archived_anchor();
    assert!(h
        .client()
        .get_anchor(&h.sellers[1], &h.invoices[1])
        .is_some());
    h.client().anchor(
        &h.sellers[2],
        &h.invoices[0],
        &digest(&h.env, 0x11, DIGEST_LEN),
    );
    assert!(h
        .client()
        .get_anchor(&h.sellers[2], &h.invoices[0])
        .is_some());
}
