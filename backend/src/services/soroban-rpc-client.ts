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
  pagingToken?: string;
}

export interface GetEventsResponse {
  events: SorobanEventRecord[];
  latestLedger?: number;
  /** Pagination cursor for the next call (last event paging token). */
  cursor?: string;
}

/**
 * Minimal JSON-RPC client for Soroban `getEvents`.
 * The base URL comes from SOROBAN_RPC_URL (testnet by default).
 */
export class SorobanRpcClient {
  constructor(
    private readonly url: string = getConfig().sorobanRpcUrl || DEFAULT_RPC_URL,
  ) {}

  private async rpc(method: string, params: Record<string, unknown>): Promise<any> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params,
      }),
    });
    if (!response.ok) {
      throw new Error(`Soroban RPC ${method} failed with status ${response.status}`);
    }
    const payload = (await response.json()) as any;
    if (payload.error) {
      throw new Error(payload.error.message || `Soroban RPC ${method} failed`);
    }
    return payload.result ?? {};
  }

  async getLatestLedger(): Promise<number> {
    const result = await this.rpc('getLatestLedger', {});
    const ledger = Number(result.sequence ?? result.latestLedger ?? 0);
    return Number.isFinite(ledger) ? ledger : 0;
  }

  async getEvents(params: {
    startLedger?: number;
    cursor?: string;
    contractIds?: string[];
    topics?: string[][];
    limit?: number;
  }): Promise<GetEventsResponse> {
    const filters: Record<string, unknown> = {};
    if (params.contractIds?.length) filters.contractIds = params.contractIds;
    if (params.topics?.length) filters.topics = params.topics;

    const pagination: Record<string, unknown> = { limit: params.limit ?? 100 };
    if (params.cursor) pagination.cursor = params.cursor;

    const requestParams: Record<string, unknown> = {
      filters: Object.keys(filters).length ? [filters] : [],
      pagination,
    };
    if (!params.cursor && params.startLedger !== undefined) {
      requestParams.startLedger = params.startLedger;
    }

    const result = await this.rpc('getEvents', requestParams);
    const events: SorobanEventRecord[] = (result.events ?? []).map((event: any) => ({
      id: event.id,
      contractId: event.contractId,
      ledger: Number(event.ledger ?? 0),
      txHash: event.txHash ?? event.transactionHash ?? '',
      topics: Array.isArray(event.topic) ? event.topic : Array.isArray(event.topics) ? event.topics : [],
      value: event.value ?? '',
      closedAt: event.closedAt ?? event.ledgerClosedAt,
      pagingToken: event.pagingToken ?? event.paging_token,
    }));

    const lastCursor = events[events.length - 1]?.pagingToken;
    return {
      events,
      latestLedger: result.latestLedger,
      ...(result.cursor || lastCursor ? { cursor: result.cursor ?? lastCursor } : {}),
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
