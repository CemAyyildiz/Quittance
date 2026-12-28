import {
  getAddress,
  getNetworkDetails,
  isAllowed,
  isConnected,
  requestAccess,
  signAuthEntry,
  signTransaction,
  WatchWalletChanges,
} from '@stellar/freighter-api';
import { normalizeWalletError, WalletAdapterError, type WalletAdapter } from './types';
import { validateSignedEnvelopeSource } from './validate-signed-envelope';

function assertNoFreighterError(result: { error?: { message?: string } }): void {
  if (result.error) throw normalizeWalletError(result.error);
}

export const freighterAdapter: WalletAdapter = {
  id: 'freighter',
  name: 'Freighter',

  async isAvailable() {
    return (
      typeof window !== 'undefined' &&
      Boolean((window as Window & { freighter?: unknown }).freighter)
    );
  },

  async isAuthorized() {
    try {
      const result = await isAllowed();
      assertNoFreighterError(result);
      return Boolean(result.isAllowed);
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  async connect() {
    try {
      const result = await requestAccess();
      assertNoFreighterError(result);
      if (!result.address) {
        throw new WalletAdapterError('NotInstalled', 'Freighter did not return an account');
      }
      return result.address;
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  async getAddress() {
    try {
      const connected = await isConnected();
      assertNoFreighterError(connected);
      if (!connected.isConnected) return null;
      const result = await getAddress();
      assertNoFreighterError(result);
      return result.address || null;
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  async getNetwork() {
    try {
      const result = await getNetworkDetails();
      assertNoFreighterError(result);
      return result.networkPassphrase || null;
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  async signTransaction(xdr, options) {
    try {
      const result = await signTransaction(xdr, {
        networkPassphrase: options.networkPassphrase,
        address: options.address,
      });
      assertNoFreighterError(result);
      if (result.signerAddress !== options.address) {
        throw new WalletAdapterError('Unsupported', 'Freighter signed with a different account');
      }
      return validateSignedEnvelopeSource(
        result.signedTxXdr,
        options.address,
        options.networkPassphrase,
      );
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  async signAuthEntry(xdr, options) {
    try {
      const result = await signAuthEntry(xdr, {
        networkPassphrase: options.networkPassphrase,
        address: options.address,
      });
      assertNoFreighterError(result);
      if (!result.signedAuthEntry || result.signerAddress !== options.address) {
        throw new WalletAdapterError(
          'Unsupported',
          'Freighter returned a signature for a different account',
        );
      }
      return result.signedAuthEntry;
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  onChange(listener) {
    const watcher = new WatchWalletChanges(3000);
    watcher.watch(({ address, error }) => listener(error ? null : address || null));
    return () => watcher.stop();
  },
};
