/**
 * Real-time Payment Monitoring
 * Monitors Stellar blockchain for incoming payments to user's wallet.
 *
 * Both entry points sit on the shared AccountStreamManager (issue #1260):
 * one resumable Horizon stream per account, however many parts of the app
 * listen to it, so a reconnect neither loses payments nor subscribers.
 */

import { getAccountStreams } from './stellar';
import { toast } from 'sonner';
import { explorerTxUrl } from './explorerUrl';
import type { PaymentEvent, StreamState } from './account-stream-manager';

export interface PaymentNotification {
  id: string;
  hash: string;
  from: string;
  to: string;
  amount: string;
  assetCode: string;
  memo?: string;
  timestamp: Date;
}

type PaymentCallback = (payment: PaymentNotification) => void;
type StateListener = (state: StreamState) => void;

/** Transaction hashes remembered per invoice stream to verify each once. */
const MAX_SEEN_INVOICE_HASHES = 50;

/**
 * Report incoming payments to `sellerPublicKey` carrying `memo`, each
 * transaction once. `onError` is called once each time the live connection
 * drops; the stream keeps reconnecting (from where it left off) until closed.
 */
export const streamInvoicePayments = (
  sellerPublicKey: string,
  memo: string,
  onPayment: (txHash: string) => void,
  onError: (error: unknown) => void
): (() => void) => {
  const seenHashes: string[] = [];
  let reported = false;

  return getAccountStreams().subscribe(sellerPublicKey, {
    filter: { direction: 'incoming', memo, types: ['payment'] },
    onPayment: (event) => {
      if (seenHashes.includes(event.hash)) return;
      seenHashes.push(event.hash);
      if (seenHashes.length > MAX_SEEN_INVOICE_HASHES) seenHashes.shift();
      onPayment(event.hash);
    },
    onStateChange: (state) => {
      // Once per outage, including a first connection that never succeeds,
      // so the caller can fall back (the pay page then polls).
      if (state === 'live') {
        reported = false;
      } else if (state === 'retrying' && !reported) {
        reported = true;
        onError(new Error('Payment stream disconnected'));
      }
    },
  });
};

function toNotification(event: PaymentEvent): PaymentNotification {
  return {
    id: event.id,
    hash: event.hash,
    from: event.from,
    to: event.to,
    amount: event.amount,
    assetCode: event.assetCode,
    memo: event.memo,
    timestamp: event.timestamp,
  };
}

interface Monitor {
  callbacks: PaymentCallback[];
  unsubscribe: () => void;
  state: StreamState;
  /** Whether the stream has been live (and the "active" toast shown). */
  announced: boolean;
  /** An outage is in progress and its toast has been shown. */
  incident: boolean;
}

class PaymentMonitor {
  private monitors: Map<string, Monitor> = new Map();
  private stateListeners: Map<string, Set<StateListener>> = new Map();

  /**
   * Start monitoring payments for a wallet address. Calling it again for the
   * same address adds the callback to the same stream.
   */
  startMonitoring(publicKey: string, onPayment?: PaymentCallback) {
    const existing = this.monitors.get(publicKey);
    if (existing) {
      if (onPayment) existing.callbacks.push(onPayment);
      return;
    }

    const monitor: Monitor = {
      callbacks: onPayment ? [onPayment] : [],
      unsubscribe: () => undefined,
      state: 'idle',
      announced: false,
      incident: false,
    };
    this.monitors.set(publicKey, monitor);

    try {
      monitor.unsubscribe = getAccountStreams().subscribe(publicKey, {
        filter: { direction: 'incoming', types: ['payment'] },
        onPayment: (event) => {
          const payment = toNotification(event);
          this.showNotification(payment);
          for (const callback of [...monitor.callbacks]) {
            try {
              callback(payment);
            } catch (error) {
              console.error('Payment callback failed:', error);
            }
          }
        },
        onStateChange: (state) => this.onState(publicKey, monitor, state),
      });
    } catch (error) {
      console.error('Failed to start payment monitoring:', error);
      this.monitors.delete(publicKey);
      toast.error('Failed to start payment monitoring');
    }
  }

  /** Toasts only on meaningful transitions, at most once per outage. */
  private onState(publicKey: string, monitor: Monitor, state: StreamState) {
    if (this.monitors.get(publicKey) !== monitor) return;
    monitor.state = state;

    if (state === 'live') {
      if (!monitor.announced) {
        monitor.announced = true;
        toast.success('Payment monitoring active', {
          description: 'You will be notified of incoming payments',
          duration: 3000,
        });
      } else if (monitor.incident) {
        toast.success('Payment monitoring reconnected', { duration: 3000 });
      }
      monitor.incident = false;
    } else if (state === 'retrying' && !monitor.incident) {
      monitor.incident = true;
      toast.error(
        monitor.announced ? 'Payment monitoring disconnected' : 'Payment monitoring unavailable',
        { description: monitor.announced ? 'Reconnecting...' : 'Retrying...' },
      );
    }

    for (const listener of [...(this.stateListeners.get(publicKey) ?? [])]) {
      try {
        listener(state);
      } catch (error) {
        console.error('Payment monitor state listener failed:', error);
      }
    }
  }

  /**
   * Stop monitoring payments for a wallet address
   */
  stopMonitoring(publicKey: string) {
    const monitor = this.monitors.get(publicKey);
    if (!monitor) return;
    this.monitors.delete(publicKey);
    monitor.unsubscribe();
    for (const listener of [...(this.stateListeners.get(publicKey) ?? [])]) listener('idle');
  }

  /**
   * Stop all active monitoring
   */
  stopAll() {
    for (const publicKey of [...this.monitors.keys()]) this.stopMonitoring(publicKey);
  }

  /** Current connection state for an address (`idle` when not monitored). */
  getState(publicKey: string): StreamState {
    return this.monitors.get(publicKey)?.state ?? 'idle';
  }

  /** Observe connection state for an address; returns unsubscribe. */
  onStateChange(publicKey: string, listener: StateListener): () => void {
    let listeners = this.stateListeners.get(publicKey);
    if (!listeners) {
      listeners = new Set();
      this.stateListeners.set(publicKey, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.stateListeners.get(publicKey);
      current?.delete(listener);
      if (current && current.size === 0) this.stateListeners.delete(publicKey);
    };
  }

  /**
   * Show notification for received payment
   */
  private showNotification(payment: PaymentNotification) {
    const amount = parseFloat(payment.amount).toFixed(2);

    if (typeof window !== 'undefined' && 'Notification' in window) {
      // Request notification permission if not granted
      if (Notification.permission === 'default') {
        Notification.requestPermission();
      }

      // Show browser notification if permitted
      if (Notification.permission === 'granted') {
        new Notification('💰 Payment Received!', {
          body: `${amount} ${payment.assetCode} from ${payment.from.slice(0, 8)}...`,
          icon: '/quittance-logo.png',
          tag: payment.hash,
        });
      }
    }

    toast.success('💰 Payment Received!', {
      description: `${amount} ${payment.assetCode}${payment.memo ? ` - Memo: ${payment.memo}` : ''}`,
      duration: 10000,
      action: {
        label: 'View',
        onClick: () => {
          window.open(explorerTxUrl(payment.hash), '_blank');
        },
      },
    });
  }

  /**
   * Check if monitoring is active for an address
   */
  isMonitoring(publicKey: string): boolean {
    return this.monitors.has(publicKey);
  }

  /**
   * Get number of active monitors
   */
  getActiveCount(): number {
    return this.monitors.size;
  }
}

// Export singleton instance
export const paymentMonitor = new PaymentMonitor();

// Cleanup on page unload
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    paymentMonitor.stopAll();
  });
}
