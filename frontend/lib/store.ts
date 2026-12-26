'use client';

/**
 * The single wallet store (#1264).
 *
 * Wallet, network and session state used to be scattered: the persisted
 * store remembered an address and balance across reloads, three components
 * each polled the wallet network every 500 ms, and the pay/invoice pages
 * kept their own `userWallet`. An account switch in the extension was
 * noticed by some components and not others.
 *
 * Now this store is the only source of truth:
 *
 * - `status` is a small state machine: `unknown` (not probed yet — render a
 *   neutral UI), `unavailable` (no extension), `disconnected`,
 *   `connecting`, `connected`.
 * - Only the user's *intent* to stay connected is persisted. Address and
 *   balances are re-read from the wallet on load, so a reload never claims
 *   to be connected with a remembered balance.
 * - One refcounted watcher (started by any selector hook below) probes the
 *   wallet on a single interval, paused while the tab is hidden. Mounting
 *   any number of components — including under React strict mode — still
 *   results in exactly one watcher and one network query per tick.
 * - An account change resets all account-scoped state in one action
 *   (balances, seller session, `accountEpoch`) and synchronously notifies
 *   clearers registered with {@link registerAccountScopedClearer}, which is
 *   how cached invoice data drops the previous account's entries.
 *   In-progress forms key off the address/`accountEpoch` change. The
 *   seller sign-in token (lib/seller-session.ts) belongs to one wallet:
 *   it is cleared in the same action unless it was issued for the new
 *   address, and on explicit disconnect.
 * - Balance refresh is explicit (connect, account switch, payment events,
 *   user actions) and deduplicated while a refresh is in flight.
 *
 * Edge cases:
 * - Extension installed after load: the watcher keeps probing while
 *   `unavailable`, so it is picked up without a reload.
 * - Locked wallet: allowance/address reads fail indeterminately. That never
 *   flips a connected wallet to `disconnected` and never wipes the intent;
 *   with intent but no readable address the status stays `unknown`
 *   (neutral) until the wallet is unlocked.
 * - Two tabs sharing `localStorage`: only the boolean intent is shared, so
 *   tabs cannot clobber each other's address/balances. A `storage` event
 *   propagates an explicit disconnect/connect intent between tabs.
 * - SSR: creating the store and rendering selectors never touches
 *   `window`/`localStorage`; the watcher only starts from an effect.
 */

import { useEffect } from 'react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import {
  checkWalletConnection,
  getAccountBalance,
  getConfiguredNetwork,
  getNetworkMismatch,
  getUserPublicKey,
  getWalletNetwork,
  isWalletAllowed,
  requestWalletAccess,
  type WalletNetwork,
} from './stellar';
import { clearSellerSession, readSellerSession } from './seller-session';
import { clearLocalWallet } from './dev-wallet';

export type WalletStatus =
  | 'unknown'
  | 'unavailable'
  | 'disconnected'
  | 'connecting'
  | 'connected';

export interface WalletBalance {
  assetCode: string;
  assetIssuer?: string;
  balance: string;
}

export interface AccountChange {
  previousAddress: string | null;
  nextAddress: string | null;
}

/**
 * Drops account-scoped data (cached invoices, forms, …) belonging to the
 * previous account. Registered clearers run synchronously inside the single
 * account-change/disconnect action. Returns an unregister function.
 */
export type AccountScopedClearer = (change: AccountChange) => void;

const accountScopedClearers = new Set<AccountScopedClearer>();

export function registerAccountScopedClearer(
  clearer: AccountScopedClearer,
): () => void {
  accountScopedClearers.add(clearer);
  return () => {
    accountScopedClearers.delete(clearer);
  };
}

function notifyAccountScopedClearers(change: AccountChange): void {
  for (const clearer of [...accountScopedClearers]) {
    try {
      clearer(change);
    } catch (error) {
      // One broken clearer must not stop the account switch itself.
      console.error('Account-scoped clearer failed:', error);
    }
  }
}

export interface WalletState {
  status: WalletStatus;
  address: string | null;
  walletNetwork: WalletNetwork;
  configuredNetwork: Exclude<WalletNetwork, 'UNKNOWN'>;
  networkMismatch: boolean;
  balances: WalletBalance[];
  /** When balances were last read from Horizon (epoch ms). */
  balancesLastRefreshedAt: number | null;
  /** When the wallet snapshot (status/address/network) last changed. */
  walletLastRefreshedAt: number | null;
  /**
   * The address seller-scoped API calls act as. The seller session token
   * itself lives in lib/seller-session.ts; this mirror is reset in the
   * same action that clears that token on an account change/disconnect.
   */
  sellerSessionAddress: string | null;
  /** Bumps on every account change/disconnect; forms and caches key off it. */
  accountEpoch: number;
  /** The only persisted field. */
  intentToStayConnected: boolean;

  /** @deprecated Derived alias of `address`; prefer `useWalletAddress`. */
  publicKey: string | null;
  /** @deprecated Derived alias of `status === 'connected'`. */
  connected: boolean;
  /** @deprecated Derived XLM balance string; prefer `useBalances`. */
  balance: string;

  /** Prompt for wallet access and adopt the account. Returns its address. */
  connect: () => Promise<string | null>;
  /** Explicit disconnect: wipes intent and all account-scoped state. */
  disconnect: () => void;
  /**
   * One watcher probe: availability, allowance, address and network.
   * Deduplicated while in flight; `force` waits for the in-flight probe and
   * then probes again (used right after access is granted).
   */
  refreshWallet: (options?: { force?: boolean }) => Promise<void>;
  /**
   * Re-read balances for the connected address. Deduplicated while in
   * flight; `force` (e.g. after a payment settles) waits and re-reads.
   */
  refreshBalances: (options?: { force?: boolean }) => Promise<void>;
  /**
   * Adopt a wallet the user just granted access to outside `connect`
   * (e.g. the pay flow) as the connected account.
   */
  syncConnectedWallet: () => Promise<string | null>;

  /** @deprecated Prefer `connect`/`refreshWallet`. Kept for compatibility. */
  setWallet: (publicKey: string, balance: string) => void;
  /** @deprecated Prefer `refreshBalances`. Kept for compatibility. */
  updateBalance: (balance: string) => void;
}

export const WALLET_STORAGE_KEY = 'wallet-storage';
export const WALLET_WATCH_INTERVAL_MS = 1000;

const configuredNetwork = (): Exclude<WalletNetwork, 'UNKNOWN'> =>
  typeof getConfiguredNetwork === 'function' ? getConfiguredNetwork() : 'TESTNET';

function xlmBalanceString(balances: WalletBalance[]): string {
  const xlm = balances.find((entry) => entry.assetCode === 'XLM');
  if (!xlm) return '0';
  const parsed = Number.parseFloat(xlm.balance);
  return Number.isFinite(parsed) ? parsed.toFixed(2) : '0';
}

/** Keep the deprecated derived fields in sync in every transition. */
function derived(
  status: WalletStatus,
  address: string | null,
  balances: WalletBalance[],
): Pick<WalletState, 'publicKey' | 'connected' | 'balance'> {
  return {
    publicKey: address,
    connected: status === 'connected' && address !== null,
    balance: xlmBalanceString(balances),
  };
}

/** The account-scoped slice, reset as one unit on switch/disconnect. */
function clearedAccountScope(): Pick<
  WalletState,
  'balances' | 'balancesLastRefreshedAt' | 'sellerSessionAddress'
> {
  return {
    balances: [],
    balancesLastRefreshedAt: null,
    sellerSessionAddress: null,
  };
}

let probePromise: Promise<void> | null = null;
let balancePromise: Promise<void> | null = null;
let balancePromiseAddress: string | null = null;
let connectPromise: Promise<string | null> | null = null;

interface Watcher {
  refCount: number;
  intervalId: number | null;
  onFocus: (() => void) | null;
  onVisibilityChange: (() => void) | null;
  onStorage: ((event: StorageEvent) => void) | null;
}

const watcher: Watcher = {
  refCount: 0,
  intervalId: null,
  onFocus: null,
  onVisibilityChange: null,
  onStorage: null,
};

const ssrSafeStorage = createJSONStorage<{ intentToStayConnected: boolean }>(
  () =>
    typeof window === 'undefined'
      ? {
          getItem: () => null,
          setItem: () => undefined,
          removeItem: () => undefined,
        }
      : window.localStorage,
);

export const useWalletStore = create<WalletState>()(
  persist(
    (set, get) => {
      /**
       * The single account-change action: swap the address and reset every
       * account-scoped slice in one `set`, then notify registered clearers
       * (cached invoice data registers here) synchronously.
       */
      const applyAccountChange = (
        nextAddress: string | null,
        patch: Partial<WalletState>,
      ): void => {
        const previousAddress = get().address;
        const changed = previousAddress !== nextAddress;
        // A seller session belongs to one wallet: switching accounts (or
        // adopting a different one) ends it, unless it was issued for the
        // new address (e.g. reconnecting the same wallet after a reload).
        // A locked wallet never reaches this action, so its session
        // survives; neither does a no-account probe or a failed connect
        // wipe it — explicit disconnect clears it in `disconnect` below.
        if (
          (changed || nextAddress !== null) &&
          readSellerSession() &&
          !readSellerSession(nextAddress)
        ) {
          clearSellerSession();
        }
        set({
          ...clearedAccountScope(),
          ...(changed
            ? { accountEpoch: get().accountEpoch + 1 }
            : null),
          ...patch,
          address: nextAddress,
          sellerSessionAddress:
            patch.status === 'connected' ? nextAddress : null,
          ...derived(
            patch.status ?? get().status,
            nextAddress,
            patch.balances ?? [],
          ),
        });
        if (changed && previousAddress !== null) {
          notifyAccountScopedClearers({ previousAddress, nextAddress });
        }
      };

      const refreshWallet = async (options?: {
        force?: boolean;
      }): Promise<void> => {
        if (typeof window === 'undefined') return;
        if (probePromise) {
          await probePromise;
          if (!options?.force) return;
          return refreshWallet();
        }

        probePromise = (async () => {
          try {
            const available =
              typeof checkWalletConnection === 'function'
                ? await checkWalletConnection().catch(() => false)
                : false;
            const configured = configuredNetwork();

            if (!available) {
              // No extension (yet). Intent survives so installing it later
              // reconnects; any remembered account is dropped.
              const state = get();
              if (state.status !== 'unavailable' || state.address !== null) {
                applyAccountChange(null, {
                  status: 'unavailable',
                  walletNetwork: 'UNKNOWN',
                  configuredNetwork: configured,
                  networkMismatch: false,
                  walletLastRefreshedAt: Date.now(),
                });
              }
              return;
            }

            const [allowed, walletNetwork] = await Promise.all([
              typeof isWalletAllowed === 'function'
                ? isWalletAllowed().catch(() => false)
                : Promise.resolve(false),
              typeof getWalletNetwork === 'function'
                ? getWalletNetwork().catch((): WalletNetwork => 'UNKNOWN')
                : Promise.resolve<WalletNetwork>('UNKNOWN'),
            ]);
            const networkMismatch =
              typeof getNetworkMismatch === 'function'
                ? getNetworkMismatch(walletNetwork, configured)
                : walletNetwork !== 'UNKNOWN' && walletNetwork !== configured;

            const state = get();
            const shouldAutoConnect =
              state.intentToStayConnected ||
              state.status === 'connected' ||
              state.status === 'connecting';

            if (!allowed || !shouldAutoConnect) {
              // Either the site is not allowed, or the user explicitly
              // disconnected in the app (intent wiped) even though the
              // extension still allows the site. Never auto-reconnect.
              if (state.status !== 'disconnected' || state.address !== null) {
                applyAccountChange(null, {
                  status: 'disconnected',
                  walletNetwork,
                  configuredNetwork: configured,
                  networkMismatch,
                  walletLastRefreshedAt: Date.now(),
                });
              } else if (
                state.walletNetwork !== walletNetwork ||
                state.networkMismatch !== networkMismatch ||
                state.configuredNetwork !== configured
              ) {
                set({
                  walletNetwork,
                  configuredNetwork: configured,
                  networkMismatch,
                  walletLastRefreshedAt: Date.now(),
                });
              }
              return;
            }

            const address =
              typeof getUserPublicKey === 'function'
                ? await getUserPublicKey().catch(() => null)
                : null;

            if (!address) {
              // Locked (or otherwise indeterminate): do not flip to
              // disconnected, do not wipe intent, keep any known account.
              // With no known account yet the UI stays neutral (`unknown`)
              // until the wallet is unlocked and a later tick reads it.
              const current = get();
              set({
                status:
                  current.status === 'connected' ? 'connected' : 'unknown',
                walletNetwork,
                configuredNetwork: configured,
                networkMismatch,
                walletLastRefreshedAt: Date.now(),
                ...derived(current.status, current.address, current.balances),
              });
              return;
            }

            const current = get();
            if (address !== current.address) {
              applyAccountChange(address, {
                status: 'connected',
                intentToStayConnected: true,
                walletNetwork,
                configuredNetwork: configured,
                networkMismatch,
                walletLastRefreshedAt: Date.now(),
              });
              void get().refreshBalances();
              return;
            }

            if (
              current.status !== 'connected' ||
              current.walletNetwork !== walletNetwork ||
              current.networkMismatch !== networkMismatch ||
              current.configuredNetwork !== configured ||
              !current.intentToStayConnected
            ) {
              set({
                status: 'connected',
                intentToStayConnected: true,
                sellerSessionAddress: address,
                walletNetwork,
                configuredNetwork: configured,
                networkMismatch,
                walletLastRefreshedAt: Date.now(),
                ...derived('connected', address, current.balances),
              });
            }
            if (get().balancesLastRefreshedAt === null) {
              void get().refreshBalances();
            }
          } catch (error) {
            // A failed probe is indeterminate (locked wallet, extension
            // hiccup): keep status, account and intent exactly as they are.
            console.error('Wallet probe failed:', error);
          } finally {
            probePromise = null;
          }
        })();

        return probePromise;
      };

      const refreshBalances = async (options?: {
        force?: boolean;
      }): Promise<void> => {
        const { address, status } = get();
        if (!address || status !== 'connected') return;

        if (balancePromise && balancePromiseAddress === address) {
          await balancePromise;
          if (!options?.force) return;
          return refreshBalances();
        }

        balancePromiseAddress = address;
        balancePromise = (async () => {
          try {
            const balances = await getAccountBalance(address);
            // Account switched while Horizon answered: the previous
            // account's balances must never land under the new address.
            if (get().address !== address) return;
            const next = balances.map((entry) => ({
              assetCode: entry.assetCode,
              balance: entry.balance,
            }));
            set({
              balances: next,
              balancesLastRefreshedAt: Date.now(),
              ...derived(get().status, address, next),
            });
          } catch (error) {
            // Keep the last known balances; a Horizon failure is not a
            // wallet disconnect. (Unfunded accounts read as 0 XLM inside
            // getAccountBalance.)
            console.error('Balance refresh failed:', error);
          } finally {
            if (balancePromiseAddress === address) {
              balancePromise = null;
              balancePromiseAddress = null;
            }
          }
        })();

        return balancePromise;
      };

      return {
        status: 'unknown',
        address: null,
        walletNetwork: 'UNKNOWN',
        configuredNetwork: configuredNetwork(),
        networkMismatch: false,
        balances: [],
        balancesLastRefreshedAt: null,
        walletLastRefreshedAt: null,
        sellerSessionAddress: null,
        accountEpoch: 0,
        intentToStayConnected: false,
        ...derived('unknown', null, []),

        connect: async () => {
          if (connectPromise) return connectPromise;
          connectPromise = (async () => {
            const previous = get();
            set({
              status: 'connecting',
              ...derived('connecting', previous.address, previous.balances),
            });
            try {
              const allowed =
                typeof requestWalletAccess === 'function'
                  ? await requestWalletAccess().catch(() => false)
                  : false;
              if (!allowed) {
                const available =
                  typeof checkWalletConnection === 'function'
                    ? await checkWalletConnection().catch(() => false)
                    : false;
                applyAccountChange(null, {
                  status: available ? 'disconnected' : 'unavailable',
                  intentToStayConnected: false,
                  networkMismatch: false,
                  walletLastRefreshedAt: Date.now(),
                });
                return null;
              }
              set({ intentToStayConnected: true });
              await refreshWallet({ force: true });
              const state = get();
              if (state.status === 'connected' && state.address) {
                await refreshBalances();
                return state.address;
              }
              return null;
            } finally {
              connectPromise = null;
            }
          })();
          return connectPromise;
        },

        disconnect: () => {
          // Explicit disconnect also drops the Compose dev wallet seed
          // and the seller session, even if no account was adopted yet.
          clearLocalWallet();
          clearSellerSession();
          applyAccountChange(null, {
            status: 'disconnected',
            intentToStayConnected: false,
            networkMismatch: false,
            walletLastRefreshedAt: Date.now(),
          });
        },

        refreshWallet,
        refreshBalances,

        syncConnectedWallet: async () => {
          set({ intentToStayConnected: true });
          await refreshWallet({ force: true });
          const state = get();
          if (state.status === 'connected' && state.address) {
            await refreshBalances();
            return state.address;
          }
          return null;
        },

        setWallet: (publicKey, balance) => {
          const balances = [{ assetCode: 'XLM', balance }];
          if (get().address !== publicKey) {
            applyAccountChange(publicKey, {
              status: 'connected',
              intentToStayConnected: true,
              balances,
              balancesLastRefreshedAt: Date.now(),
              walletLastRefreshedAt: Date.now(),
            });
          } else {
            if (readSellerSession() && !readSellerSession(publicKey)) {
              clearSellerSession();
            }
            set({
              status: 'connected',
              intentToStayConnected: true,
              sellerSessionAddress: publicKey,
              balances,
              balancesLastRefreshedAt: Date.now(),
              ...derived('connected', publicKey, balances),
            });
          }
        },

        updateBalance: (balance) => {
          const state = get();
          if (!state.address) return;
          const balances = [
            { assetCode: 'XLM', balance },
            ...state.balances.filter((entry) => entry.assetCode !== 'XLM'),
          ];
          set({
            balances,
            balancesLastRefreshedAt: Date.now(),
            ...derived(state.status, state.address, balances),
          });
        },
      };
    },
    {
      name: WALLET_STORAGE_KEY,
      version: 1,
      storage: ssrSafeStorage,
      // Only the intent survives a reload — never the address or balances.
      partialize: (state) => ({
        intentToStayConnected: state.intentToStayConnected,
      }),
      migrate: (persisted: unknown) => {
        // v0 persisted { publicKey, balance, connected }. A previously
        // connected wallet keeps its intent; the remembered address and
        // balance are dropped and re-read from the wallet.
        const legacy = persisted as
          | { connected?: unknown; intentToStayConnected?: unknown }
          | null
          | undefined;
        return {
          intentToStayConnected:
            legacy?.intentToStayConnected === true ||
            legacy?.connected === true,
        };
      },
      onRehydrateStorage: () => (state) => {
        // If intent arrives after the watcher already probed, probe again
        // so a returning user reconnects without waiting for the next tick.
        if (state?.intentToStayConnected && watcher.refCount > 0) {
          void state.refreshWallet();
        }
      },
    },
  ),
);

/* ── The single watcher ─────────────────────────────────────────────────── */

/** 0 or 1 — there is never more than one wallet watcher. */
export function getActiveWalletWatcherCount(): number {
  return watcher.intervalId === null ? 0 : 1;
}

/**
 * Acquire the shared wallet watcher. The first acquirer starts the single
 * interval (plus focus/visibility/storage listeners); the last release
 * stops it. Safe under React strict mode's mount/unmount/remount and on
 * the server (a no-op there).
 */
export function startWalletWatcher(): () => void {
  if (typeof window === 'undefined') return () => undefined;

  watcher.refCount += 1;
  if (watcher.refCount === 1) {
    const probe = () => {
      void useWalletStore.getState().refreshWallet();
    };
    probe();
    watcher.intervalId = window.setInterval(() => {
      // Visibility pause: a hidden tab does not poll the wallet; becoming
      // visible probes immediately instead.
      if (typeof document !== 'undefined' && document.hidden) return;
      probe();
    }, WALLET_WATCH_INTERVAL_MS);
    watcher.onFocus = probe;
    watcher.onVisibilityChange = () => {
      if (document.visibilityState === 'visible') probe();
    };
    watcher.onStorage = (event: StorageEvent) => {
      if (event.key !== WALLET_STORAGE_KEY || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as {
          state?: { intentToStayConnected?: unknown };
        };
        const intent = parsed.state?.intentToStayConnected;
        if (typeof intent !== 'boolean') return;
        const state = useWalletStore.getState();
        if (intent === state.intentToStayConnected) return;
        if (!intent) {
          // Another tab explicitly disconnected.
          state.disconnect();
        } else {
          useWalletStore.setState({ intentToStayConnected: true });
          probe();
        }
      } catch {
        // Another tab's storage payload is not ours to interpret further.
      }
    };
    window.addEventListener('focus', watcher.onFocus);
    document.addEventListener('visibilitychange', watcher.onVisibilityChange);
    window.addEventListener('storage', watcher.onStorage);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    watcher.refCount = Math.max(0, watcher.refCount - 1);
    if (watcher.refCount === 0) {
      if (watcher.intervalId !== null) {
        window.clearInterval(watcher.intervalId);
        watcher.intervalId = null;
      }
      if (watcher.onFocus) window.removeEventListener('focus', watcher.onFocus);
      if (watcher.onVisibilityChange) {
        document.removeEventListener(
          'visibilitychange',
          watcher.onVisibilityChange,
        );
      }
      if (watcher.onStorage) {
        window.removeEventListener('storage', watcher.onStorage);
      }
      watcher.onFocus = null;
      watcher.onVisibilityChange = null;
      watcher.onStorage = null;
    }
  };
}

/** Keep the shared watcher alive while the calling component is mounted. */
export function useWalletWatcher(): void {
  useEffect(() => startWalletWatcher(), []);
}

/* ── Selector hooks ─────────────────────────────────────────────────────── */
/* Each hook also keeps the single watcher alive, so any component reading
 * wallet state notices account/network changes — even on pages where no
 * WalletConnect button is mounted (e.g. the connected dashboard). Zustand
 * selectors mean a component re-renders only when its slice changes. */

export function useWalletStatus(): WalletStatus {
  useWalletWatcher();
  return useWalletStore((state) => state.status);
}

export function useWalletAddress(): string | null {
  useWalletWatcher();
  return useWalletStore((state) => state.address);
}

export function useWalletNetwork(): WalletNetwork {
  useWalletWatcher();
  return useWalletStore((state) => state.walletNetwork);
}

export function useConfiguredNetwork(): Exclude<WalletNetwork, 'UNKNOWN'> {
  useWalletWatcher();
  return useWalletStore((state) => state.configuredNetwork);
}

export function useNetworkMismatch(): boolean {
  useWalletWatcher();
  return useWalletStore((state) => state.networkMismatch);
}

export function useBalances(): WalletBalance[] {
  useWalletWatcher();
  return useWalletStore((state) => state.balances);
}

export function useBalancesLastRefreshedAt(): number | null {
  useWalletWatcher();
  return useWalletStore((state) => state.balancesLastRefreshedAt);
}

export function useAccountEpoch(): number {
  useWalletWatcher();
  return useWalletStore((state) => state.accountEpoch);
}

/** Test helper: reset the singleton store and watcher bookkeeping. */
export function resetWalletStoreForTests(): void {
  probePromise = null;
  balancePromise = null;
  balancePromiseAddress = null;
  connectPromise = null;
  accountScopedClearers.clear();
  if (typeof window !== 'undefined' && watcher.intervalId !== null) {
    window.clearInterval(watcher.intervalId);
  }
  watcher.refCount = 0;
  watcher.intervalId = null;
  watcher.onFocus = null;
  watcher.onVisibilityChange = null;
  watcher.onStorage = null;
  useWalletStore.setState({
    status: 'unknown',
    address: null,
    walletNetwork: 'UNKNOWN',
    configuredNetwork: configuredNetwork(),
    networkMismatch: false,
    balances: [],
    balancesLastRefreshedAt: null,
    walletLastRefreshedAt: null,
    sellerSessionAddress: null,
    accountEpoch: 0,
    intentToStayConnected: false,
    ...derived('unknown', null, []),
  });
}
