import { freighterAdapter } from './freighter-adapter';
import { walletConnectAdapter } from './walletconnect-adapter';
import type { WalletAdapter } from './types';

const adapters: WalletAdapter[] = [freighterAdapter, walletConnectAdapter];
const selectionStorageKey = 'quittance:wallet-adapter';
let activeAdapter: WalletAdapter = freighterAdapter;

function readStoredAdapterId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(selectionStorageKey);
  } catch (error) {
    console.warn('Could not read the selected wallet adapter:', error);
    return null;
  }
}

export async function getAvailableWalletAdapters(): Promise<WalletAdapter[]> {
  const available = await Promise.all(
    adapters.map(async (adapter) => ((await adapter.isAvailable()) ? adapter : null)),
  );
  return available.filter((adapter): adapter is WalletAdapter => adapter !== null);
}

export async function getActiveWalletAdapter(): Promise<WalletAdapter> {
  const available = await getAvailableWalletAdapters();
  const storedId = readStoredAdapterId();
  const stored = available.find((adapter) => adapter.id === storedId);
  if (stored) {
    activeAdapter = stored;
  } else if (!available.includes(activeAdapter)) {
    activeAdapter = available[0] ?? freighterAdapter;
  }
  return activeAdapter;
}

export async function selectWalletAdapter(id: string): Promise<void> {
  const available = await getAvailableWalletAdapters();
  const selected = available.find((adapter) => adapter.id === id);
  if (!selected) throw new Error(`Wallet adapter "${id}" is not available`);
  activeAdapter = selected;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(selectionStorageKey, selected.id);
  } catch (error) {
    console.warn('Could not remember the selected wallet adapter:', error);
  }
}
