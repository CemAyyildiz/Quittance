import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';

import { SorobanRpcClient } from '../src/services/soroban-rpc-client';
import { NETWORK_PASSPHRASE } from '../src/config/stellar';

const SELLER = StellarSdk.Keypair.random().publicKey();
const INVOICE_ID = '11111111-1111-1111-1111-111111111111';
const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const fetchMock = vi.fn();

function rpcResponse(result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function encodedReceipt(invoiceId: string, digest: Uint8Array): string {
  const entry = (key: string, value: StellarSdk.xdr.ScVal) =>
    new StellarSdk.xdr.ScMapEntry({
      key: StellarSdk.xdr.ScVal.scvSymbol(key),
      val: value,
    });
  return StellarSdk.xdr.ScVal.scvMap([
    entry('invoice_id', StellarSdk.nativeToScVal(invoiceId, { type: 'string' })),
    entry('digest', StellarSdk.nativeToScVal(digest, { type: 'bytes' })),
  ]).toXDR('base64');
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SorobanRpcClient anchor checks', () => {
  it('fetches transaction status and signed envelope from Soroban RPC', async () => {
    fetchMock.mockResolvedValueOnce(rpcResponse({
      status: 'SUCCESS',
      envelopeXdr: 'envelope-xdr',
    }));

    const response = await new SorobanRpcClient('https://rpc.example').getTransaction('a'.repeat(64));

    expect(response).toEqual({ status: 'SUCCESS', envelopeXdr: 'envelope-xdr' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
      method: 'getTransaction',
      params: { hash: 'a'.repeat(64) },
    });
  });

  it('simulates get_anchor and decodes the invoice id and digest', async () => {
    fetchMock.mockResolvedValueOnce(rpcResponse({
      results: [{ xdr: encodedReceipt(INVOICE_ID, new Uint8Array(32).fill(0xab)) }],
    }));

    const response = await new SorobanRpcClient('https://rpc.example').getAnchor(
      CONTRACT_ID,
      SELLER,
      INVOICE_ID,
    );

    expect(response).toEqual({ invoiceId: INVOICE_ID, digest: 'ab'.repeat(32) });
    const request = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    const tx = StellarSdk.TransactionBuilder.fromXDR(
      request.params.transaction,
      NETWORK_PASSPHRASE,
    ) as StellarSdk.Transaction;
    const operation = tx.operations[0];
    expect(operation.type).toBe('invokeHostFunction');
    if (operation.type !== 'invokeHostFunction') throw new Error('Expected contract invocation');
    const call = operation.func.invokeContract();
    expect(StellarSdk.Address.fromScAddress(call.contractAddress()).toString()).toBe(CONTRACT_ID);
    expect(call.functionName().toString()).toBe('get_anchor');
    expect(StellarSdk.Address.fromScVal(call.args()[0]).toString()).toBe(SELLER);
    expect(call.args()[1].str().toString()).toBe(INVOICE_ID);
  });

  it('returns null for an unanchored invoice and surfaces simulation failures', async () => {
    fetchMock.mockResolvedValueOnce(rpcResponse({
      results: [{ xdr: StellarSdk.xdr.ScVal.scvVoid().toXDR('base64') }],
    }));
    await expect(
      new SorobanRpcClient('https://rpc.example').getAnchor(CONTRACT_ID, SELLER, INVOICE_ID),
    ).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce(rpcResponse({ error: 'contract entry is archived' }));
    await expect(
      new SorobanRpcClient('https://rpc.example').getAnchor(CONTRACT_ID, SELLER, INVOICE_ID),
    ).rejects.toThrow('contract entry is archived');
  });
});
