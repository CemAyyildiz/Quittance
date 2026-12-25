import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';

const asset = z.object({
  code: z.string().trim().regex(/^[A-Za-z0-9]{1,12}$/),
  issuer: z.string().refine(StrKey.isValidEd25519PublicKey).optional(),
}).refine(item => item.code === 'XLM' ? !item.issuer : !!item.issuer, 'Credit assets require an issuer.');
export type SellerAsset = z.infer<typeof asset>;
export const sellerAssetId = (item: SellerAsset) => `${item.code}:${item.issuer ?? ''}`;

export const sellerProfileSchema = z.object({
  displayName: z.string().trim().max(80),
  contactEmail: z.email().max(254).nullable(),
  defaultAsset: asset,
  defaultExpiryDays: z.number().int().min(1).max(365),
  acceptedAssets: z.array(asset).max(20),
  receiptEmail: z.boolean(),
  preferredMuxedAddress: z.string().refine(StrKey.isValidMed25519PublicKey).nullable(),
}).superRefine((profile, ctx) => {
  const assets = profile.acceptedAssets.map(sellerAssetId);
  if (new Set(assets).size !== assets.length) ctx.addIssue({ code: 'custom', path: ['acceptedAssets'], message: 'Remove duplicate assets.' });
  if (assets.length > 0 && !assets.includes(sellerAssetId(profile.defaultAsset))) {
    ctx.addIssue({ code: 'custom', path: ['defaultAsset'], message: 'The default must be an accepted asset.' });
  }
  if (profile.receiptEmail && !profile.contactEmail) {
    ctx.addIssue({ code: 'custom', path: ['contactEmail'], message: 'A contact email is required for receipt email.' });
  }
});

export type SellerProfile = z.infer<typeof sellerProfileSchema>;
export const EMPTY_SELLER_PROFILE: SellerProfile = {
  displayName: '', contactEmail: null, defaultAsset: { code: 'XLM' }, defaultExpiryDays: 7,
  acceptedAssets: [], receiptEmail: false, preferredMuxedAddress: null,
};

export function profileOwnsMuxedAddress(profile: SellerProfile, wallet: string) {
  return !profile.preferredMuxedAddress || extractBaseAddress(profile.preferredMuxedAddress) === wallet;
}

export function applySellerProfile(input: Record<string, unknown>, profile?: SellerProfile) {
  if (!profile) return input;
  const hasAsset = typeof input.assetCode === 'string' && input.assetCode.trim() !== '';
  const assetCode = hasAsset ? input.assetCode as string : profile.defaultAsset.code;
  const assetIssuer = hasAsset ? input.assetIssuer : profile.defaultAsset.issuer;
  const expected = `${assetCode}:${assetIssuer ?? ''}`;
  if (profile.acceptedAssets.length && !profile.acceptedAssets.some(item => sellerAssetId(item) === expected)) {
    throw new Error('The seller does not accept this asset.');
  }
  return {
    ...input,
    assetCode, assetIssuer,
    sellerPublicKey: profile.preferredMuxedAddress && input.sellerPublicKey === extractBaseAddress(profile.preferredMuxedAddress)
      ? profile.preferredMuxedAddress : input.sellerPublicKey,
    sellerName: input.sellerName ?? (profile.displayName || undefined),
    expiresInDays: input.expiresInDays ?? profile.defaultExpiryDays,
  };
}
