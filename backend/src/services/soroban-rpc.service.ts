import * as StellarSdk from '@stellar/stellar-sdk';
import { getConfig } from '../config/env';
import { NETWORK_PASSPHRASE, STELLAR_HORIZON_URL } from '../config/stellar';
import { observeUpstream } from '../utils/metrics';

const config = getConfig();
const RPC_TIMEOUT_MS = 4_000;
const RPC_FAILURE_THRESHOLD = 3;
const RPC_COOLDOWN_MS = 15_000;

export type RpcTransactionStatus =
  | { status: 'SUCCESS'; ledger: number; result: StellarSdk.rpc.Api.GetSuccessfulTransactionResponse }
  | { status: 'FAILED'; ledger: number; result: StellarSdk.rpc.Api.GetFailedTransactionResponse }
  | { status: 'NOT_FOUND'; oldestLedger: number; latestLedger: number };

export type ScValInput =
  | { type: 'address'; value: string }
  | { type: 'bytes'; value: Uint8Array | string }
  | { type: 'string'; value: string }
  | { type: 'symbol'; value: string }
  | { type: 'i128'; value: bigint | string }
  | { type: 'u64'; value: bigint | string };

export interface EventPage {
  events: StellarSdk.rpc.Api.EventResponse[];
  cursor: string | undefined;
  latestLedger: number;
}

export class SorobanRpcUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SorobanRpcUnavailableError';
  }
}

export class CursorExpiredError extends Error {
  constructor(public readonly oldestAvailableLedger: number, message = 'Soroban RPC event cursor expired') {
    super(message);
    this.name = 'CursorExpiredError';
  }
}

export class RpcNetworkMismatchError extends Error {
  constructor(public readonly rpcPassphrase: string, public readonly horizonPassphrase: string) {
    super('Soroban RPC and Horizon are configured for different Stellar networks');
    this.name = 'RpcNetworkMismatchError';
  }
}

export type RpcPort = Pick<StellarSdk.rpc.Server,
  'getLatestLedger' | 'getTransaction' | 'simulateTransaction' | 'getEvents' | 'getNetwork' | 'getHealth'>;

export interface SorobanRpcServiceOptions {
  urls?: readonly string[];
  servers?: readonly RpcPort[];
  timeoutMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function scValFromNative(input: ScValInput): StellarSdk.xdr.ScVal {
  switch (input.type) {
    case 'address': return StellarSdk.Address.fromString(input.value).toScVal();
    case 'bytes': return StellarSdk.nativeToScVal(typeof input.value === 'string' ? Buffer.from(input.value, 'hex') : input.value, { type: 'bytes' });
    case 'string': return StellarSdk.nativeToScVal(input.value, { type: 'string' });
    case 'symbol': return StellarSdk.nativeToScVal(input.value, { type: 'symbol' });
    case 'i128': return StellarSdk.nativeToScVal(BigInt(input.value), { type: 'i128' });
    case 'u64': return StellarSdk.nativeToScVal(BigInt(input.value), { type: 'u64' });
  }
}

export function scValToNative(value: StellarSdk.xdr.ScVal): unknown {
  const native = StellarSdk.scValToNative(value);
  if (native instanceof StellarSdk.Address) return native.toString();
  if (Buffer.isBuffer(native) || native instanceof Uint8Array) return Buffer.from(native).toString('hex');
  if (typeof native === 'bigint') return native.toString();
  return native;
}

export function encodeScVal(value: ScValInput): string {
  return scValFromNative(value).toXDR('base64');
}

export function decodeScVal(value: string): unknown {
  return scValToNative(StellarSdk.xdr.ScVal.fromXDR(value, 'base64'));
}

function parseOldestLedger(message: string): number | undefined {
  const match = /(?:oldest|earliest)(?: available)? ledger(?: sequence)?\s*[:=#]?\s*(\d+)/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
}

function isCursorExpired(error: unknown): boolean {
  return /cursor.*(?:expired|retention|oldest|not found)/i.test(errorText(error));
}

export class SorobanRpcService {
  private readonly servers: RpcPort[];
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private failures = 0;
  private openUntil = 0;
  private nextServer = 0;

  constructor(options: SorobanRpcServiceOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? RPC_TIMEOUT_MS;
    this.retries = options.retries ?? 1;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.servers = [...(options.servers ?? (options.urls ?? config.sorobanRpcUrls).map((url) =>
      new StellarSdk.rpc.Server(url, { timeout: this.timeoutMs }) as unknown as RpcPort))];
  }

  get configured(): boolean { return this.servers.length > 0; }

  private async call<T>(operation: string, fn: (server: RpcPort) => Promise<T>): Promise<T> {
    if (this.servers.length === 0) throw new SorobanRpcUnavailableError('No Soroban RPC URL is configured');
    if (Date.now() < this.openUntil) throw new SorobanRpcUnavailableError('Soroban RPC circuit breaker is open');
    const attempts = Math.min(this.servers.length, this.retries + 1);
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const index = (this.nextServer + attempt) % this.servers.length;
      try {
        const value = await observeUpstream('soroban_rpc', operation, () => fn(this.servers[index]!));
        this.failures = 0;
        this.openUntil = 0;
        this.nextServer = (index + 1) % this.servers.length;
        return value;
      } catch (error) {
        lastError = error;
        this.failures += 1;
        if (this.failures >= RPC_FAILURE_THRESHOLD) this.openUntil = Date.now() + RPC_COOLDOWN_MS;
        if (attempt + 1 < attempts) await this.sleep(Math.min(100 * 2 ** attempt, 1_000));
      }
    }
    throw new SorobanRpcUnavailableError(`Soroban RPC ${operation} failed`, { cause: lastError });
  }

  getLatestLedger() {
    return this.call('getLatestLedger', (server) => server.getLatestLedger());
  }

  async getTransaction(hash: string): Promise<RpcTransactionStatus> {
    const result = await this.call('getTransaction', (server) => server.getTransaction(hash));
    if (result.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) return { status: 'SUCCESS', ledger: result.ledger, result };
    if (result.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) return { status: 'FAILED', ledger: result.ledger, result };
    return { status: 'NOT_FOUND', oldestLedger: result.oldestLedger, latestLedger: result.latestLedger };
  }

  async simulateRead(contractId: string, method: string, args: ScValInput[], source = config.sellerPublicKey): Promise<unknown> {
    if (!source) throw new SorobanRpcUnavailableError('SELLER_PUBLIC_KEY is required as the simulation source account');
    const account = new StellarSdk.Account(source, '0');
    const contract = new StellarSdk.Contract(contractId);
    const transaction = new StellarSdk.TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: NETWORK_PASSPHRASE,
    }).addOperation(contract.call(method, ...args.map(scValFromNative))).setTimeout(30).build();
    const response = await this.call('simulateTransaction', (server) => server.simulateTransaction(transaction));
    if (StellarSdk.rpc.Api.isSimulationError(response)) {
      const code = /Error\(Contract,\s*#(\d+)\)/.exec(response.error)?.[1];
      throw new Error(code ? `Soroban simulation failed with contract error ${code}` : `Soroban simulation failed: ${response.error}`);
    }
    if (!response.result) return undefined;
    return scValToNative(response.result.retval);
  }

  async getEvents(filter: StellarSdk.rpc.Api.EventFilter, cursor?: string): Promise<EventPage> {
    try {
      const response = await this.call('getEvents', (server) => server.getEvents({
        filters: [filter],
        ...(cursor ? { cursor } : { startLedger: 0 }),
        limit: 100,
      }));
      const extra = response as typeof response & { cursor?: string };
      return { events: response.events, cursor: extra.cursor ?? response.events.at(-1)?.pagingToken ?? cursor, latestLedger: response.latestLedger };
    } catch (error) {
      if (cursor && isCursorExpired(error)) {
        const message = errorText(error);
        const oldest = parseOldestLedger(message);
        if (oldest !== undefined) throw new CursorExpiredError(oldest, message);
        const ledger = await this.getLatestLedger();
        throw new CursorExpiredError(ledger.sequence, message);
      }
      throw error;
    }
  }

  async waitForTransaction(hash: string, deadline: number): Promise<Exclude<RpcTransactionStatus, { status: 'NOT_FOUND' }>> {
    let delay = 250;
    while (Date.now() < deadline) {
      const result = await this.getTransaction(hash);
      if (result.status !== 'NOT_FOUND') return result;
      await this.sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
      delay = Math.min(delay * 2, 2_000);
    }
    throw new Error(`Soroban transaction ${hash} was not found before the deadline`);
  }

  async checkHealth(): Promise<{ configured: boolean; reachable: boolean; latestLedger?: number }> {
    if (!this.configured) return { configured: false, reachable: false };
    try {
      const ledger = await this.getLatestLedger();
      return { configured: true, reachable: true, latestLedger: ledger.sequence };
    } catch {
      return { configured: true, reachable: false };
    }
  }

  async assertMatchesHorizonNetwork(): Promise<void> {
    if (!this.configured) return;
    // A partner outage must not prevent the API from starting; health detail
    // reports reachability and the worker can recover when either endpoint
    // returns. A mismatch is actionable only when both peers report metadata.
    const [networkResult, horizonResult] = await Promise.allSettled([
      this.call('getNetwork', (server) => server.getNetwork()),
      fetch(`${STELLAR_HORIZON_URL.replace(/\/$/, '')}/`, { signal: AbortSignal.timeout(this.timeoutMs) }),
    ]);
    if (networkResult.status !== 'fulfilled' || horizonResult.status !== 'fulfilled' || !horizonResult.value.ok) return;
    const network = networkResult.value;
    const root = await horizonResult.value.json() as { network_passphrase?: string };
    const horizonPassphrase = root.network_passphrase;
    const rpcPassphrase = network.passphrase;
    if (!horizonPassphrase || rpcPassphrase !== horizonPassphrase || rpcPassphrase !== NETWORK_PASSPHRASE) {
      throw new RpcNetworkMismatchError(rpcPassphrase, horizonPassphrase ?? 'unknown');
    }
  }
}

export const sorobanRpcService = new SorobanRpcService();
export default sorobanRpcService;
