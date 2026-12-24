/**
 * Seller settings handlers (issue #1269). Registered in server-mvp.ts behind
 * sellerOnly: the seller is always the session account, never a request field.
 */
import type { Request, Response } from 'express';
import { STELLAR_NETWORK, server } from '../config/stellar';
import { readSellerProfile, saveSellerProfile } from '../storage/seller-profile-storage';
import logger from '../utils/log';
import {
  EMPTY_SELLER_PROFILE,
  profileOwnsMuxedAddress,
  sellerAssetId,
  sellerProfileSchema,
  type SellerProfile,
} from '../utils/seller-profile';

async function assetStatuses(wallet: string, profile: SellerProfile, verifyIssuers: boolean) {
  const assets = [...new Map([profile.defaultAsset, ...profile.acceptedAssets].map((item) => [sellerAssetId(item), item])).values()];
  const issuers = [...new Set(assets.flatMap((item) => (item.issuer ? [item.issuer] : [])))];
  if (issuers.length === 0) return assets.map((item) => ({ ...item, hasTrustline: true }));
  const [account] = await Promise.all([
    server.loadAccount(wallet).catch((error) => {
      if (error?.response?.status === 404) return null;
      throw error;
    }),
    ...(verifyIssuers ? issuers.map((issuer) => server.loadAccount(issuer)) : []),
  ]);
  return assets.map((item) => ({
    ...item,
    hasTrustline:
      !item.issuer ||
      !!account?.balances.some(
        (balance) =>
          (balance.asset_type === 'credit_alphanum4' || balance.asset_type === 'credit_alphanum12') &&
          balance.asset_code === item.code &&
          balance.asset_issuer === item.issuer &&
          balance.is_authorized !== false,
      ),
  }));
}

export async function getSellerProfileHandler(req: Request, res: Response) {
  try {
    const wallet = req.sellerAccount!;
    const profile = await readSellerProfile(STELLAR_NETWORK, wallet);
    const settings = profile ?? EMPTY_SELLER_PROFILE;
    const assets = await assetStatuses(wallet, settings, false);
    return res.json({ success: true, data: { profile: settings, hasProfile: !!profile, assets } });
  } catch (error) {
    logger.error('Read seller settings error', { err: error });
    return res.status(503).json({ success: false, code: 'SETTINGS_UNAVAILABLE', error: 'Seller settings could not be read.' });
  }
}

export async function putSellerProfileHandler(req: Request, res: Response) {
  try {
    const wallet = req.sellerAccount!;
    const profile = sellerProfileSchema.parse(req.body);
    if (!profileOwnsMuxedAddress(profile, wallet)) {
      return res.status(400).json({
        success: false,
        code: 'MUXED_ADDRESS_MISMATCH',
        error: 'The muxed address must belong to the signed-in wallet.',
      });
    }
    const assets = await assetStatuses(wallet, profile, true);
    await saveSellerProfile(STELLAR_NETWORK, wallet, profile);
    return res.json({ success: true, data: { profile, hasProfile: true, assets } });
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status === 404) {
      return res.status(400).json({
        success: false,
        code: 'UNKNOWN_ISSUER',
        error: 'A credit asset issuer does not exist on the configured Stellar network.',
      });
    }
    logger.error('Save seller settings error', { err: error });
    return res.status(503).json({ success: false, code: 'SETTINGS_UNAVAILABLE', error: 'Seller settings could not be saved.' });
  }
}
