/**
 * Transaction-history row model and Horizon record mapping (#1270).
 *
 * Pages are fetched with `join=transactions`, so each operation record
 * carries its parent transaction in `transaction_attr` (memo, ledger,
 * created_at) and no per-row follow-up request is needed.
 */

export type HistoryRowKind =
  | 'payment'
  | 'path-payment-strict-receive'
  | 'path-payment-strict-send'
  | 'create-account'
  | 'claimable-balance-created'
  | 'claimable-balance-claimed';

export interface Transaction {
  id: string;
  hash: string;
  kind: HistoryRowKind;
  type: 'sent' | 'received';
  from: string;
  to: string;
  amount: string;
  assetCode: string;
  assetIssuer?: string;
  memo?: string;
  createdAt: string;
  ledger: number;
  pagingToken?: string;
  invoiceId?: string;
  invoiceNumber?: string;
}

const KIND_BY_TYPE: Record<string, HistoryRowKind> = {
  payment: 'payment',
  path_payment_strict_receive: 'path-payment-strict-receive',
  path_payment_strict_send: 'path-payment-strict-send',
  create_account: 'create-account',
  create_claimable_balance: 'claimable-balance-created',
  claim_claimable_balance: 'claimable-balance-claimed',
};

function assetOf(op: any, prefix: '' | 'source_' | 'destination_'): { code: string; issuer?: string } {
  const type = op[`${prefix}asset_type`];
  if (!type || type === 'native') return { code: 'XLM' };
  return { code: op[`${prefix}asset_code`] || 'XLM', issuer: op[`${prefix}asset_issuer`] };
}

/** Map one Horizon operation record to a history row, or null if unsupported. */
export function mapHistoryRecord(op: any, publicKey: string): Transaction | null {
  const kind = KIND_BY_TYPE[op?.type];
  if (!kind) return null;
  const tx = op.transaction_attr ?? {};
  const base = {
    id: String(op.id),
    hash: op.transaction_hash,
    kind,
    memo: tx.memo || undefined,
    createdAt: tx.created_at || op.created_at,
    // Ledger comes from the embedded transaction; never display a fake 0
    // when Horizon provided the real sequence.
    ledger: Number(tx.ledger ?? op.ledger_attr ?? 0),
    pagingToken: op.paging_token,
  };

  switch (kind) {
    case 'payment': {
      const asset = assetOf(op, '');
      return {
        ...base,
        type: op.to === publicKey ? 'received' : 'sent',
        from: op.from || '', to: op.to || '',
        amount: op.amount || '0', assetCode: asset.code, assetIssuer: asset.issuer,
      };
    }
    case 'path-payment-strict-receive': {
      // Show the asset/amount actually received by the destination; when we
      // sent it, show what left our account.
      const received = op.to === publicKey;
      const asset = received ? assetOf(op, '') : assetOf(op, 'source_');
      return {
        ...base,
        type: received ? 'received' : 'sent',
        from: op.from || '', to: op.to || '',
        amount: received ? op.amount || '0' : op.source_amount || '0',
        assetCode: asset.code, assetIssuer: asset.issuer,
      };
    }
    case 'path-payment-strict-send': {
      const received = op.to === publicKey;
      const asset = received ? assetOf(op, 'destination_') : assetOf(op, '');
      return {
        ...base,
        type: received ? 'received' : 'sent',
        from: op.from || '', to: op.to || '',
        amount: received ? op.destination_amount || '0' : op.amount || '0',
        assetCode: asset.code, assetIssuer: asset.issuer,
      };
    }
    case 'create-account':
      return {
        ...base,
        type: op.account === publicKey ? 'received' : 'sent',
        from: op.funder || '', to: op.account || '',
        amount: op.starting_balance || '0', assetCode: 'XLM',
      };
    case 'claimable-balance-created': {
      const asset = assetOf(op, '');
      const claimants: string[] = (op.claimants ?? []).map((c: any) => c.destination);
      return {
        ...base,
        type: claimants.includes(publicKey) && op.source_account !== publicKey ? 'received' : 'sent',
        from: op.source_account || '', to: claimants[0] || '',
        amount: op.amount || '0', assetCode: asset.code, assetIssuer: asset.issuer,
      };
    }
    case 'claimable-balance-claimed':
      // The claimed amount/asset live on the balance, not the claim op;
      // Horizon includes them on newer records when present.
      return {
        ...base,
        type: 'received',
        from: op.source_account || '', to: publicKey,
        amount: op.amount || '0',
        assetCode: assetOf(op, '').code, assetIssuer: assetOf(op, '').issuer,
      };
  }
}

export function mapHistoryPage(records: any[], publicKey: string): Transaction[] {
  const rows: Transaction[] = [];
  for (const record of records) {
    const row = mapHistoryRecord(record, publicKey);
    if (row) rows.push(row);
  }
  return rows;
}

/** Prepend live rows, de-duplicated by operation id, newest first. */
export function prependHistoryRows(existing: Transaction[], incoming: Transaction[]): Transaction[] {
  const seen = new Set(existing.map((row) => row.id));
  const fresh = incoming.filter((row) => !seen.has(row.id));
  return [...fresh, ...existing];
}
