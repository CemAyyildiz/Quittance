import * as StellarSdk from '@stellar/stellar-sdk';
import { getConfig } from '../config/env';

const DEFAULT_RPC_URL = 'https://soroban-testnet.stellar.org';

export interface SorobanEventRecord {
  id?: string;
  contractId?: string;
  ledger: number;
  txHash: string;
  topics: string[];
  value: string;
  closedAt?: string;
}

export interface GetEventsResponse {
  events: SorobanEventRecord[];
  latestLedger?: number;
  /** Opaque pagination token for the next page, when the RPC returns one. */
  cursor?: string;
}

export interface SorobanHealth {
  status?: string;
  latestLedger?: number;
  /** Oldest ledger still inside the RPC retention window. */
  oldestLedger?: number;
  ledgerRetentionWindow?: number;
}

/**
 * Minimal JSON-RPC client for Soroban `getEvents`.
 * The base URL comes from SOROBAN_RPC_URL (testnet by default).
 */
export class SorobanRpcClient {
  constructor(
    private readonly url: string = getConfig().sorobanRpcUrl || DEFAULT_RPC_URL,
  ) {}

  async getEvents(params: {
    startLedger: number;
    contractIds?: string[];
    topics?: string[][];
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<GetEventsResponse> {
    const filters: Record<string, unknown> = {};
    if (params.contractIds?.length) filters.contractIds = params.contractIds;
    if (params.topics?.length) filters.topics = params.topics;
    const pagination: Record<string, unknown> = { limit: params.limit ?? 100 };
    if (params.cursor) pagination.cursor = params.cursor;

    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getEvents',
        params: {
          startLedger: params.startLedger,
          filters: Object.keys(filters).length ? [filters] : [],
          pagination,
        },
      }),
      ...(params.signal ? { signal: params.signal } : {}),
    });

    if (!response.ok) {
      throw new Error(`Soroban RPC getEvents failed with status ${response.status}`);
    }

    const payload = (await response.json()) as any;
    if (payload.error) {
      throw new Error(payload.error.message || 'Soroban RPC getEvents failed');
    }

    const result = payload.result ?? {};
    const events: SorobanEventRecord[] = (result.events ?? []).map((event: any) => ({
      id: event.id,
      contractId: event.contractId,
      ledger: Number(event.ledger ?? 0),
      txHash: event.txHash ?? event.transactionHash ?? '',
      topics: Array.isArray(event.topic) ? event.topic : Array.isArray(event.topics) ? event.topics : [],
      value: event.value ?? '',
      closedAt: event.closedAt,
    }));

    return {
      events,
      latestLedger: result.latestLedger,
      cursor: result.cursor ?? result.pagination?.cursor,
    };
  }

  /** `getHealth` reports the ledger retention window (`oldestLedger`). */
  async getHealth(signal?: AbortSignal): Promise<SorobanHealth> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`Soroban RPC getHealth failed with status ${response.status}`);
    }
    const payload = (await response.json()) as any;
    if (payload.error) {
      throw new Error(payload.error.message || 'Soroban RPC getHealth failed');
    }
    const result = payload.result ?? {};
    return {
      status: result.status,
      latestLedger: typeof result.latestLedger === 'number' ? result.latestLedger : undefined,
      oldestLedger: typeof result.oldestLedger === 'number' ? result.oldestLedger : undefined,
      ledgerRetentionWindow:
        typeof result.ledgerRetentionWindow === 'number'
          ? result.ledgerRetentionWindow
          : undefined,
    };
  }
}

/** Decode a base64 XDR ScVal into a plain JavaScript value. */
export function decodeScVal(xdrBase64: string): unknown {
  if (!xdrBase64) return undefined;
  try {
    const scVal = StellarSdk.xdr.ScVal.fromXDR(xdrBase64, 'base64');
    return StellarSdk.scValToNative(scVal);
  } catch {
    return undefined;
  }
}

export default new SorobanRpcClient();
