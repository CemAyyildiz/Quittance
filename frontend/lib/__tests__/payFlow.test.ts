import { describe, expect, it } from 'vitest';
import {
  PAY_FLOW_EVENT_TYPES, PAY_FLOW_STATES, canBuildPayment, initialPayFlow,
  payFlowReducer, type PayFlowEvent, type PayFlowMachine, type PayFlowState,
} from '../payFlow';

const HASH = 'a'.repeat(64);
const sampleEvent = (type: (typeof PAY_FLOW_EVENT_TYPES)[number]): PayFlowEvent => {
  switch (type) {
    case 'INVOICE_LOADED': return { type, status: 'PENDING' };
    case 'LOAD_FAILED': return { type, recoverable: true, message: 'x' };
    case 'FUNDING_FAILED': case 'BUILD_FAILED': case 'SIGNATURE_REJECTED':
    case 'SUBMIT_FAILED': case 'TX_FAILED': case 'VERIFY_FAILED':
      return { type, message: 'x' } as PayFlowEvent;
    case 'TX_SUBMITTED': case 'VERIFY_STARTED': case 'MANUAL_VERIFY_STARTED':
      return { type, txHash: HASH } as PayFlowEvent;
    case 'VERIFY_SUCCEEDED': return { type };
    case 'WALLET_CHANGED': return { type, wallet: 'GABC' };
    case 'NETWORK_CHANGED': return { type, mismatch: true };
    case 'TAB_VISIBILITY_CHANGED': return { type, visible: false };
    default: return { type } as PayFlowEvent;
  }
};
const inState = (state: PayFlowState, submitted = false): PayFlowMachine => ({
  state,
  context: { ...initialPayFlow.context, submittedTxHash: submitted ? HASH : null },
});

describe('payFlow transition table', () => {
  it('is total: every state x event pair yields a defined state', () => {
    for (const state of PAY_FLOW_STATES) {
      for (const submitted of [false, true]) {
        for (const type of PAY_FLOW_EVENT_TYPES) {
          const next = payFlowReducer(inState(state, submitted), sampleEvent(type));
          expect(PAY_FLOW_STATES).toContain(next.state);
        }
      }
    }
  });

  it('happy path reaches settled', () => {
    let m = initialPayFlow;
    for (const e of [
      { type: 'INVOICE_LOADED', status: 'PENDING' },
      { type: 'BUILD_STARTED' }, { type: 'SIGNATURE_REQUESTED' },
      { type: 'SUBMIT_STARTED' }, { type: 'TX_SUBMITTED', txHash: HASH },
      { type: 'VERIFY_STARTED', txHash: HASH }, { type: 'VERIFY_SUCCEEDED' },
    ] as PayFlowEvent[]) m = payFlowReducer(m, e);
    expect(m.state).toBe('settled');
    expect(canBuildPayment(m)).toBe(false);
  });

  it('verification failure after submission never re-enables building', () => {
    let m = inState('verifying', true);
    m = payFlowReducer(m, { type: 'VERIFY_FAILED', message: 'no' });
    expect(m.state).toBe('error-recoverable');
    expect(m.context.submittedTxHash).toBe(HASH);
    expect(canBuildPayment(m)).toBe(false);
    // No event except proof of failure/expiry/settlement frees the machine.
    for (const type of PAY_FLOW_EVENT_TYPES) {
      const next = payFlowReducer(m, sampleEvent(type));
      if (canBuildPayment(next)) {
        expect(['TX_FAILED']).toContain(type);
      }
    }
    const retry = payFlowReducer(m, { type: 'RETRY_VERIFY' });
    expect(retry.state).toBe('verifying');
    expect(retry.context.submittedTxHash).toBe(HASH);
  });

  it('BFS: no path from a submitted hash reaches a second BUILD_STARTED acceptance', () => {
    const start = inState('confirming', true);
    const seen = new Set<string>();
    const queue: PayFlowMachine[] = [start];
    while (queue.length) {
      const m = queue.shift()!;
      const key = `${m.state}|${m.context.submittedTxHash ?? ''}|${m.context.manualVerification}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (m.context.submittedTxHash === HASH) {
        expect(canBuildPayment(m)).toBe(false);
        expect(payFlowReducer(m, { type: 'BUILD_STARTED' }).state).toBe(m.state);
      }
      for (const type of PAY_FLOW_EVENT_TYPES) {
        // TX_FAILED/TX_EXPIRED are the proven-not-landed exits; exclude them
        // from the search because after them a new payment is legitimate.
        if (type === 'TX_FAILED' || type === 'TX_EXPIRED') continue;
        queue.push(payFlowReducer(m, sampleEvent(type)));
      }
    }
    expect(seen.size).toBeGreaterThan(3);
  });

  it('countdown expiry while confirming keeps tracking; while payable expires', () => {
    expect(payFlowReducer(inState('confirming', true), { type: 'COUNTDOWN_EXPIRED' }).state).toBe('confirming');
    expect(payFlowReducer(inState('payable'), { type: 'COUNTDOWN_EXPIRED' }).state).toBe('expired');
  });

  it('wallet change resets only unsubmitted attempts', () => {
    expect(payFlowReducer(inState('awaiting-signature'), { type: 'WALLET_CHANGED', wallet: 'GX' }).state).toBe('payable');
    const tracking = payFlowReducer(inState('verifying', true), { type: 'WALLET_CHANGED', wallet: 'GX' });
    expect(tracking.state).toBe('verifying');
    expect(tracking.context.submittedTxHash).toBe(HASH);
  });

  it('manual verification cannot run concurrently with a wallet payment', () => {
    for (const state of ['building', 'awaiting-signature', 'submitting', 'confirming', 'verifying'] as PayFlowState[]) {
      const m = inState(state, state === 'confirming' || state === 'verifying');
      expect(payFlowReducer(m, { type: 'MANUAL_VERIFY_STARTED', txHash: HASH }).state).toBe(state);
    }
    const manual = payFlowReducer(inState('payable'), { type: 'MANUAL_VERIFY_STARTED', txHash: HASH });
    expect(manual.state).toBe('verifying');
    expect(canBuildPayment(manual)).toBe(false);
  });

  it('partial settlement re-opens only the remainder', () => {
    const m = payFlowReducer(inState('verifying', true), { type: 'VERIFY_SUCCEEDED', partiallyPaid: true });
    expect(m.state).toBe('partially-paid');
    expect(m.context.submittedTxHash).toBeNull();
    expect(canBuildPayment(m)).toBe(true);
  });

  it('external settlement wins while wallet prompt is open', () => {
    expect(payFlowReducer(inState('awaiting-signature'), { type: 'INVOICE_SETTLED_EXTERNALLY' }).state).toBe('settled');
  });
});

describe('payFlow reload restore', () => {
  it('persisted submitted hash restores recoverable, not payable', () => {
    const restored: PayFlowMachine = {
      state: 'loading',
      context: { ...initialPayFlow.context, submittedTxHash: HASH },
    };
    const next = payFlowReducer(restored, { type: 'INVOICE_LOADED', status: 'PENDING' });
    expect(next.state).toBe('error-recoverable');
    expect(canBuildPayment(next)).toBe(false);
  });
});
