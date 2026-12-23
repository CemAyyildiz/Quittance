import { Asset } from '@stellar/stellar-sdk';
import { amountToStroops } from './formatStroops';

export const DEFAULT_SLIPPAGE_BPS = 50;
export const MAX_SLIPPAGE_BPS = 250;
export const MAX_QUOTE_AGE_MS = 20_000;

export interface PathQuote {
  payer: string;
  source: Asset;
  destination: Asset;
  sourceAmount: string;
  destinationAmount: string;
  path: Asset[];
  quotedAt: number;
  available: bigint;
}

type HorizonAsset = { asset_type: string; asset_code?: string; asset_issuer?: string };
type Balance = HorizonAsset & { balance: string; selling_liabilities?: string; is_authorized?: boolean };
type Account = {
  balances: Balance[];
  subentry_count: number;
  num_sponsoring?: number;
  num_sponsored?: number;
};
type Path = HorizonAsset & {
  source_asset_type: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
  source_amount: string;
  destination_amount: string;
  path: HorizonAsset[];
};

const stroops = (amount: string) => BigInt(amountToStroops(amount) ?? 0);
export const assetId = (asset: Asset) => asset.isNative() ? 'XLM' : `${asset.getCode()}:${asset.getIssuer()}`;

function parseAsset(raw: HorizonAsset): Asset {
  if (raw.asset_type === 'native') return Asset.native();
  if (!raw.asset_code || !raw.asset_issuer || !['credit_alphanum4', 'credit_alphanum12'].includes(raw.asset_type)) {
    throw new Error('Horizon returned an unsupported asset.');
  }
  return new Asset(raw.asset_code, raw.asset_issuer);
}

export function selectPathQuotes(input: {
  payer: string;
  account: Account;
  destination: Asset;
  amount: string;
  baseReserve: bigint;
  fee: bigint;
  records: Path[];
  now: number;
}): PathQuote[] {
  const { payer, account, destination, amount, baseReserve, fee, records, now } = input;
  const balances = new Map<string, bigint>();
  for (const balance of account.balances) {
    if (balance.is_authorized === false || balance.asset_type === 'liquidity_pool_shares') continue;
    const asset = parseAsset(balance);
    const reserves = 2 + account.subentry_count + (account.num_sponsoring ?? 0) - (account.num_sponsored ?? 0);
    const locked = asset.isNative() ? baseReserve * BigInt(Math.max(0, reserves)) + fee : 0n;
    balances.set(assetId(asset), stroops(balance.balance) - stroops(balance.selling_liabilities ?? '0') - locked);
  }
  if ((balances.get(assetId(destination)) ?? 0n) >= stroops(amount)) return [];

  const best = new Map<string, PathQuote>();
  for (const record of records) {
    try {
      const source = parseAsset({ asset_type: record.source_asset_type, asset_code: record.source_asset_code, asset_issuer: record.source_asset_issuer });
      const id = assetId(source);
      const cost = stroops(record.source_amount);
      const available = balances.get(id) ?? 0n;
      if (source.equals(destination) || !cost || cost > available || cost > MAX_STROOPS * 10_000n / BigInt(10_000 + MAX_SLIPPAGE_BPS) ||
          stroops(record.destination_amount) !== stroops(amount) || !Array.isArray(record.path) || record.path.length > 5) continue;
      const existing = best.get(id);
      if (existing && stroops(existing.sourceAmount) <= cost) continue;
      best.set(id, {
        payer, source, destination, sourceAmount: record.source_amount, destinationAmount: amount,
        path: record.path.map(parseAsset), available, quotedAt: now,
      });
    } catch {
      // Ignore malformed quotes without dropping usable assets from the result.
    }
  }
  return [...best.values()];
}

const MAX_STROOPS = 9_223_372_036_854_775_807n;

export function pathSendMax(amount: string, slippageBps: number): string {
  const base = stroops(amount);
  if (!base || !Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    throw new Error('Invalid quote or slippage.');
  }
  const maximum = (base * BigInt(10_000 + slippageBps) + 9_999n) / 10_000n;
  if (maximum > MAX_STROOPS) throw new Error('This payment exceeds the Stellar amount limit.');
  return `${maximum / 10_000_000n}.${String(maximum % 10_000_000n).padStart(7, '0')}`;
}

export function isQuoteStale(quote: PathQuote, now = Date.now()): boolean {
  return now - quote.quotedAt >= MAX_QUOTE_AGE_MS;
}

export class RequotePathPayment extends Error {}

export function isPathQuoteFailure(error: unknown): boolean {
  const codes = (error as { response?: { data?: { extras?: { result_codes?: { operations?: string[] } } } } })?.response
    ?.data?.extras?.result_codes?.operations ?? [];
  return codes.some(code => code === 'op_over_source_max' || code === 'op_too_few_offers');
}

export async function findPathQuotes(
  horizon: string, payer: string, destination: Asset, amount: string, fee: bigint, signal?: AbortSignal,
): Promise<PathQuote[]> {
  async function read<T>(url: URL): Promise<T> {
    const response = await fetch(url, { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('Could not get a payment path quote.');
    return response.json() as Promise<T>;
  }
  const url = new URL('/paths/strict-receive', horizon);
  url.searchParams.set('source_account', payer);
  url.searchParams.set('destination_asset_type', destination.getAssetType());
  url.searchParams.set('destination_amount', amount);
  if (!destination.isNative()) {
    url.searchParams.set('destination_asset_code', destination.getCode());
    url.searchParams.set('destination_asset_issuer', destination.getIssuer());
  }
  const [account, ledger, paths] = await Promise.all([
    read<Account>(new URL(`/accounts/${encodeURIComponent(payer)}`, horizon)),
    read<{ _embedded: { records: { base_reserve_in_stroops: number | string }[] } }>(new URL('/ledgers?order=desc&limit=1', horizon)),
    read<{ _embedded: { records: Path[] } }>(url),
  ]);
  return selectPathQuotes({
    payer, account, destination, amount, fee, now: Date.now(),
    baseReserve: BigInt(ledger._embedded.records[0].base_reserve_in_stroops),
    records: paths._embedded.records,
  });
}
