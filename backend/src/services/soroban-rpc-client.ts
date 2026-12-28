import * as StellarSdk from '@stellar/stellar-sdk';
import { getConfig } from '../config/env';
import { NETWORK_PASSPHRASE } from '../config/stellar';

const DEFAULT_RPC_URL = 'https://soroban-testnet.stellar.org';

export interface SorobanTransactionResponse {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  envelopeXdr?: string;
}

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

export interface SorobanHealth {
  status?: string;
  latestLedger?: number;
  /** Oldest ledger still inside the RPC retention window. */
  oldestLedger?: number;
  ledgerRetentionWindow?: number;
}

/**
 * Minimal JSON-RPC client for Soroban transaction, simulation and event calls.
 * The base URL comes from SOROBAN_RPC_URL (testnet by default).
 */
export class SorobanRpcClient {
  constructor(
    private readonly url: string = getConfig().sorobanRpcUrl || DEFAULT_RPC_URL,
  ) {}

  private async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`Soroban RPC ${method} failed with status ${response.status}`);
    }
    const payload = (await response.json()) as {
      error?: { message?: string };
      result?: unknown;
    };
    if (payload.error) {
      throw new Error(payload.error.message || `Soroban RPC ${method} failed`);
    }
    if (
      !payload.result ||
      typeof payload.result !== 'object' ||
      Array.isArray(payload.result)
    ) {
      throw new Error(`Soroban RPC ${method} returned an invalid response`);
    }
    return payload.result as Record<string, unknown>;
  }

  async getLatestLedger(): Promise<number> {
    const result = await this.request('getLatestLedger', {});
    const ledger = Number(result.sequence ?? result.latestLedger ?? 0);
    return Number.isFinite(ledger) ? ledger : 0;
  }

  /** Fetch a transaction result and its original signed envelope from Soroban RPC. */
  async getTransaction(hash: string): Promise<SorobanTransactionResponse> {
    const result = await this.request('getTransaction', { hash });
    const status = result.status;
    if (status !== 'SUCCESS' && status !== 'FAILED' && status !== 'NOT_FOUND') {
      throw new Error('Soroban RPC getTransaction returned an unknown status');
    }
    return {
      status,
      ...(typeof result.envelopeXdr === 'string'
        ? { envelopeXdr: result.envelopeXdr }
        : {}),
    };
  }

  /**
   * Read the persistent anchor by simulation. A null result means that the
   * contract returned `None`; simulation failures (including archived data)
   * are explicit errors so callers can distinguish unavailable state.
   */
  async getAnchor(
    contractId: string,
    seller: string,
    invoiceId: string,
  ): Promise<{ invoiceId: string; digest: string } | null> {
    const transaction = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(seller, '0'),
      { fee: '0', networkPassphrase: NETWORK_PASSPHRASE },
    )
      .addOperation(
        new StellarSdk.Contract(contractId).call(
          'get_anchor',
          new StellarSdk.Address(seller).toScVal(),
          StellarSdk.nativeToScVal(invoiceId, { type: 'string' }),
        ),
      )
      .setTimeout(30)
      .build();
    const result = await this.request('simulateTransaction', { transaction: transaction.toXDR() });
    if (typeof result.error === 'string') {
      throw new Error(`Could not read the receipt anchor: ${result.error}`);
    }
    const simulationResults = result.results;
    const firstResult =
      Array.isArray(simulationResults) &&
      simulationResults[0] &&
      typeof simulationResults[0] === 'object'
        ? (simulationResults[0] as Record<string, unknown>)
        : undefined;
    const retvalXdr = firstResult?.xdr;
    if (typeof retvalXdr !== 'string') {
      throw new Error('Soroban RPC simulation returned no anchor value');
    }
    const nativeValue: unknown = StellarSdk.scValToNative(
      StellarSdk.xdr.ScVal.fromXDR(retvalXdr, 'base64'),
    );
    if (nativeValue === null || nativeValue === undefined) return null;
    if (typeof nativeValue !== 'object') {
      throw new Error('Soroban RPC returned an invalid receipt anchor');
    }
    const value = nativeValue as Record<string, unknown>;
    const digest = value.digest;
    if (
      typeof value.invoice_id !== 'string' ||
      !ArrayBuffer.isView(digest) ||
      digest.byteLength !== 32
    ) {
      throw new Error('Soroban RPC returned an invalid receipt anchor');
    }
    return {
      invoiceId: value.invoice_id,
      digest: Buffer.from(digest.buffer, digest.byteOffset, digest.byteLength).toString('hex'),
    };
  }

  /**
   * Read the batch record for `(seller, root)` by simulation. A null result
   * means the contract returned `None`; simulation failures are explicit
   * errors, as in `getAnchor`.
   */
  async getBatchAnchor(
    contractId: string,
    seller: string,
    root: string,
  ): Promise<{ root: string; leafCount: number } | null> {
    const transaction = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(seller, '0'),
      { fee: '0', networkPassphrase: NETWORK_PASSPHRASE },
    )
      .addOperation(
        new StellarSdk.Contract(contractId).call(
          'get_batch',
          new StellarSdk.Address(seller).toScVal(),
          StellarSdk.nativeToScVal(Buffer.from(root, 'hex'), { type: 'bytes' }),
        ),
      )
      .setTimeout(30)
      .build();
    const result = await this.request('simulateTransaction', { transaction: transaction.toXDR() });
    if (typeof result.error === 'string') {
      throw new Error(`Could not read the batch anchor: ${result.error}`);
    }
    const simulationResults = result.results;
    const firstResult =
      Array.isArray(simulationResults) &&
      simulationResults[0] &&
      typeof simulationResults[0] === 'object'
        ? (simulationResults[0] as Record<string, unknown>)
        : undefined;
    const retvalXdr = firstResult?.xdr;
    if (typeof retvalXdr !== 'string') {
      throw new Error('Soroban RPC simulation returned no batch anchor value');
    }
    const nativeValue: unknown = StellarSdk.scValToNative(
      StellarSdk.xdr.ScVal.fromXDR(retvalXdr, 'base64'),
    );
    if (nativeValue === null || nativeValue === undefined) return null;
    if (typeof nativeValue !== 'object') {
      throw new Error('Soroban RPC returned an invalid batch anchor');
    }
    const value = nativeValue as Record<string, unknown>;
    const storedRoot = value.root;
    const leafCount = Number(value.leaf_count);
    if (
      !ArrayBuffer.isView(storedRoot) ||
      storedRoot.byteLength !== 32 ||
      !Number.isInteger(leafCount) ||
      leafCount <= 0
    ) {
      throw new Error('Soroban RPC returned an invalid batch anchor');
    }
    return {
      root: Buffer.from(storedRoot.buffer, storedRoot.byteOffset, storedRoot.byteLength).toString('hex'),
      leafCount,
    };
  }

  async getEvents(params: {
    startLedger?: number;
    cursor?: string;
    contractIds?: string[];
    topics?: string[][];
    limit?: number;
    signal?: AbortSignal;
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

    const result = await this.request('getEvents', requestParams, params.signal);
    const rpcEvents = Array.isArray(result.events) ? result.events : [];
    const events: SorobanEventRecord[] = rpcEvents
      .filter((event): event is Record<string, unknown> => (
        Boolean(event) && typeof event === 'object' && !Array.isArray(event)
      ))
      .map((event) => ({
        id: typeof event.id === 'string' ? event.id : undefined,
        contractId: typeof event.contractId === 'string' ? event.contractId : undefined,
        ledger: Number(event.ledger ?? 0),
        txHash:
          (typeof event.txHash === 'string' && event.txHash) ||
          (typeof event.transactionHash === 'string' && event.transactionHash) ||
          '',
        topics: Array.isArray(event.topic)
          ? event.topic.filter((topic): topic is string => typeof topic === 'string')
          : Array.isArray(event.topics)
            ? event.topics.filter((topic): topic is string => typeof topic === 'string')
            : [],
        value: typeof event.value === 'string' ? event.value : '',
        closedAt:
          typeof event.closedAt === 'string'
            ? event.closedAt
            : typeof event.ledgerClosedAt === 'string'
              ? event.ledgerClosedAt
              : undefined,
        pagingToken:
          typeof event.pagingToken === 'string'
            ? event.pagingToken
            : typeof event.paging_token === 'string'
              ? event.paging_token
              : undefined,
      }));

    const lastCursor = events[events.length - 1]?.pagingToken;
    const nextCursor = typeof result.cursor === 'string' && result.cursor ? result.cursor : lastCursor;
    return {
      events,
      latestLedger:
        typeof result.latestLedger === 'number' ? result.latestLedger : undefined,
      ...(nextCursor ? { cursor: nextCursor } : {}),
    };
  }

  /** `getHealth` reports the ledger retention window (`oldestLedger`). */
  async getHealth(signal?: AbortSignal): Promise<SorobanHealth> {
    const result = await this.request('getHealth', {}, signal);
    return {
      ...(typeof result.status === 'string' ? { status: result.status } : {}),
      ...(typeof result.latestLedger === 'number' ? { latestLedger: result.latestLedger } : {}),
      ...(typeof result.oldestLedger === 'number' ? { oldestLedger: result.oldestLedger } : {}),
      ...(typeof result.ledgerRetentionWindow === 'number'
        ? { ledgerRetentionWindow: result.ledgerRetentionWindow }
        : {}),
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
