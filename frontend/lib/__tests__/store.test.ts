import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

/**
 * #1264: the single wallet store. The wallet helpers are mocked so each
 * state-machine transition (unknown → unavailable/disconnected/connecting/
 * connected, locked wallet, account switch, rehydration) is driven
 * explicitly.
 */

const wallet = vi.hoisted(() => ({
  available: true,
  allowed: true,
  address: null as string | null,
  network: 'TESTNET' as 'TESTNET' | 'PUBLIC' | 'UNKNOWN',
  balances: [{ assetCode: 'XLM', balance: '42.5000000' }],
}));

vi.mock('../stellar', () => ({
  checkWalletConnection: vi.fn(async () => wallet.available),
  isWalletAllowed: vi.fn(async () => wallet.allowed),
  requestWalletAccess: vi.fn(async () => wallet.allowed),
  getUserPublicKey: vi.fn(async () => wallet.address),
  getWalletNetwork: vi.fn(async () => wallet.network),
  getConfiguredNetwork: () => 'TESTNET',
  getNetworkMismatch: (network: string, configured: string) =>
    network !== 'UNKNOWN' && network !== configured,
  getAccountBalance: vi.fn(async () => wallet.balances),
}));

import {
  getAccountBalance,
  getWalletNetwork,
  requestWalletAccess,
} from '../stellar';
import {
  WALLET_STORAGE_KEY,
  WALLET_WATCH_INTERVAL_MS,
  getActiveWalletWatcherCount,
  registerAccountScopedClearer,
  resetWalletStoreForTests,
  startWalletWatcher,
  useBalances,
  useNetworkMismatch,
  useWalletAddress,
  useWalletStore,
} from '../store';
import {
  clearSellerSession,
  readSellerSession,
  saveSellerSession,
} from '../seller-session';

const FIRST = 'GFIRSTWALLETADDRESS';
const SECOND = 'GSECONDWALLETADDRESS';

function state() {
  return useWalletStore.getState();
}

async function connectAs(address: string) {
  wallet.available = true;
  wallet.allowed = true;
  wallet.address = address;
  const result = await state().connect();
  expect(result).toBe(address);
  expect(state().status).toBe('connected');
  expect(state().address).toBe(address);
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetWalletStoreForTests();
  wallet.available = true;
  wallet.allowed = true;
  wallet.address = null;
  wallet.network = 'TESTNET';
  wallet.balances = [{ assetCode: 'XLM', balance: '42.5000000' }];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetWalletStoreForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('initial state and rehydration', () => {
  it('starts unknown with no address or balances (neutral UI)', () => {
    expect(state().status).toBe('unknown');
    expect(state().address).toBeNull();
    expect(state().balances).toEqual([]);
    expect(state().networkMismatch).toBe(false);
    expect(state().intentToStayConnected).toBe(false);
  });

  it('persists only the intent, never the address or balances', async () => {
    await connectAs(FIRST);

    const persisted = JSON.parse(
      window.localStorage.getItem(WALLET_STORAGE_KEY) ?? '{}',
    );
    expect(persisted.state).toEqual({ intentToStayConnected: true });
    expect(JSON.stringify(persisted)).not.toContain(FIRST);
    expect(JSON.stringify(persisted)).not.toContain('42.5');
  });

  it('migrates a legacy persisted wallet to intent only and re-reads the account', async () => {
    window.localStorage.setItem(
      WALLET_STORAGE_KEY,
      JSON.stringify({
        state: { publicKey: FIRST, balance: '999', connected: true },
        version: 0,
      }),
    );
    await useWalletStore.persist.rehydrate();

    // Intent survives; the remembered address/balance do not, and the app
    // does not claim to be connected before asking the wallet.
    expect(state().intentToStayConnected).toBe(true);
    expect(state().address).toBeNull();
    expect(state().balances).toEqual([]);
    expect(state().status).toBe('unknown');

    wallet.address = SECOND;
    await state().refreshWallet();
    expect(state().status).toBe('connected');
    expect(state().address).toBe(SECOND);
    await vi.waitFor(() => expect(state().balance).toBe('42.50'));
  });

  it('does not auto-connect when there is no intent, even if the site is allowed', async () => {
    wallet.address = FIRST;
    await state().refreshWallet();
    expect(state().status).toBe('disconnected');
    expect(state().address).toBeNull();
  });

  it('reconnects on load when intent was persisted', async () => {
    useWalletStore.setState({ intentToStayConnected: true });
    wallet.address = FIRST;
    await state().refreshWallet();
    expect(state().status).toBe('connected');
    expect(state().address).toBe(FIRST);
    expect(state().sellerSessionAddress).toBe(FIRST);
    await vi.waitFor(() =>
      expect(state().balancesLastRefreshedAt).not.toBeNull(),
    );
  });
});

describe('state machine', () => {
  it('reports unavailable when the extension is missing, then picks it up after install', async () => {
    wallet.available = false;
    await state().refreshWallet();
    expect(state().status).toBe('unavailable');
    expect(state().address).toBeNull();

    // Extension installed after the page loaded: the next probe finds it.
    wallet.available = true;
    wallet.address = FIRST;
    useWalletStore.setState({ intentToStayConnected: true });
    await state().refreshWallet();
    expect(state().status).toBe('connected');
    expect(state().address).toBe(FIRST);
  });

  it('connect prompts for access, adopts the account and reads balances', async () => {
    wallet.address = FIRST;
    const connecting = state().connect();
    expect(state().status).toBe('connecting');
    await expect(connecting).resolves.toBe(FIRST);
    expect(requestWalletAccess).toHaveBeenCalledTimes(1);
    expect(state().status).toBe('connected');
    expect(state().intentToStayConnected).toBe(true);
    expect(state().balances).toEqual([
      { assetCode: 'XLM', balance: '42.5000000' },
    ]);
    expect(state().balance).toBe('42.50');
  });

  it('connect failure leaves the wallet disconnected/unavailable with no intent', async () => {
    wallet.allowed = false;
    await expect(state().connect()).resolves.toBeNull();
    expect(state().status).toBe('disconnected');
    expect(state().intentToStayConnected).toBe(false);

    wallet.available = false;
    await expect(state().connect()).resolves.toBeNull();
    expect(state().status).toBe('unavailable');
    expect(state().intentToStayConnected).toBe(false);
  });

  it('tracks wallet network, configured network and mismatch', async () => {
    await connectAs(FIRST);
    expect(state().walletNetwork).toBe('TESTNET');
    expect(state().configuredNetwork).toBe('TESTNET');
    expect(state().networkMismatch).toBe(false);

    wallet.network = 'PUBLIC';
    await state().refreshWallet();
    expect(state().walletNetwork).toBe('PUBLIC');
    expect(state().networkMismatch).toBe(true);

    wallet.network = 'UNKNOWN';
    await state().refreshWallet();
    expect(state().networkMismatch).toBe(false);
  });

  it('explicit disconnect wipes intent and all account-scoped state, and the watcher does not reconnect', async () => {
    await connectAs(FIRST);
    const epoch = state().accountEpoch;

    state().disconnect();
    expect(state().status).toBe('disconnected');
    expect(state().address).toBeNull();
    expect(state().balances).toEqual([]);
    expect(state().balancesLastRefreshedAt).toBeNull();
    expect(state().sellerSessionAddress).toBeNull();
    expect(state().intentToStayConnected).toBe(false);
    expect(state().accountEpoch).toBe(epoch + 1);

    // The extension still allows the site, but intent was wiped.
    await state().refreshWallet();
    expect(state().status).toBe('disconnected');
    expect(state().address).toBeNull();
  });
});

describe('locked wallet', () => {
  it('does not flip a connected wallet to disconnected or wipe intent when locked', async () => {
    await connectAs(FIRST);

    // Locked: allowed, but the address can no longer be read.
    wallet.address = null;
    await state().refreshWallet();

    expect(state().status).toBe('connected');
    expect(state().address).toBe(FIRST);
    expect(state().intentToStayConnected).toBe(true);
    expect(state().balances).toEqual([
      { assetCode: 'XLM', balance: '42.5000000' },
    ]);

    // Unlocking resumes normal probing.
    wallet.address = FIRST;
    await state().refreshWallet();
    expect(state().status).toBe('connected');
  });

  it('stays neutral (unknown) on load with intent and a locked wallet', async () => {
    useWalletStore.setState({ intentToStayConnected: true });
    wallet.address = null;
    await state().refreshWallet();
    expect(state().status).toBe('unknown');
    expect(state().address).toBeNull();
    expect(state().intentToStayConnected).toBe(true);
  });
});

describe('account switch reset', () => {
  it('resets balances, seller session and epoch in one action and notifies clearers', async () => {
    await connectAs(FIRST);
    const clearer = vi.fn();
    const unregister = registerAccountScopedClearer(clearer);
    const epoch = state().accountEpoch;

    wallet.address = SECOND;
    wallet.balances = [{ assetCode: 'XLM', balance: '7.0000000' }];
    await state().refreshWallet();

    expect(state().address).toBe(SECOND);
    expect(state().sellerSessionAddress).toBe(SECOND);
    expect(state().accountEpoch).toBe(epoch + 1);
    expect(clearer).toHaveBeenCalledTimes(1);
    expect(clearer).toHaveBeenCalledWith({
      previousAddress: FIRST,
      nextAddress: SECOND,
    });
    // Balances are re-read for the new account, never carried over.
    await vi.waitFor(() => expect(state().balance).toBe('7.00'));

    unregister();
    wallet.address = FIRST;
    await state().refreshWallet();
    expect(clearer).toHaveBeenCalledTimes(1);
  });

  it('notifies clearers on disconnect so cached invoice data is dropped', async () => {
    await connectAs(FIRST);
    const clearer = vi.fn();
    registerAccountScopedClearer(clearer);
    state().disconnect();
    expect(clearer).toHaveBeenCalledWith({
      previousAddress: FIRST,
      nextAddress: null,
    });
  });

  it('drops a balance response for the previous account after a switch', async () => {
    await connectAs(FIRST);

    let resolveBalances: (value: typeof wallet.balances) => void = () => {};
    vi.mocked(getAccountBalance).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBalances = resolve;
        }),
    );
    const refresh = state().refreshBalances({ force: true });

    wallet.address = SECOND;
    wallet.balances = [{ assetCode: 'XLM', balance: '7.0000000' }];
    await state().refreshWallet();
    resolveBalances([{ assetCode: 'XLM', balance: '999.0000000' }]);
    await refresh;

    expect(state().address).toBe(SECOND);
    expect(state().balance).not.toBe('999.00');
  });
});

describe('balance refresh deduplication', () => {
  it('shares one in-flight refresh between concurrent callers', async () => {
    await connectAs(FIRST);
    vi.mocked(getAccountBalance).mockClear();

    await Promise.all([
      state().refreshBalances(),
      state().refreshBalances(),
      state().refreshBalances(),
    ]);
    expect(getAccountBalance).toHaveBeenCalledTimes(1);
    expect(state().balancesLastRefreshedAt).not.toBeNull();
  });

  it('force refresh after a payment re-reads instead of reusing the in-flight result', async () => {
    await connectAs(FIRST);
    vi.mocked(getAccountBalance).mockClear();

    await Promise.all([
      state().refreshBalances(),
      state().refreshBalances({ force: true }),
    ]);
    expect(getAccountBalance).toHaveBeenCalledTimes(2);
  });

  it('is a no-op when disconnected', async () => {
    await state().refreshBalances();
    expect(getAccountBalance).not.toHaveBeenCalled();
  });
});

describe('single watcher', () => {
  it('refcounts acquirers so there is never more than one watcher', async () => {
    vi.useFakeTimers();
    wallet.address = FIRST;
    useWalletStore.setState({ intentToStayConnected: true });

    const releaseA = startWalletWatcher();
    const releaseB = startWalletWatcher();
    const releaseC = startWalletWatcher();
    expect(getActiveWalletWatcherCount()).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    vi.mocked(getWalletNetwork).mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WALLET_WATCH_INTERVAL_MS);
    });
    // One tick, one network query — however many acquirers there are.
    expect(getWalletNetwork).toHaveBeenCalledTimes(1);

    releaseA();
    releaseB();
    expect(getActiveWalletWatcherCount()).toBe(1);
    releaseC();
    expect(getActiveWalletWatcherCount()).toBe(0);

    vi.mocked(getWalletNetwork).mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WALLET_WATCH_INTERVAL_MS * 3);
    });
    expect(getWalletNetwork).not.toHaveBeenCalled();
  });

  it('pauses while the tab is hidden and probes on becoming visible', async () => {
    vi.useFakeTimers();
    const release = startWalletWatcher();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    vi.mocked(getWalletNetwork).mockClear();

    Object.defineProperty(document, 'hidden', {
      value: true,
      configurable: true,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WALLET_WATCH_INTERVAL_MS * 3);
    });
    expect(getWalletNetwork).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', {
      value: false,
      configurable: true,
    });
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getWalletNetwork).toHaveBeenCalledTimes(1);
    release();
  });

  it('propagates an explicit disconnect from another tab via storage', async () => {
    await connectAs(FIRST);
    const release = startWalletWatcher();
    await act(async () => {});

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: WALLET_STORAGE_KEY,
          newValue: JSON.stringify({
            state: { intentToStayConnected: false },
            version: 1,
          }),
        }),
      );
    });

    expect(state().status).toBe('disconnected');
    expect(state().address).toBeNull();
    expect(state().intentToStayConnected).toBe(false);
    release();
  });
});

describe('selector hooks', () => {
  it('re-renders only when the selected slice changes', async () => {
    let addressRenders = 0;
    let mismatchRenders = 0;
    function AddressProbe() {
      addressRenders += 1;
      return createElement('div', null, useWalletAddress() ?? 'none');
    }
    function MismatchProbe() {
      mismatchRenders += 1;
      return createElement(
        'div',
        null,
        useNetworkMismatch() ? 'mismatch' : 'ok',
      );
    }
    function BalancesProbe() {
      const balances = useBalances();
      return createElement('div', null, `${balances.length} balances`);
    }

    render(
      createElement(
        'div',
        null,
        createElement(AddressProbe),
        createElement(MismatchProbe),
        createElement(BalancesProbe),
      ),
    );
    expect(screen.getByText('none')).toBeInTheDocument();
    const addressBaseline = addressRenders;
    const mismatchBaseline = mismatchRenders;

    // A balance-only change must not re-render address/mismatch selectors.
    act(() => {
      useWalletStore.setState({
        balances: [{ assetCode: 'XLM', balance: '1.0000000' }],
      });
    });
    expect(screen.getByText('1 balances')).toBeInTheDocument();
    expect(addressRenders).toBe(addressBaseline);
    expect(mismatchRenders).toBe(mismatchBaseline);

    act(() => {
      useWalletStore.setState({ networkMismatch: true });
    });
    expect(screen.getByText('mismatch')).toBeInTheDocument();
    expect(addressRenders).toBe(addressBaseline);
    expect(mismatchRenders).toBeGreaterThan(mismatchBaseline);
  });
});

describe('seller session token', () => {
  function signInAs(address: string) {
    saveSellerSession({
      account: address,
      token: 'test-token',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(readSellerSession(address)).not.toBeNull();
  }

  it('keeps the session when reconnecting the same wallet', async () => {
    signInAs(FIRST);
    await connectAs(FIRST);
    expect(readSellerSession(FIRST)).not.toBeNull();

    // Reload-style reconnect: intent persisted, account re-read.
    resetWalletStoreForTests();
    useWalletStore.setState({ intentToStayConnected: true });
    wallet.address = FIRST;
    await state().refreshWallet();
    expect(state().address).toBe(FIRST);
    expect(readSellerSession(FIRST)).not.toBeNull();
  });

  it('clears the session on an account switch', async () => {
    await connectAs(FIRST);
    signInAs(FIRST);

    wallet.address = SECOND;
    await state().refreshWallet();

    expect(state().address).toBe(SECOND);
    expect(readSellerSession()).toBeNull();
  });

  it('clears a previous account session when adopting a different wallet', async () => {
    signInAs(FIRST);
    await connectAs(SECOND);
    expect(readSellerSession()).toBeNull();
  });

  it('clears the session on explicit disconnect', async () => {
    await connectAs(FIRST);
    signInAs(FIRST);

    state().disconnect();
    expect(readSellerSession()).toBeNull();
  });

  it('keeps the session while the wallet is locked', async () => {
    await connectAs(FIRST);
    signInAs(FIRST);

    wallet.address = null;
    await state().refreshWallet();

    expect(state().status).toBe('connected');
    expect(readSellerSession(FIRST)).not.toBeNull();
    clearSellerSession();
  });
});
