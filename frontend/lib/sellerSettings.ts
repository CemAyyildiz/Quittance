import { signTransaction } from '@stellar/freighter-api';
import api from './api';
import { getConfiguredNetwork, NETWORK_PASSPHRASE } from './stellar';

export interface SellerAsset { code: string; issuer?: string }
export interface SellerProfile {
  displayName: string;
  contactEmail: string | null;
  defaultAsset: SellerAsset;
  defaultExpiryDays: number;
  acceptedAssets: SellerAsset[];
  receiptEmail: boolean;
  preferredMuxedAddress: string | null;
}
export interface SellerSettings {
  profile: SellerProfile;
  hasProfile: boolean;
  assets: (SellerAsset & { hasTrustline: boolean })[];
}
export const sellerAssetId = (asset: SellerAsset) => asset.issuer ? `${asset.code}:${asset.issuer}` : asset.code;
const storageKey = (wallet: string) => `quittance:seller-session:${getConfiguredNetwork()}:${wallet}`;

function credential(wallet: string) {
  try {
    const session = JSON.parse(sessionStorage.getItem(storageKey(wallet)) ?? 'null') as { token: string; expiresAt: string } | null;
    return session && Date.parse(session.expiresAt) > Date.now() ? session.token : undefined;
  } catch {
    return undefined;
  }
}

export async function authenticateSeller(wallet: string) {
  const { data } = await api.post<{ challenge: string; network: string }>('/seller/challenge', { wallet });
  if (data.network !== getConfiguredNetwork()) throw new Error('The seller settings API uses a different Stellar network.');
  const signed = await signTransaction(data.challenge, { networkPassphrase: NETWORK_PASSPHRASE, accountToSign: wallet });
  const session = (await api.post<{ token: string; wallet: string; expiresAt: string }>('/seller/session', { signed })).data;
  if (session.wallet !== wallet) throw new Error('The signed-in wallet changed.');
  sessionStorage.setItem(storageKey(wallet), JSON.stringify(session));
}

export async function loadSellerSettings(wallet: string) {
  const token = credential(wallet);
  if (!token) return null;
  try {
    const { data } = await api.get<SellerSettings>('/seller/profile', { headers: { Authorization: `Bearer ${token}` } });
    return data;
  } catch (error) {
    if ((error as { response?: { status?: number } }).response?.status === 401) {
      sessionStorage.removeItem(storageKey(wallet));
      return null;
    }
    throw error;
  }
}

export async function saveSellerSettings(wallet: string, profile: SellerProfile) {
  const token = credential(wallet);
  if (!token) throw new Error('Verify the seller wallet first.');
  const { data } = await api.put<SellerSettings>('/seller/profile', profile, { headers: { Authorization: `Bearer ${token}` } });
  return data;
}

export function sellerSettingsError(error: unknown): string {
  const message = (error as { response?: { data?: { error?: string } } })?.response?.data?.error;
  return message || (error instanceof Error ? error.message : 'Seller settings could not be updated.');
}
