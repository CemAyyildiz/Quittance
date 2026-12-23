import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const recordings = JSON.parse(
  readFileSync(resolve(process.cwd(), 'tests/fixtures/stellar-horizon-recordings.json'), 'utf8'),
);

/**
 * Replay a captured Horizon transaction response with just the identity
 * fields substituted for the unit test's invoice and deterministic accounts.
 */
export function recordedPayment(
  scenario: string,
  options: {
    memo: string;
    payer: string;
    seller: string;
    amount?: string;
    feeSource?: string;
    destination?: Record<string, unknown>;
  },
) {
  const fixture = recordings[scenario];
  if (!fixture) throw new Error(`Unknown recorded Horizon fixture: ${scenario}`);
  const nowSeconds = Math.floor(Date.now() / 1000);

  return {
    transaction: {
      ...fixture.transaction,
      memo: options.memo,
      memo_type: 'text',
      source_account: options.payer,
      fee_account: options.feeSource ?? options.payer,
      created_at: new Date().toISOString(),
      preconditions: { timebounds: { min_time: '0', max_time: String(nowSeconds + 3600) } },
    },
    operations: fixture.operations._embedded.records.map((operation: Record<string, unknown>) => ({
      ...operation,
      source_account: options.payer,
      from: options.payer,
      to: options.seller,
      amount: options.amount ?? operation.amount,
      ...options.destination,
    })),
  };
}
