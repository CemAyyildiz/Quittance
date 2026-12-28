import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import type { Page } from '@playwright/test';

type WalletOptions = {
  networkPassphrase?: string;
  rejectSignatures?: boolean;
};

declare global {
  interface Window {
    __quittanceSignTransaction?: (
      xdr: string,
      accountToSign: string | undefined,
      networkPassphrase: string,
    ) => Promise<string>;
    __quittanceWallet?: {
      configure: (options: WalletOptions) => void;
    };
  }
}

export async function installScriptedFreighter(
  page: Page,
  keypair: Keypair,
  options: WalletOptions = {},
) {
  await page.exposeFunction(
    '__quittanceSignTransaction',
    async (
      xdr: string,
      accountToSign: string | undefined,
      networkPassphrase: string,
    ) => {
      if (options.rejectSignatures) {
        throw new Error('User declined transaction');
      }

      const tx = TransactionBuilder.fromXDR(
        xdr,
        networkPassphrase || Networks.TESTNET,
      );
      if (!('sign' in tx) || !('toXDR' in tx)) {
        throw new Error('The scripted wallet only signs regular transactions');
      }
      if (accountToSign && accountToSign !== keypair.publicKey()) {
        throw new Error('The scripted wallet cannot sign for this account');
      }
      tx.sign(keypair);
      return tx.toXDR();
    },
  );

  await page.addInitScript(
    ({ publicKey, networkPassphrase }) => {
      window.freighter = true;
      const walletOptions = {
        networkPassphrase: networkPassphrase || 'Test SDF Network ; September 2015',
      };

      window.__quittanceWallet = {
        configure: (nextOptions) => Object.assign(walletOptions, nextOptions),
      };

      window.addEventListener('message', async (event) => {
        const request = event.data;
        if (
          event.source !== window ||
          request?.source !== 'FREIGHTER_EXTERNAL_MSG_REQUEST' ||
          typeof request?.type !== 'string'
        ) {
          return;
        }

        const response = {
          source: 'FREIGHTER_EXTERNAL_MSG_RESPONSE',
          messagedId: request.messageId,
        };
        try {
          switch (request.type) {
            case 'REQUEST_ACCESS':
            case 'REQUEST_PUBLIC_KEY':
              Object.assign(response, { publicKey });
              break;
            case 'REQUEST_CONNECTION_STATUS':
              Object.assign(response, { isConnected: true });
              break;
            case 'REQUEST_ALLOWED_STATUS':
            case 'SET_ALLOWED_STATUS':
              Object.assign(response, { isAllowed: true });
              break;
            case 'REQUEST_NETWORK':
              Object.assign(response, {
                network:
                  walletOptions.networkPassphrase === 'Public Global Stellar Network; September 2015'
                    ? 'PUBLIC'
                    : 'TESTNET',
              });
              break;
            case 'REQUEST_NETWORK_DETAILS':
              Object.assign(response, {
                networkDetails: {
                  network:
                    walletOptions.networkPassphrase === 'Public Global Stellar Network; September 2015'
                      ? 'PUBLIC'
                      : 'TESTNET',
                  networkUrl: 'https://127.0.0.1:38080',
                  networkPassphrase: walletOptions.networkPassphrase,
                },
              });
              break;
            case 'SUBMIT_TRANSACTION':
              Object.assign(response, {
                signedTransaction: await window.__quittanceSignTransaction?.(
                  request.transactionXdr,
                  request.accountToSign,
                  walletOptions.networkPassphrase,
                ),
                // freighter-api 6 reports which account signed.
                signerAddress: publicKey,
              });
              break;
            default:
              Object.assign(response, { error: `Unsupported wallet request: ${request.type}` });
          }
        } catch (error) {
          Object.assign(response, {
            error: error instanceof Error ? error.message : String(error),
          });
        }

        window.postMessage(response, window.location.origin);
      });
    },
    {
      publicKey: keypair.publicKey(),
      networkPassphrase: options.networkPassphrase || Networks.TESTNET,
    },
  );
}
