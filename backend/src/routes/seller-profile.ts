import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { Keypair, StrKey, WebAuth } from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE, STELLAR_NETWORK, server } from '../config/stellar';
import { rateLimitStub } from '../middleware/rate-limit-stub';
import { openSellerSession, readSellerProfile, readSellerSession, saveSellerProfile } from '../storage/seller-profile-storage';
import { EMPTY_SELLER_PROFILE, profileOwnsMuxedAddress, sellerAssetId, sellerProfileSchema, type SellerProfile } from '../utils/seller-profile';

const router = Router();
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

function authConfig() {
  const seed = process.env.SELLER_PROFILE_AUTH_SEED;
  const domain = process.env.SELLER_PROFILE_AUTH_DOMAIN;
  if (!seed || !domain || !StrKey.isValidEd25519SecretSeed(seed) || !/^[a-zA-Z0-9.-]+$/.test(domain)) return null;
  return { signer: Keypair.fromSecret(seed), domain };
}

router.post('/challenge', rateLimitStub({ maxRequests: 12 }), (req, res) => {
  const config = authConfig();
  if (!config) return res.status(503).json({ error: 'Seller settings sign-in is unavailable.' });
  const wallet = req.body?.wallet;
  if (typeof wallet !== 'string' || !StrKey.isValidEd25519PublicKey(wallet) || wallet === config.signer.publicKey()) {
    return res.status(400).json({ error: 'Connect a valid seller wallet.' });
  }
  const challenge = WebAuth.buildChallengeTx(config.signer, wallet, config.domain, 300, NETWORK_PASSPHRASE, config.domain);
  return res.json({ challenge, network: STELLAR_NETWORK });
});

router.post('/session', rateLimitStub({ maxRequests: 12 }), async (req, res) => {
  const config = authConfig();
  if (!config) return res.status(503).json({ error: 'Seller settings sign-in is unavailable.' });
  const signed = req.body?.signed;
  if (typeof signed !== 'string' || signed.length > 8_192) return res.status(400).json({ error: 'A signed challenge is required.' });
  let wallet: string;
  let challengeHash: string;
  let deadline: Date;
  try {
    const serverId = config.signer.publicKey();
    const received = WebAuth.readChallengeTx(signed, serverId, NETWORK_PASSPHRASE, config.domain, config.domain);
    wallet = received.clientAccountID;
    if (!StrKey.isValidEd25519PublicKey(wallet) || wallet === serverId) throw new Error('Invalid wallet');
    WebAuth.verifyChallengeTxSigners(signed, serverId, NETWORK_PASSPHRASE, [wallet], config.domain, config.domain);
    challengeHash = received.tx.hash().toString('hex');
    deadline = new Date(Number(received.tx.timeBounds?.maxTime) * 1000);
    if (!(deadline.getTime() > Date.now())) throw new Error('Expired challenge');
  } catch {
    return res.status(401).json({ error: 'Wallet verification failed. Sign a fresh challenge.' });
  }
  try {
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + 60 * 60_000);
    if (!(await openSellerSession(STELLAR_NETWORK, challengeHash, deadline, hash(token), wallet, expires))) {
      return res.status(401).json({ error: 'This challenge was already used or expired.' });
    }
    return res.json({ token, wallet, expiresAt: expires.toISOString() });
  } catch {
    return res.status(503).json({ error: 'Seller sign-in storage is unavailable.' });
  }
});

async function requireWallet(req: Request, res: Response) {
  const auth = req.get('Authorization');
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
  const wallet = /^[A-Za-z0-9_-]{43}$/.test(token) ? await readSellerSession(STELLAR_NETWORK, hash(token)) : undefined;
  if (!wallet) res.status(401).json({ error: 'Verify your seller wallet first.' });
  return wallet;
}

async function assetStatuses(wallet: string, profile: SellerProfile, verifyIssuers: boolean) {
  const assets = [...new Map([profile.defaultAsset, ...profile.acceptedAssets].map(item => [sellerAssetId(item), item])).values()];
  const issuers = [...new Set(assets.flatMap(item => item.issuer ? [item.issuer] : []))];
  if (issuers.length === 0) return assets.map(item => ({ ...item, hasTrustline: true }));
  const [account] = await Promise.all([
    server.loadAccount(wallet).catch(error => {
      if (error?.response?.status === 404) return null;
      throw error;
    }),
    ...(verifyIssuers ? issuers.map(issuer => server.loadAccount(issuer)) : []),
  ]);
  return assets.map(item => ({
    ...item, hasTrustline: !item.issuer || !!account?.balances.some(balance =>
      (balance.asset_type === 'credit_alphanum4' || balance.asset_type === 'credit_alphanum12') &&
      balance.asset_code === item.code && balance.asset_issuer === item.issuer && balance.is_authorized !== false),
  }));
}

router.get('/profile', async (req, res) => {
  try {
    const wallet = await requireWallet(req, res);
    if (!wallet) return;
    const profile = await readSellerProfile(STELLAR_NETWORK, wallet);
    const settings = profile ?? EMPTY_SELLER_PROFILE;
    const assets = await assetStatuses(wallet, settings, false);
    return res.json({ profile: settings, hasProfile: !!profile, assets });
  } catch {
    return res.status(503).json({ error: 'Seller settings could not be read.' });
  }
});

router.put('/profile', async (req, res) => {
  try {
    const wallet = await requireWallet(req, res);
    if (!wallet) return;
    const parsed = sellerProfileSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message, issues: parsed.error.issues });
    if (!profileOwnsMuxedAddress(parsed.data, wallet)) return res.status(400).json({ error: 'The muxed address must belong to the signed-in wallet.' });
    const assets = await assetStatuses(wallet, parsed.data, true);
    await saveSellerProfile(STELLAR_NETWORK, wallet, parsed.data);
    return res.json({ profile: parsed.data, hasProfile: true, assets });
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status === 404) {
      return res.status(400).json({ error: 'A credit asset issuer does not exist on the configured Stellar network.' });
    }
    return res.status(503).json({ error: 'Seller settings could not be saved.' });
  }
});

export default router;
