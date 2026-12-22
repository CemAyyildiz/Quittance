/**
 * Minimum wallet sign-in for seller delegation.
 *
 * Full seller sign-in (#1284) is still open. Delegation only needs a token
 * for the connected account before memberships can be loaded.
 */
import axios from 'axios';
import { signTransaction } from '@stellar/freighter-api';
import { isMockEnabled } from './api-config';
import { setSellerSessionToken } from './api';
import { NETWORK_PASSPHRASE, getWalletNetwork, getConfiguredNetwork } from './stellar';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api';

let inFlight: Promise<string> | null = null;

export async function signInSeller(account: string): Promise<string> {
  if (inFlight) return inFlight;

  inFlight = (async () => {
    if (isMockEnabled()) {
      const token = `mock.${account}`;
      setSellerSessionToken(token);
      return token;
    }

    const walletNetwork = await getWalletNetwork();
    if (walletNetwork !== 'UNKNOWN' && walletNetwork !== getConfiguredNetwork()) {
      throw new Error('Wallet network does not match this app');
    }

    const challenge = await axios.get(`${API_URL}/auth/challenge`, {
      params: { account },
    });
    const signed = await signTransaction(challenge.data.transaction, {
      networkPassphrase: challenge.data.network_passphrase || NETWORK_PASSPHRASE,
    });
    if (!signed || typeof signed !== 'string') {
      throw new Error('Wallet signature was rejected');
    }
    const session = await axios.post(`${API_URL}/auth/token`, { transaction: signed });
    const token = session.data.token as string;
    setSellerSessionToken(token);
    return token;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}
