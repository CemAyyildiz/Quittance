import { pool } from '../config/database';
import type { SellerProfile } from '../utils/seller-profile';

const profiles = new Map<string, SellerProfile>();
const usedChallenges = new Map<string, number>();
const sessions = new Map<string, { wallet: string; expires: number }>();
const memoryKey = (network: string, id: string) => `${network}:${id}`;

export async function readSellerProfile(network: string, wallet: string): Promise<SellerProfile | undefined> {
  if (!process.env.DATABASE_URL) return profiles.get(memoryKey(network, wallet));
  try {
    const { rows } = await pool.query('SELECT settings FROM seller_profiles WHERE network = $1 AND wallet = $2', [network, wallet]);
    return rows[0]?.settings;
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return undefined;
    throw error;
  }
}

export async function saveSellerProfile(network: string, wallet: string, profile: SellerProfile) {
  if (!process.env.DATABASE_URL) {
    profiles.set(memoryKey(network, wallet), profile);
    return;
  }
  await pool.query(
    `INSERT INTO seller_profiles (network, wallet, settings) VALUES ($1, $2, $3)
     ON CONFLICT (network, wallet) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
    [network, wallet, JSON.stringify(profile)],
  );
}

export async function openSellerSession(
  network: string, challengeHash: string, challengeExpires: Date, tokenHash: string, wallet: string, expires: Date,
): Promise<boolean> {
  if (!process.env.DATABASE_URL) {
    const now = Date.now();
    for (const [id, expiry] of usedChallenges) if (expiry <= now) usedChallenges.delete(id);
    for (const [id, session] of sessions) if (session.expires <= now) sessions.delete(id);
    const challenge = memoryKey(network, challengeHash);
    if (usedChallenges.has(challenge) || challengeExpires.getTime() <= now) return false;
    usedChallenges.set(challenge, challengeExpires.getTime());
    sessions.set(memoryKey(network, tokenHash), { wallet, expires: expires.getTime() });
    return true;
  }

  const inserted = await pool.query(
    `WITH used AS (
       INSERT INTO seller_profile_used_challenges (network, challenge_hash, expires_at)
       SELECT $1, $2, $3::timestamptz WHERE $3::timestamptz > now()
       ON CONFLICT DO NOTHING RETURNING network
     )
     INSERT INTO seller_profile_sessions (network, token_hash, wallet, expires_at)
     SELECT network, $4, $5, $6 FROM used RETURNING wallet`,
    [network, challengeHash, challengeExpires, tokenHash, wallet, expires],
  );
  await pool.query('DELETE FROM seller_profile_sessions WHERE expires_at < now()');
  await pool.query('DELETE FROM seller_profile_used_challenges WHERE expires_at < now()');
  return inserted.rowCount === 1;
}

export async function readSellerSession(network: string, tokenHash: string): Promise<string | undefined> {
  if (!process.env.DATABASE_URL) {
    const session = sessions.get(memoryKey(network, tokenHash));
    return session && session.expires > Date.now() ? session.wallet : undefined;
  }
  const { rows } = await pool.query(
    'SELECT wallet FROM seller_profile_sessions WHERE network = $1 AND token_hash = $2 AND expires_at > now()',
    [network, tokenHash],
  );
  return rows[0]?.wallet;
}
