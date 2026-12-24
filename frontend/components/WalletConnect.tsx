'use client';

import { t } from '@/lib/i18n/format';

import { useState, useEffect, useRef } from 'react';
import {
  checkWalletConnection,
  requestWalletAccess,
  getUserPublicKey,
  getAccountBalance,
  getConfiguredNetwork,
  getNetworkMismatch,
  getWalletNetwork,
  type WalletNetwork,
} from '@/lib/stellar';
import { clearLocalWallet, localWalletAvailable, setLocalWallet } from '@/lib/dev-wallet';
import { useWalletStore } from '@/lib/store';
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

export default function WalletConnect({ onConnect, onConnectionFailure }: WalletConnectProps = {}) {
  const [localAvailable, setLocalAvailable] = useState(false);
  useEffect(() => setLocalAvailable(localWalletAvailable()), []);
  const [loading, setLoading] = useState(false);
  const [monitoringActive, setMonitoringActive] = useState(false);
  const [streamState, setStreamState] = useState<StreamState>('idle');
  const [walletNetwork, setWalletNetwork] = useState<WalletNetwork>('UNKNOWN');
  const [networkMismatch, setNetworkMismatch] = useState(false);
  const [availableAdapters, setAvailableAdapters] = useState<WalletAdapter[]>([]);
  const [selectedAdapterId, setSelectedAdapterId] = useState('freighter');
  const reportedWalletRef = useRef<string | null>(null);
  const configuredNetwork = getConfiguredNetwork();
  const { publicKey, balance, connected, setWallet, updateBalance, disconnect } = useWalletStore();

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

  useEffect(() => {
    let cancelled = false;
    const recheckNetwork = async () => {
      if (!connected || !publicKey) {
        if (!cancelled) setNetworkMismatch(false);
        return;
      }
      const wallet = await getWalletNetwork();
      if (!cancelled) {
        setWalletNetwork(wallet);
        setNetworkMismatch(getNetworkMismatch(wallet, configuredNetwork));
      }
    };
    void recheckNetwork();
    const interval = window.setInterval(recheckNetwork, 500);
    window.addEventListener('focus', recheckNetwork);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener('focus', recheckNetwork);
    };
  }, [connected, publicKey, configuredNetwork]);

  useEffect(() => {
    if (connected && publicKey && !paymentMonitor.isMonitoring(publicKey)) {
      paymentMonitor.startMonitoring(publicKey, () => loadBalance(publicKey));
      setMonitoringActive(true);
    }

    return () => {
      if (publicKey) {
        paymentMonitor.stopMonitoring(publicKey);
      }
    };
  }, [connected, publicKey]);

  // Connection state of the shared payments stream, for the bell's tooltip.
  useEffect(() => {
    if (!publicKey) {
      setStreamState('idle');
      return;
    }
    setStreamState(paymentMonitor.getState(publicKey));
    return paymentMonitor.onStateChange(publicKey, setStreamState);
  }, [publicKey]);

  const loadBalance = async (key: string) => {
    try {
      const balances = await getAccountBalance(key);
      const xlmBalance = balances.find((b) => b.assetCode === 'XLM');
      const balanceStr = xlmBalance ? parseFloat(xlmBalance.balance).toFixed(2) : '0.00';
      setWallet(key, balanceStr);
    } catch (error: any) {
      if (error.message?.includes('Not Found') || error.response?.status === 404) {
        setWallet(key, '0.00');
        toast.warning(t('ui.account.needs.funding.b95f83'));
      }
    }
  };

  const handleConnect = async () => {
    setLoading(true);
    try {
      const allowed = await requestWalletAccess();
      if (allowed) {
        const key = await getUserPublicKey();
        if (key) {
          await loadBalance(key);
          reportedWalletRef.current = key;
          toast.success(t('ui.wallet.connected.b67733'));
          onConnect?.(key);
        } else {
          onConnectionFailure?.();
        }
      } else {
        toast.error(t('ui.access.denied.64343a'));
        onConnectionFailure?.();
      }
    } catch (error: any) {
      toast.error(t('ui.failed.to.connect.install.freighter.wallet.239ae8'));
      onConnectionFailure?.();
    } finally {
      setLoading(false);
    }
  };

  const handleDisconnect = () => {
    if (publicKey) {
      paymentMonitor.stopMonitoring(publicKey);
    }
    setMonitoringActive(false);
    clearLocalWallet();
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
      paymentMonitor.startMonitoring(publicKey, () => loadBalance(publicKey));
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
        {networkMismatch && (
          <div role="alert" className="flex items-center gap-2 mb-2 px-3 py-2 bg-red-100 border border-red-200 rounded-lg text-sm text-red-800">
            <span>
              Network mismatch: wallet is on {walletNetwork}, but the API is configured for {configuredNetwork}.
            </span>
            <button
              type="button"
              onClick={() => setNetworkMismatch(false)}
              className="ms-2 text-red-600 hover:underline"
            >
              {t('ui.dismiss.70afe9')}
            </button>
          </div>
        )}
        {/* Balance */}
        <div className="hidden md:flex flex-col items-end me-2">
          <span className="text-xs text-gray-500 font-medium">{t('ui.balance.90eef6')}</span>
          <span className="text-sm font-semibold text-gray-900">{balance} XLM</span>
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
        <button type="submit" disabled={loading} className="btn btn-primary">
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
          disabled={loading}
          onChange={(event) => {
            const id = event.target.value;
            void selectWalletAdapter(id)
              .then(() => setSelectedAdapterId(id))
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
        disabled={loading}
        aria-busy={loading}
        aria-label={t('ui.connect.wallet.234d7c')}
        className="btn btn-primary flex items-center gap-2"
      >
        {loading ? (
          <>
            <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
            <span className="hidden sm:inline">{t('ui.connecting.b98e3f')}</span>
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
