/**
 * Seller settings and invoice defaults (#1269). Calls go through `sellerApi`,
 * which sends the seller session from lib/seller-session.ts; the backend
 * reads and saves the settings of the session account only.
 */
import { sellerApi } from './api';
import { isMockEnabled } from './api-config';
import { t } from './i18n/format';
import { readSellerSession } from './seller-session';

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

export const EMPTY_SELLER_PROFILE: SellerProfile = {
  displayName: '',
  contactEmail: null,
  defaultAsset: { code: 'XLM' },
  defaultExpiryDays: 7,
  acceptedAssets: [],
  receiptEmail: false,
  preferredMuxedAddress: null,
};

export const sellerAssetId = (asset: SellerAsset) => (asset.issuer ? `${asset.code}:${asset.issuer}` : asset.code);

// The mock API has no backend: settings live in memory for the demo.
const mockProfiles = new Map<string, SellerProfile>();

function mockSettings(wallet: string): SellerSettings {
  const saved = mockProfiles.get(wallet);
  const profile = saved ?? EMPTY_SELLER_PROFILE;
  const assets = [...new Map([profile.defaultAsset, ...profile.acceptedAssets].map((item) => [sellerAssetId(item), item])).values()];
  return { profile, hasProfile: Boolean(saved), assets: assets.map((item) => ({ ...item, hasTrustline: true })) };
}

/**
 * The connected seller's settings, or null without a seller session (and,
 * under the mock API, until settings were saved).
 */
export async function loadSellerSettings(wallet: string): Promise<SellerSettings | null> {
  if (isMockEnabled()) return mockProfiles.has(wallet) ? mockSettings(wallet) : null;
  if (!readSellerSession(wallet)) return null;
  const { data } = await sellerApi.get<{ success: true; data: SellerSettings }>('/seller/profile');
  return data.data;
}

export async function saveSellerSettings(wallet: string, profile: SellerProfile): Promise<SellerSettings> {
  if (isMockEnabled()) {
    mockProfiles.set(wallet, profile);
    return mockSettings(wallet);
  }
  if (!readSellerSession(wallet)) throw new Error(t('settings.signInFirst'));
  const { data } = await sellerApi.put<{ success: true; data: SellerSettings }>('/seller/profile', profile);
  return data.data;
}

export function sellerSettingsError(error: unknown): string {
  const message = (error as { response?: { data?: { error?: string } } })?.response?.data?.error;
  return message || (error instanceof Error && error.message ? error.message : t('settings.error'));
}
