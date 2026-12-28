/**
 * Explicit pay-flow state machine (#1271).
 *
 * The page and PaymentButton render from this machine instead of coordinating
 * independent boolean flags. The safety invariant is structural: once a
 * transaction hash exists in context (submitted), no transition leads back to
 * a state that can build a second payment until TX_FAILED/TX_EXPIRED proves
 * the submitted transaction did not land, or a partial settlement explicitly
 * re-opens the remainder.
 *
 * Seam for #1239 (build/sign/submit/confirm split): BUILD_STARTED,
 * SIGNATURE_REQUESTED, SUBMIT_STARTED and TX_SUBMITTED are already separate
 * events, so the staged submission API can dispatch them one-to-one when it
 * lands. Until then sendPayment() covers building..submitting and the button
 * dispatches the sequence around it.
 */

export const PAY_FLOW_STATES = [
  'loading',
  'not-found',
  'payable',
  'needs-funding',
  'building',
  'awaiting-signature',
  'submitting',
  'confirming',
  'verifying',
  'partially-paid',
  'claimable',
  'settled',
  'expired',
  'voided',
  'error-recoverable',
  'error-final',
] as const;

export type PayFlowState = (typeof PAY_FLOW_STATES)[number];

export type PayFlowEvent =
  | { type: 'INVOICE_LOADED'; status: 'PENDING' | 'ESCROWED' | 'PAID' | 'CLAIMABLE' | 'EXPIRED' | 'CANCELLED' | 'REFUNDED' | 'PARTIALLY_REFUNDED' | 'UNCOLLECTIBLE'; partiallyPaid?: boolean }
  | { type: 'INVOICE_NOT_FOUND' }
  | { type: 'LOAD_FAILED'; recoverable: boolean; message: string }
  | { type: 'RETRY_LOAD' }
  | { type: 'NEEDS_FUNDING' }
  | { type: 'FUNDING_SUCCEEDED' }
  | { type: 'FUNDING_FAILED'; message: string }
  | { type: 'BUILD_STARTED' }
  | { type: 'SIGNATURE_REQUESTED' }
  | { type: 'SUBMIT_STARTED' }
  | { type: 'TX_SUBMITTED'; txHash: string }
  | { type: 'BUILD_FAILED'; message: string }
  | { type: 'SIGNATURE_REJECTED'; message: string }
  | { type: 'SUBMIT_FAILED'; message: string }
  | { type: 'TX_FAILED'; message: string }
  | { type: 'TX_EXPIRED' }
  | { type: 'VERIFY_STARTED'; txHash: string }
  | { type: 'VERIFY_SUCCEEDED'; partiallyPaid?: boolean; claimable?: boolean }
  | { type: 'VERIFY_FAILED'; message: string }
  | { type: 'RETRY_VERIFY' }
  | { type: 'MANUAL_VERIFY_STARTED'; txHash: string }
  | { type: 'INVOICE_SETTLED_EXTERNALLY' }
  | { type: 'INVOICE_PARTIALLY_PAID_EXTERNALLY' }
  | { type: 'COUNTDOWN_EXPIRED' }
  | { type: 'INVOICE_VOIDED' }
  | { type: 'WALLET_CHANGED'; wallet: string | null }
  | { type: 'NETWORK_CHANGED'; mismatch: boolean }
  | { type: 'TAB_VISIBILITY_CHANGED'; visible: boolean }
  | { type: 'DISMISS_ERROR' };

export const PAY_FLOW_EVENT_TYPES = [
  'INVOICE_LOADED', 'INVOICE_NOT_FOUND', 'LOAD_FAILED', 'RETRY_LOAD',
  'NEEDS_FUNDING', 'FUNDING_SUCCEEDED', 'FUNDING_FAILED', 'BUILD_STARTED',
  'SIGNATURE_REQUESTED', 'SUBMIT_STARTED', 'TX_SUBMITTED', 'BUILD_FAILED',
  'SIGNATURE_REJECTED', 'SUBMIT_FAILED', 'TX_FAILED', 'TX_EXPIRED',
  'VERIFY_STARTED', 'VERIFY_SUCCEEDED', 'VERIFY_FAILED', 'RETRY_VERIFY',
  'MANUAL_VERIFY_STARTED', 'INVOICE_SETTLED_EXTERNALLY',
  'INVOICE_PARTIALLY_PAID_EXTERNALLY', 'COUNTDOWN_EXPIRED', 'INVOICE_VOIDED',
  'WALLET_CHANGED', 'NETWORK_CHANGED', 'TAB_VISIBILITY_CHANGED',
  'DISMISS_ERROR',
] as const;

export interface PayFlowContext {
  /** Hash of a submitted transaction being tracked; blocks building another. */
  submittedTxHash: string | null;
  error: string | null;
  wallet: string | null;
  networkMismatch: boolean;
  tabVisible: boolean;
  /** True while a manual hash verification owns the machine. */
  manualVerification: boolean;
}

export interface PayFlowMachine {
  state: PayFlowState;
  context: PayFlowContext;
}

export const initialPayFlow: PayFlowMachine = {
  state: 'loading',
  context: {
    submittedTxHash: null,
    error: null,
    wallet: null,
    networkMismatch: false,
    tabVisible: true,
    manualVerification: false,
  },
};

/** States from which building a (new) payment transaction is allowed. */
export function canBuildPayment(machine: PayFlowMachine): boolean {
  return (
    (machine.state === 'payable' || machine.state === 'partially-paid') &&
    machine.context.submittedTxHash === null &&
    !machine.context.manualVerification
  );
}

export function isBusy(machine: PayFlowMachine): boolean {
  return ['building', 'awaiting-signature', 'submitting', 'confirming', 'verifying'].includes(machine.state);
}

function withState(machine: PayFlowMachine, state: PayFlowState, patch: Partial<PayFlowContext> = {}): PayFlowMachine {
  return { state, context: { ...machine.context, ...patch } };
}

export function payFlowReducer(machine: PayFlowMachine, event: PayFlowEvent): PayFlowMachine {
  const { state, context } = machine;
  const submitted = context.submittedTxHash !== null;

  // Context-only signals are accepted in every state.
  switch (event.type) {
    case 'TAB_VISIBILITY_CHANGED':
      return withState(machine, state, { tabVisible: event.visible });
    case 'NETWORK_CHANGED':
      return withState(machine, state, { networkMismatch: event.mismatch });
    case 'WALLET_CHANGED': {
      // A wallet change only resets an unsubmitted attempt. Once a hash is
      // being tracked the flow keeps tracking it whoever connects next.
      if (!submitted && (state === 'building' || state === 'awaiting-signature' || state === 'needs-funding')) {
        return withState(machine, 'payable', { wallet: event.wallet, error: null });
      }
      return withState(machine, state, { wallet: event.wallet });
    }
    default:
      break;
  }

  // Terminal invoice outcomes win over in-flight local stages, except that a
  // submitted transaction still being confirmed keeps its tracking state
  // until verification resolves it (settled externally is still settled).
  if (
    event.type === 'INVOICE_SETTLED_EXTERNALLY' ||
    (event.type === 'INVOICE_LOADED' && (event.status === 'PAID' || event.status === 'ESCROWED'))
  ) {
    return withState(machine, 'settled', { error: null, manualVerification: false });
  }
  // An uncollectible invoice is written off by the seller: no longer payable.
  if (
    event.type === 'INVOICE_VOIDED' ||
    (event.type === 'INVOICE_LOADED' && (event.status === 'CANCELLED' || event.status === 'UNCOLLECTIBLE'))
  ) {
    if (submitted && (state === 'confirming' || state === 'verifying')) return machine;
    return withState(machine, 'voided', { error: null, manualVerification: false });
  }
  if (event.type === 'INVOICE_LOADED' && (event.status === 'REFUNDED' || event.status === 'PARTIALLY_REFUNDED')) {
    return withState(machine, 'settled', { error: null, manualVerification: false });
  }
  // A claimable balance is already funded: the payer has nothing left to do,
  // so the flow waits for the seller instead of offering another payment.
  if (event.type === 'INVOICE_LOADED' && event.status === 'CLAIMABLE') {
    return withState(machine, 'claimable', { error: null, manualVerification: false });
  }

  switch (state) {
    case 'loading':
      if (event.type === 'INVOICE_LOADED') {
        if (event.status === 'EXPIRED' && !submitted) return withState(machine, 'expired');
        // Reload restore: a persisted submitted hash resumes as recoverable
        // verification, never as a fresh payable state (#1271/#1239 seam).
        if (submitted) return withState(machine, 'error-recoverable', { error: null });
        return withState(machine, event.partiallyPaid ? 'partially-paid' : 'payable', { error: null });
      }
      if (event.type === 'INVOICE_NOT_FOUND') return withState(machine, 'not-found');
      if (event.type === 'LOAD_FAILED') {
        return withState(machine, event.recoverable ? 'error-recoverable' : 'error-final', { error: event.message });
      }
      return machine;

    case 'not-found':
    case 'claimable':
    case 'settled':
    case 'voided':
    case 'error-final':
      return machine;

    case 'expired':
      // A submitted hash can still be verified after expiry of the invoice
      // window if it landed in time; the backend decides.
      if (event.type === 'RETRY_VERIFY' && submitted) return withState(machine, 'verifying', { error: null });
      if (event.type === 'MANUAL_VERIFY_STARTED') {
        return withState(machine, 'verifying', { submittedTxHash: event.txHash, manualVerification: true, error: null });
      }
      return machine;

    case 'payable':
    case 'partially-paid': {
      if (submitted) return machine; // unreachable by construction; stay safe
      switch (event.type) {
        case 'BUILD_STARTED':
          return withState(machine, 'building', { error: null });
        case 'NEEDS_FUNDING':
          return withState(machine, 'needs-funding', { error: null });
        case 'MANUAL_VERIFY_STARTED':
          return withState(machine, 'verifying', {
            submittedTxHash: event.txHash, manualVerification: true, error: null,
          });
        case 'COUNTDOWN_EXPIRED':
          return withState(machine, 'expired');
        case 'INVOICE_PARTIALLY_PAID_EXTERNALLY':
          return withState(machine, 'partially-paid');
        case 'INVOICE_LOADED':
          if (event.status === 'EXPIRED') return withState(machine, 'expired');
          return withState(machine, event.partiallyPaid ? 'partially-paid' : 'payable');
        default:
          return machine;
      }
    }

    case 'needs-funding':
      if (event.type === 'FUNDING_SUCCEEDED') return withState(machine, 'building', { error: null });
      if (event.type === 'FUNDING_FAILED') return withState(machine, 'needs-funding', { error: event.message });
      if (event.type === 'COUNTDOWN_EXPIRED') return withState(machine, 'expired');
      if (event.type === 'INVOICE_PARTIALLY_PAID_EXTERNALLY') return withState(machine, 'partially-paid');
      return machine;

    case 'building':
      if (event.type === 'SIGNATURE_REQUESTED') return withState(machine, 'awaiting-signature');
      if (event.type === 'NEEDS_FUNDING') return withState(machine, 'needs-funding');
      if (event.type === 'BUILD_FAILED') return withState(machine, 'payable', { error: event.message });
      if (event.type === 'TX_SUBMITTED') {
        return withState(machine, 'confirming', { submittedTxHash: event.txHash, error: null });
      }
      // Countdown reaching zero while the wallet prompt is open does not
      // cancel the attempt; time bounds on the transaction decide.
      return machine;

    case 'awaiting-signature':
      if (event.type === 'SUBMIT_STARTED') return withState(machine, 'submitting');
      if (event.type === 'BUILD_FAILED' || event.type === 'SUBMIT_FAILED') return withState(machine, 'payable', { error: event.message });
      if (event.type === 'SIGNATURE_REJECTED') return withState(machine, 'payable', { error: event.message });
      if (event.type === 'TX_SUBMITTED') {
        return withState(machine, 'confirming', { submittedTxHash: event.txHash, error: null });
      }
      return machine;

    case 'submitting':
      if (event.type === 'TX_SUBMITTED') {
        return withState(machine, 'confirming', { submittedTxHash: event.txHash, error: null });
      }
      if (event.type === 'SUBMIT_FAILED' || event.type === 'BUILD_FAILED') return withState(machine, 'payable', { error: event.message });
      return machine;

    case 'confirming':
      if (event.type === 'VERIFY_STARTED') {
        return withState(machine, 'verifying', { submittedTxHash: event.txHash, error: null });
      }
      if (event.type === 'TX_FAILED') {
        return withState(machine, 'payable', { submittedTxHash: null, error: event.message, manualVerification: false });
      }
      if (event.type === 'TX_EXPIRED') {
        return withState(machine, 'expired', { submittedTxHash: null, manualVerification: false });
      }
      // COUNTDOWN_EXPIRED while confirming: keep tracking the hash.
      return machine;

    case 'verifying':
      if (event.type === 'VERIFY_SUCCEEDED') {
        if (event.claimable) {
          return withState(machine, 'claimable', { submittedTxHash: null, error: null, manualVerification: false });
        }
        return event.partiallyPaid
          ? withState(machine, 'partially-paid', { submittedTxHash: null, error: null, manualVerification: false })
          : withState(machine, 'settled', { error: null, manualVerification: false });
      }
      if (event.type === 'VERIFY_FAILED') {
        // The payment may have landed; never re-enable building. Retry
        // verification with the same hash instead.
        return withState(machine, 'error-recoverable', { error: event.message });
      }
      return machine;

    case 'error-recoverable':
      if (event.type === 'RETRY_VERIFY' && submitted) {
        return withState(machine, 'verifying', { error: null });
      }
      if (event.type === 'RETRY_LOAD' && !submitted) {
        return withState(machine, 'loading', { error: null, manualVerification: false });
      }
      if (event.type === 'TX_FAILED' && submitted) {
        return withState(machine, 'payable', { submittedTxHash: null, error: event.message, manualVerification: false });
      }
      if (event.type === 'TX_EXPIRED' && submitted) {
        return withState(machine, 'expired', { submittedTxHash: null, manualVerification: false });
      }
      if (event.type === 'DISMISS_ERROR' && !submitted) {
        return withState(machine, 'payable', { error: null, manualVerification: false });
      }
      return machine;

    default:
      return machine;
  }
}

/** Human stage label, also used as the live-region announcement text. */
export const PAY_FLOW_STAGE_LABEL: Record<PayFlowState, string> = {
  loading: 'Loading payment details',
  'not-found': 'Invoice not found',
  payable: 'Ready to pay',
  'needs-funding': 'Wallet needs test XLM for the network fee',
  building: 'Preparing payment',
  'awaiting-signature': 'Confirm in wallet',
  submitting: 'Submitting payment',
  confirming: 'Payment submitted, waiting for confirmation',
  verifying: 'Verifying payment',
  'partially-paid': 'Partially paid, remainder still due',
  claimable: 'Funds are waiting for the seller to claim them',
  settled: 'Payment verified',
  expired: 'Invoice expired',
  voided: 'Invoice voided',
  'error-recoverable': 'Something needs attention',
  'error-final': 'Payment unavailable',
};
