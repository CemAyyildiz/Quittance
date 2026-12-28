import { Networks } from '@stellar/stellar-sdk';
import { normalizeWalletError, WalletAdapterError, type WalletAdapter } from './types';
import { validateSignedEnvelopeSource } from './validate-signed-envelope';

const walletConnectProjectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID?.trim();
const configuredPassphrase =
  process.env.NEXT_PUBLIC_STELLAR_NETWORK?.trim().toUpperCase() === 'PUBLIC'
    ? Networks.PUBLIC
    : Networks.TESTNET;
type WalletKit = typeof import('@creit.tech/stellar-wallets-kit/sdk').StellarWalletsKit;
let kitPromise: Promise<WalletKit> | null = null;

async function getKit(): Promise<WalletKit> {
  if (!walletConnectProjectId || typeof window === 'undefined') {
    throw new WalletAdapterError(
      'NotInstalled',
      'WalletConnect is not configured in this deployment',
    );
  }
  if (!kitPromise) {
    kitPromise = Promise.all([
      import('@creit.tech/stellar-wallets-kit/sdk'),
      import('@creit.tech/stellar-wallets-kit/modules/wallet-connect'),
    ])
      .then(([kitModule, walletConnectModule]) => {
        const { StellarWalletsKit } = kitModule;
        const { WalletConnectModule, WalletConnectTargetChain } = walletConnectModule;
        const target =
          configuredPassphrase === Networks.PUBLIC
            ? WalletConnectTargetChain.PUBLIC
            : WalletConnectTargetChain.TESTNET;
        const walletModule = new WalletConnectModule({
          projectId: walletConnectProjectId,
          allowedChains: [target],
          metadata: {
            name: 'Quittance',
            description: 'Stellar invoice payments',
            url: window.location.origin,
            icons: [],
          },
        });
        StellarWalletsKit.init({
          modules: [walletModule],
          selectedWalletId: walletModule.productId,
          network: configuredPassphrase,
        });
        return StellarWalletsKit;
      })
      .catch((error: unknown) => {
        kitPromise = null;
        throw error;
      });
  }
  return kitPromise;
}

export const walletConnectAdapter: WalletAdapter = {
  id: 'walletconnect',
  name: 'Mobile wallet (WalletConnect)',

  async isAvailable() {
    return typeof window !== 'undefined' && Boolean(walletConnectProjectId);
  },

  async isAuthorized() {
    try {
      const { address } = await (await getKit()).getAddress();
      return Boolean(address);
    } catch (error) {
      if (error instanceof WalletAdapterError && error.code === 'NotInstalled') return false;
      return false;
    }
  },

  async connect() {
    try {
      const { address } = await (await getKit()).authModal();
      if (!address) throw new WalletAdapterError('UserRejected', 'No wallet account was selected');
      return address;
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  async getAddress() {
    try {
      const { address } = await (await getKit()).getAddress();
      return address || null;
    } catch (error) {
      if (error instanceof WalletAdapterError && error.code === 'NotInstalled') return null;
      throw normalizeWalletError(error);
    }
  },

  async getNetwork() {
    try {
      const network = await (await getKit()).getNetwork();
      return network.networkPassphrase || null;
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  async signTransaction(xdr, options) {
    try {
      const result = await (await getKit()).signTransaction(xdr, {
        networkPassphrase: options.networkPassphrase,
        address: options.address,
      });
      if (result.signerAddress && result.signerAddress !== options.address) {
        throw new WalletAdapterError('Unsupported', 'WalletConnect signed with a different account');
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
      const result = await (await getKit()).signAuthEntry(xdr, {
        networkPassphrase: options.networkPassphrase,
        address: options.address,
      });
      if (result.signerAddress && result.signerAddress !== options.address) {
        throw new WalletAdapterError('Unsupported', 'WalletConnect signed with a different account');
      }
      if (!result.signedAuthEntry) {
        throw new WalletAdapterError('Unsupported', 'WalletConnect did not return a signed auth entry');
      }
      return result.signedAuthEntry;
    } catch (error) {
      throw normalizeWalletError(error);
    }
  },

  onChange(listener) {
    let unsubscribe: (() => void) | undefined;
    void Promise.all([
      getKit(),
      import('@creit.tech/stellar-wallets-kit/types'),
    ])
      .then(([kit, types]) => {
        unsubscribe = kit.on(types.KitEventType.STATE_UPDATED, (event) => {
          listener(event.payload.address ?? null);
        });
      })
      .catch((error) => console.error('Could not subscribe to WalletConnect changes:', error));
    return () => unsubscribe?.();
  },
};
