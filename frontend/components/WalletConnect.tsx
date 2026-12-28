'use client';

import { t } from '@/lib/i18n/format';

import { useState, useEffect, useRef } from 'react';
import { localWalletAvailable, setLocalWallet } from '@/lib/dev-wallet';
import {
  useBalances,
  useConfiguredNetwork,
  useNetworkMismatch,
  useWalletAddress,
  useWalletNetwork,
  useWalletStatus,
  useWalletStore,
} from '@/lib/store';
import { paymentMonitor } from '@/lib/payment-monitor';
import type { StreamState } from '@/lib/account-stream-manager';
import { Wallet, LogOut, Loader2, ExternalLink, Bell, BellOff } from 'lucide-react';
import { toast } from 'sonner';
import { formatAddress } from '@/lib/utils';
import { explorerAccountUrl } from '@/lib/explorerUrl';
import {
  getActiveWalletAdapter,
  getAvailableWalletAdapters,
  selectWalletAdapter,
} from '@/lib/wallet/registry';
import type { WalletAdapter } from '@/lib/wallet/types';

const MONITORING_TITLES: Record<StreamState, string> = {
  idle: 'Monitoring active',
  connecting: 'Monitoring active (connecting)',
  live: 'Monitoring active',
  retrying: 'Monitoring active (reconnecting)',
  paused: 'Monitoring active (paused while hidden or offline)',
};

interface WalletConnectProps {
  onConnect?: (publicKey: string) => void;
  onConnectionFailure?: () => void;
}

/**
 * Wallet button/menu backed entirely by the single wallet store (#1264):
 * no local network polling, no remembered address/balance. While the store
 * is still probing (`unknown`) it renders a neutral checking state.
 */
export default function WalletConnect({ onConnect, onConnectionFailure }: WalletConnectProps = {}) {
  const [localAvailable, setLocalAvailable] = useState(false);
  useEffect(() => setLocalAvailable(localWalletAvailable()), []);
  const status = useWalletStatus();
  const publicKey = useWalletAddress();
  const balances = useBalances();
  const walletNetwork = useWalletNetwork();
  const configuredNetwork = useConfiguredNetwork();
  const networkMismatch = useNetworkMismatch();
  const connect = useWalletStore((state) => state.connect);
  const disconnect = useWalletStore((state) => state.disconnect);
  const refreshBalances = useWalletStore((state) => state.refreshBalances);

  const [monitoringActive, setMonitoringActive] = useState(false);
  const [dismissedMismatch, setDismissedMismatch] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<StreamState>('idle');
  const [availableAdapters, setAvailableAdapters] = useState<WalletAdapter[]>([]);
  const [selectedAdapterId, setSelectedAdapterId] = useState('freighter');
  const reportedWalletRef = useRef<string | null>(null);

  const connected = status === 'connected' && publicKey !== null;
  const xlm = balances.find((entry) => entry.assetCode === 'XLM');
  const balance = xlm ? Number.parseFloat(xlm.balance).toFixed(2) : null;
  const mismatchKey = `${walletNetwork}:${configuredNetwork}`;
  const showMismatch = networkMismatch && dismissedMismatch !== mismatchKey;

  useEffect(() => {
    let cancelled = false;
    void Promise.all([getAvailableWalletAdapters(), getActiveWalletAdapter()])
      .then(([available, active]) => {
        if (!cancelled) {
          setAvailableAdapters(available);
          setSelectedAdapterId(active.id);
        }
      })
      .catch((error) => console.error('Could not load wallet adapters:', error));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!connected || !publicKey) {
      reportedWalletRef.current = null;
      return;
    }
    if (onConnect && reportedWalletRef.current !== publicKey) {
      reportedWalletRef.current = publicKey;
      onConnect(publicKey);
    }
  }, [connected, publicKey, onConnect]);

  // Incoming-payment monitoring follows the connected account: an account
  // switch stops the previous account's stream (effect cleanup) and starts
  // the new one. A payment event triggers a deduplicated balance refresh.
  useEffect(() => {
    if (!connected || !publicKey) {
      setMonitoringActive(false);
      return;
    }
    if (!paymentMonitor.isMonitoring(publicKey)) {
      paymentMonitor.startMonitoring(publicKey, () => {
        void refreshBalances({ force: true });
      });
    }
    setMonitoringActive(true);
    return () => {
      paymentMonitor.stopMonitoring(publicKey);
    };
  }, [connected, publicKey, refreshBalances]);

  // Connection state of the shared payments stream, for the bell's tooltip.
  useEffect(() => {
    if (!publicKey) {
      setStreamState('idle');
      return;
    }
    setStreamState(paymentMonitor.getState(publicKey));
    return paymentMonitor.onStateChange(publicKey, setStreamState);
  }, [publicKey]);

  const handleConnect = async () => {
    const key = await connect();
    if (key) {
      reportedWalletRef.current = key;
      toast.success(t('ui.wallet.connected.b67733'));
      onConnect?.(key);
    } else {
      toast.error(t('ui.failed.to.connect.install.freighter.wallet.239ae8'));
      onConnectionFailure?.();
    }
  };

  const handleDisconnect = () => {
    if (publicKey) {
      paymentMonitor.stopMonitoring(publicKey);
    }
    setMonitoringActive(false);
    // Store disconnect also clears the seller session and dev wallet seed.
    disconnect();
    toast.info(t('ui.wallet.disconnected.fa03ea'));
  };

  const toggleMonitoring = () => {
    if (!publicKey) return;
    if (monitoringActive) {
      paymentMonitor.stopMonitoring(publicKey);
      setMonitoringActive(false);
      toast.info(t('ui.monitoring.paused.da15e4'));
    } else {
      paymentMonitor.startMonitoring(publicKey, () => {
        void refreshBalances({ force: true });
      });
      setMonitoringActive(true);
    }
  };

  const openExplorer = () => {
    if (!publicKey) return;
    window.open(explorerAccountUrl(publicKey), '_blank');
  };

  if (connected && publicKey) {
    return (
      <div className="flex items-center gap-2">
        {showMismatch && (
          <div role="alert" className="flex items-center gap-2 mb-2 px-3 py-2 bg-red-100 border border-red-200 rounded-lg text-sm text-red-800">
            <span>
              Network mismatch: wallet is on {walletNetwork}, but the API is configured for {configuredNetwork}.
            </span>
            <button
              type="button"
              onClick={() => setDismissedMismatch(mismatchKey)}
              className="ms-2 text-red-600 hover:underline"
            >
              {t('ui.dismiss.70afe9')}
            </button>
          </div>
        )}
        {/* Balance */}
        <div className="hidden md:flex flex-col items-end me-2">
          <span className="text-xs text-gray-500 font-medium">{t('ui.balance.90eef6')}</span>
          <span className="text-sm font-semibold text-gray-900">
            {balance === null ? '—' : `${balance} XLM`}
          </span>
        </div>

        {/* Address */}
        <button
          onClick={openExplorer}
          className="hidden sm:flex items-center gap-2 px-3 py-2 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors"
          aria-label={t('ui.view.wallet.on.stellar.explorer.b1c0fd')}
        >
          <Wallet className="w-4 h-4 text-cyan-600" />
          <span className="text-sm font-mono text-gray-900">{formatAddress(publicKey, 4)}</span>
          <ExternalLink className="w-3 h-3 text-gray-500" />
        </button>

        {/* Mobile view */}
        <button
          onClick={openExplorer}
          className="sm:hidden p-2 bg-gray-100 hover:bg-gray-200 rounded-lg"
          aria-label={t('ui.view.wallet.on.stellar.explorer.b1c0fd')}
        >
          <Wallet className="w-5 h-5 text-cyan-600" />
        </button>

        {/* Monitoring Toggle */}
        <button
          onClick={toggleMonitoring}
          className={`p-2 rounded-lg transition-colors ${
            monitoringActive
              ? 'text-green-600 bg-green-50 hover:bg-green-100'
              : 'text-gray-500 bg-gray-100 hover:bg-gray-200'
          }`}
          title={monitoringActive ? MONITORING_TITLES[streamState] : 'Start monitoring'}
          aria-label={monitoringActive ? 'Monitoring active' : 'Start monitoring'}
        >
          {monitoringActive ? <Bell className="w-5 h-5" /> : <BellOff className="w-5 h-5" />}
        </button>

        {/* Disconnect */}
        <button
          onClick={handleDisconnect}
          className="p-2 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
          title={t('ui.disconnect.wallet.5071a7')}
          aria-label={t('ui.disconnect.wallet.5071a7')}
        >
          <LogOut className="w-5 h-5" />
        </button>
      </div>
    );
  }

  const checking = status === 'unknown' || status === 'connecting';
  if (localAvailable) {
    return (
      <form className="flex flex-wrap gap-2" onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        try {
          setLocalWallet(String(data.get('localSeed') ?? ''));
          form.reset();
          void handleConnect();
        } catch (error) {
          toast.error(error instanceof Error ? error.message : t('devWallet.connectFailed'));
        }
      }}>
        <input type="password" name="localSeed" required autoComplete="off"
          aria-label={t('devWallet.seedLabel')} placeholder={t('devWallet.seedLabel')}
          className="input" />
        <button type="submit" disabled={status === 'connecting'} className="btn btn-primary">
          {t('devWallet.connect')}
        </button>
      </form>
    );
  }

  return (
    <div className="flex items-center gap-2">
      {availableAdapters.length > 1 && (
        <select
          aria-label={t('wallet.choose')}
          className="input max-w-48 py-2 text-sm"
          value={selectedAdapterId}
          disabled={checking}
          onChange={(event) => {
            const id = event.target.value;
            void selectWalletAdapter(id)
              .then(() => {
                setSelectedAdapterId(id);
                return useWalletStore.getState().refreshWallet({ force: true });
              })
              .catch((error) => toast.error(error instanceof Error ? error.message : 'Could not select wallet'));
          }}
        >
          {availableAdapters.map((adapter) => (
            <option key={adapter.id} value={adapter.id}>
              {adapter.name}
            </option>
          ))}
        </select>
      )}
      <button
        onClick={handleConnect}
        disabled={checking}
        aria-busy={checking}
        aria-label={
          checking
            ? status === 'connecting'
              ? t('ui.connecting.b98e3f')
              : 'Checking wallet...'
            : t('ui.connect.wallet.234d7c')
        }
        className="btn btn-primary flex items-center gap-2"
      >
        {checking ? (
          <>
            <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
            <span className="hidden sm:inline">
              {status === 'connecting' ? t('ui.connecting.b98e3f') : 'Checking wallet...'}
            </span>
          </>
        ) : (
          <>
            <Wallet className="w-5 h-5" />
            <span className="hidden sm:inline">{t('ui.connect.wallet.234d7c')}</span>
          </>
        )}
      </button>
    </div>
  );
}
