/**
 * Seller settings (issue #1269), keyed by network and seller account. Postgres
 * when DATABASE_URL is set, otherwise in memory like the invoice store.
 */
import { pool } from '../config/database';
import { getConfig } from '../config/env';
import type { SellerProfile } from '../utils/seller-profile';

const profiles = new Map<string, SellerProfile>();
const memoryKey = (network: string, wallet: string) => `${network}:${wallet}`;
const useDatabase = () => Boolean(getConfig().databaseUrl);

export async function readSellerProfile(network: string, wallet: string): Promise<SellerProfile | undefined> {
  if (!useDatabase()) return profiles.get(memoryKey(network, wallet));
  try {
    const { rows } = await pool.query('SELECT settings FROM seller_profiles WHERE network = $1 AND wallet = $2', [network, wallet]);
    return rows[0]?.settings;
  } catch (error) {
    // Table not created yet (migration not applied): behave as "no profile".
    if ((error as { code?: string }).code === '42P01') return undefined;
    throw error;
  }
}

export async function saveSellerProfile(network: string, wallet: string, profile: SellerProfile): Promise<void> {
  if (!useDatabase()) {
    profiles.set(memoryKey(network, wallet), profile);
    return;
  }
  await pool.query(
    `INSERT INTO seller_profiles (network, wallet, settings) VALUES ($1, $2, $3)
     ON CONFLICT (network, wallet) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
    [network, wallet, JSON.stringify(profile)],
  );
}

/** Test helper: forget in-memory profiles. */
export function clearSellerProfiles(): void {
  profiles.clear();
}
