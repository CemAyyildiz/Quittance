import { describe, expect, it, vi } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';
import {
  CursorExpiredError,
  RpcPort,
  SorobanRpcService,
  SorobanRpcUnavailableError,
  decodeScVal,
  encodeScVal,
} from '../soroban-rpc.service';

function fakeServer(overrides: Partial<RpcPort> = {}): RpcPort {
  return {
    getLatestLedger: vi.fn(async () => ({ id: 'ledger-hash', sequence: 123, protocolVersion: '22' })),
    getTransaction: vi.fn(async () => ({
      status: StellarSdk.rpc.Api.GetTransactionStatus.NOT_FOUND,
      latestLedger: 123,
      latestLedgerCloseTime: 0,
      oldestLedger: 100,
      oldestLedgerCloseTime: 0,
    }) as StellarSdk.rpc.Api.GetTransactionResponse),
    simulateTransaction: vi.fn(async () => ({
      _parsed: true,
      id: 'sim-1',
      latestLedger: 123,
      events: [],
      transactionData: {} as never,
      minResourceFee: '100',
      cost: {} as never,
      result: { auth: [], retval: StellarSdk.nativeToScVal('read-result', { type: 'string' }) },
    }) as StellarSdk.rpc.Api.SimulateTransactionResponse),
    getEvents: vi.fn(async () => ({ latestLedger: 123, events: [] })),
    getNetwork: vi.fn(async () => ({ passphrase: StellarSdk.Networks.TESTNET, friendbotUrl: '', protocolVersion: '22' })),
    getHealth: vi.fn(async () => ({ status: 'healthy' as const })),
    ...overrides,
  };
}

describe('SorobanRpcService', () => {
  it('reads latest ledger and returns typed SUCCESS, FAILED, and NOT_FOUND transaction results', async () => {
    const success = fakeServer({
      getTransaction: vi.fn(async () => ({ status: StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS, ledger: 121 }) as StellarSdk.rpc.Api.GetTransactionResponse),
    });
    const failed = fakeServer({
      getTransaction: vi.fn(async () => ({ status: StellarSdk.rpc.Api.GetTransactionStatus.FAILED, ledger: 122 }) as StellarSdk.rpc.Api.GetTransactionResponse),
    });
    const missing = fakeServer();
    expect((await new SorobanRpcService({ servers: [success] }).getLatestLedger()).sequence).toBe(123);
    expect((await new SorobanRpcService({ servers: [success] }).getTransaction('a'.repeat(64))).status).toBe('SUCCESS');
    expect((await new SorobanRpcService({ servers: [failed] }).getTransaction('b'.repeat(64))).status).toBe('FAILED');
    expect(await new SorobanRpcService({ servers: [missing] }).getTransaction('c'.repeat(64))).toMatchObject({
      status: 'NOT_FOUND', oldestLedger: 100, latestLedger: 123,
    });
  });

  it('simulates a read-only contract call and decodes the returned ScVal', async () => {
    const server = fakeServer();
    const service = new SorobanRpcService({ servers: [server] });
    const result = await service.simulateRead(
      StellarSdk.Address.contract(Buffer.alloc(32, 7)).toString(),
      'get_value',
      [{ type: 'u64', value: 9n }],
      StellarSdk.Keypair.random().publicKey(),
    );
    expect(result).toBe('read-result');
    expect(server.simulateTransaction).toHaveBeenCalledOnce();
  });

  it('encodes and decodes Address, Bytes, String, Symbol, i128, and u64 ScVals', () => {
    const address = StellarSdk.Keypair.random().publicKey();
    const values = [
      [{ type: 'address', value: address }, address],
      [{ type: 'bytes', value: '00a1ff' }, '00a1ff'],
      [{ type: 'string', value: 'memo' }, 'memo'],
      [{ type: 'symbol', value: 'locked' }, 'locked'],
      [{ type: 'i128', value: -123456789012345678n }, '-123456789012345678'],
      [{ type: 'u64', value: 18446744073709551615n }, '18446744073709551615'],
    ] as const;
    for (const [input, expected] of values) expect(decodeScVal(encodeScVal(input))).toEqual(expected);
  });

  it('passes a cursor through and returns a cursor when an empty page advances', async () => {
    const getEvents = vi.fn(async () => ({ latestLedger: 456, events: [], cursor: 'ledger-cursor-456' }) as never);
    const server = fakeServer({ getEvents });
    const filter: StellarSdk.rpc.Api.EventFilter = { type: 'contract', contractIds: ['C'.padEnd(57, 'A')] };
    const page = await new SorobanRpcService({ servers: [server] }).getEvents(filter, 'cursor-before');
    expect(getEvents).toHaveBeenCalledWith({ filters: [filter], cursor: 'cursor-before', limit: 100 });
    expect(page).toMatchObject({ events: [], cursor: 'ledger-cursor-456', latestLedger: 456 });
  });

  it('turns expired event cursors into CursorExpiredError with the oldest retained ledger', async () => {
    const server = fakeServer({ getEvents: vi.fn(async () => { throw new Error('cursor expired; oldest available ledger: 900'); }) });
    await expect(new SorobanRpcService({ servers: [server] }).getEvents({ type: 'contract' }, 'old-cursor'))
      .rejects.toMatchObject({ name: 'CursorExpiredError', oldestAvailableLedger: 900 });
  });

  it('polls transactions with bounded backoff until a terminal result', async () => {
    const getTransaction = vi.fn()
      .mockResolvedValueOnce({ status: StellarSdk.rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 1, oldestLedger: 1 })
      .mockResolvedValueOnce({ status: StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS, ledger: 2 });
    const sleeps: number[] = [];
    const service = new SorobanRpcService({
      servers: [fakeServer({ getTransaction: getTransaction as RpcPort['getTransaction'] })],
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect((await service.waitForTransaction('d'.repeat(64), Date.now() + 5_000)).status).toBe('SUCCESS');
    expect(sleeps).toEqual([250]);
  });

  it('fails over to another configured endpoint and reports health without throwing', async () => {
    const broken = fakeServer({ getLatestLedger: vi.fn(async () => { throw new Error('offline'); }) });
    const healthy = fakeServer();
    const service = new SorobanRpcService({ servers: [broken, healthy], retries: 2, sleep: async () => undefined });
    expect((await service.checkHealth()).latestLedger).toBe(123);
    expect(healthy.getLatestLedger).toHaveBeenCalledOnce();
    expect(await new SorobanRpcService({ urls: [] }).checkHealth()).toEqual({ configured: false, reachable: false });
  });

  it('opens its circuit after repeated upstream failures', async () => {
    const broken = fakeServer({ getLatestLedger: vi.fn(async () => { throw new Error('offline'); }) });
    const service = new SorobanRpcService({ servers: [broken], retries: 0, sleep: async () => undefined });
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(service.getLatestLedger()).rejects.toBeInstanceOf(SorobanRpcUnavailableError);
    await expect(service.getLatestLedger()).rejects.toThrow(/circuit breaker is open/);
  });

  it('checks passphrase mismatches when both peers respond and tolerates unavailable metadata', async () => {
    const originalFetch = globalThis.fetch;
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        network_passphrase: StellarSdk.Networks.TESTNET,
      }), { status: 200 })));
      await expect(new SorobanRpcService({ servers: [fakeServer()] }).assertMatchesHorizonNetwork()).resolves.toBeUndefined();

      const wrongNetwork = fakeServer({
        getNetwork: vi.fn(async () => ({
          passphrase: StellarSdk.Networks.PUBLIC,
          friendbotUrl: '',
          protocolVersion: '22',
        })),
      });
      await expect(new SorobanRpcService({ servers: [wrongNetwork] }).assertMatchesHorizonNetwork())
        .rejects.toMatchObject({ name: 'RpcNetworkMismatchError' });

      vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
      await expect(new SorobanRpcService({ servers: [fakeServer()] }).assertMatchesHorizonNetwork()).resolves.toBeUndefined();
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
  });
});
