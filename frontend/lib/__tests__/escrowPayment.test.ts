import { describe, expect, it, vi } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';
import {
  applySourceAccountAuth,
  assembleAndSignEscrow,
  assembleEscrowTransaction,
  buildEscrowOperation,
  confirmEscrowCall,
  decodeEscrowError,
  escrowContractId,
  escrowInvoiceKey,
  escrowSimulationFees,
  escrowTokenAddress,
  isStaleFootprintError,
  type EscrowDeps,
  type EscrowInvoice,
} from '../escrow';

const PAYER = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
const OTHER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));
const INVOICE_KEY = 'ab'.repeat(32);
const TX_HASH = 'cd'.repeat(32);

const invoice: EscrowInvoice = {
  id: 'inv_escrow_1',
  settlement: 'escrow',
  escrowContractId: CONTRACT,
  tokenContractAddress: TOKEN,
  escrowInvoiceKey: INVOICE_KEY,
  amount: '10',
  assetCode: 'USDC',
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  holdSecs: 3600,
};

const account = new StellarSdk.Account(PAYER, '1');

function parsedSimulation(overrides: Record<string, unknown> = {}) {
  const transactionData = new StellarSdk.SorobanDataBuilder().setResourceFee('1000').build();
  return {
    _parsed: true,
    minResourceFee: '5000',
    transactionData: { build: () => transactionData },
    result: { auth: [] },
    ...overrides,
  };
}

function invocation(entry: string, sub: StellarSdk.xdr.SorobanAuthorizedInvocation[] = []) {
  return new StellarSdk.xdr.SorobanAuthorizedInvocation({
    function: StellarSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new StellarSdk.xdr.InvokeContractArgs({
        contractAddress: StellarSdk.Address.fromString(entry).toScAddress(),
        functionName: 'transfer',
        args: [],
      }),
    ),
    subInvocations: sub,
  });
}

function addressAuthEntry(address: string) {
  return new StellarSdk.xdr.SorobanAuthorizationEntry({
    credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new StellarSdk.xdr.SorobanAddressCredentials({
        address: StellarSdk.Address.fromString(address).toScAddress(),
        nonce: StellarSdk.xdr.Int64.fromString('7'),
        signatureExpirationLedger: 0,
        signature: StellarSdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation(address),
  });
}

function mockRpc(options: {
  simulation?: any;
  send?: any;
  poll?: any[];
} = {}) {
  const poll = options.poll ?? [{ status: 'SUCCESS', ledger: 42 }];
  let pollIndex = 0;
  return {
    simulateTransaction: vi.fn(async () => options.simulation ?? parsedSimulation()),
    sendTransaction: vi.fn(async () => options.send ?? { status: 'PENDING', hash: TX_HASH }),
    getTransaction: vi.fn(async () => poll[Math.min(pollIndex++, poll.length - 1)]),
  };
}

function depsWith(rpc: ReturnType<typeof mockRpc>, overrides: Partial<EscrowDeps> = {}): EscrowDeps {
  return {
    rpc,
    loadAccount: async () => account,
    signTransaction: vi.fn(async (xdr: string) => xdr),
    sleep: async () => {},
    ...overrides,
  };
}

describe('escrow configuration helpers', () => {
  it('reads contract, token and invoice key configuration', () => {
    expect(escrowContractId(invoice)).toBe(CONTRACT);
    expect(escrowTokenAddress(invoice)).toBe(TOKEN);
    expect(escrowInvoiceKey(invoice)).toBe(INVOICE_KEY);
  });

  it('reports resource, inclusion and total simulation fee fields', () => {
    expect(escrowSimulationFees({ minResourceFee: '1234' }, '200')).toEqual({
      resourceFee: '1234',
      inclusionFee: '200',
      totalFee: '1434',
      minResourceFee: '1234',
    });
  });
});

describe('escrow build, simulate, assemble and poll', () => {
  it('builds the fund invocation with blob invoice key, payer and token amount', async () => {
    const rpc = mockRpc();
    const simulation = await buildEscrowOperation(invoice, 'fund', PAYER, depsWith(rpc));

    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1);
    const operation: any = simulation.transaction.operations[0];
    expect(operation.type).toBe('invokeHostFunction');
    const invoke = operation.func.invokeContract();
    expect(invoke.functionName().toString()).toBe('fund');
    const args = invoke.args();
    expect(args).toHaveLength(3);
    expect(StellarSdk.scValToNative(args[0])).toBe(PAYER);
    expect(Buffer.from(args[1].bytes()).toString('hex')).toBe(INVOICE_KEY);
    expect(StellarSdk.scValToNative(args[2])).toBe(100_000_000n);
    expect(simulation.resourceFee).toBe('5000');
    expect(simulation.inclusionFee).toBe('100');
    expect(simulation.totalFee).toBe('5100');
    expect(simulation.tokenAmount).toBe('100000000');
  });

  it('builds the create invocation with token contract, expiry, hold and void quorum', async () => {
    const rpc = mockRpc();
    const simulation = await buildEscrowOperation(invoice, 'create', PAYER, depsWith(rpc));
    const invoke: any = (simulation.transaction.operations[0] as any).func.invokeContract();
    const args = invoke.args();
    expect(invoke.functionName().toString()).toBe('create');
    expect(args).toHaveLength(7);
    expect(StellarSdk.scValToNative(args[0])).toBe(PAYER);
    expect(Buffer.from(args[1].bytes()).toString('hex')).toBe(INVOICE_KEY);
    expect(StellarSdk.scValToNative(args[2])).toBe(TOKEN);
    expect(StellarSdk.scValToNative(args[3])).toBe(100_000_000n);
    expect(StellarSdk.scValToNative(args[5])).toBe(3600n);
    expect(args[6].switch().name).toBe('scvVoid');
  });

  it('builds release and refund with only the invoice key', async () => {
    for (const method of ['release', 'refund'] as const) {
      const rpc = mockRpc();
      const simulation = await buildEscrowOperation(invoice, method, PAYER, depsWith(rpc));
      const invoke: any = (simulation.transaction.operations[0] as any).func.invokeContract();
      expect(invoke.functionName().toString()).toBe(method);
      expect(invoke.args()).toHaveLength(1);
    }
  });

  it('uses source-account auth for the payer nested transfer and keeps other entries', () => {
    const simulation = parsedSimulation({
      result: { auth: [addressAuthEntry(PAYER), addressAuthEntry(OTHER)] },
    });
    const updated = applySourceAccountAuth(simulation, PAYER);
    const [payerEntry, otherEntry] = updated.result.auth;
    expect(payerEntry.credentials().switch().name).toBe('sorobanCredentialsSourceAccount');
    expect(otherEntry.credentials().switch().name).toBe('sorobanCredentialsAddress');
  });

  it('applies source-account auth to the simulated auth entries before signing', async () => {
    const simulation = parsedSimulation({
      result: { auth: [addressAuthEntry(PAYER)] },
    });
    const rpc = mockRpc({ simulation });
    const built = await buildEscrowOperation(invoice, 'fund', PAYER, depsWith(rpc));
    expect(built.result.result.auth[0].credentials().switch().name).toBe(
      'sorobanCredentialsSourceAccount',
    );
    const assembled = await assembleEscrowTransaction(
      built.transaction,
      built.result,
      depsWith(rpc),
    );
    const op: any = assembled.operations[0];
    expect(op.auth[0].credentials().switch().name).toBe('sorobanCredentialsSourceAccount');
    expect(Number(assembled.fee)).toBeGreaterThanOrEqual(5000);
  });

  it('assembles, signs, submits and polls through NOT_FOUND until SUCCESS', async () => {
    const rpc = mockRpc({
      poll: [{ status: 'NOT_FOUND' }, { status: 'NOT_FOUND' }, { status: 'SUCCESS' }],
    });
    const deps = depsWith(rpc);
    const result = await assembleAndSignEscrow(invoice, 'fund', PAYER, undefined, deps);
    expect(result.hash).toBe(TX_HASH);
    expect(result.refreshed).toBeUndefined();
    expect(deps.signTransaction).toHaveBeenCalledTimes(1);
    expect(rpc.sendTransaction).toHaveBeenCalledTimes(1);
    expect(rpc.getTransaction).toHaveBeenCalledTimes(3);
    expect(rpc.getTransaction).toHaveBeenCalledWith(TX_HASH);
  });

  it('throws when polling returns a failed transaction', async () => {
    const rpc = mockRpc({
      poll: [{ status: 'FAILED', resultXdr: '', error: 'Error(Contract, #8)' }],
    });
    await expect(
      assembleAndSignEscrow(invoice, 'release', PAYER, undefined, depsWith(rpc)),
    ).rejects.toThrow('hold period has not elapsed');
  });

  it('re-simulates once when the footprint becomes stale while the wallet is open', async () => {
    const rpc = mockRpc();
    rpc.sendTransaction
      .mockRejectedValueOnce(new Error('HostError: footprint is stale; restore required'))
      .mockResolvedValueOnce({ status: 'PENDING', hash: TX_HASH });
    const onRefresh = vi.fn();
    const deps = depsWith(rpc);
    const result = await assembleAndSignEscrow(invoice, 'fund', PAYER, onRefresh, deps);
    expect(result.hash).toBe(TX_HASH);
    expect(result.refreshed).toBe(true);
    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(2);
    expect(deps.signTransaction).toHaveBeenCalledTimes(2);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not re-simulate for a normal contract failure', async () => {
    const rpc = mockRpc();
    rpc.sendTransaction.mockRejectedValueOnce(new Error('Error(Contract, #5)'));
    const deps = depsWith(rpc);
    await expect(
      assembleAndSignEscrow(invoice, 'fund', PAYER, undefined, deps),
    ).rejects.toThrow('expired');
    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it('decodes every simulation failure', () => {
    expect(decodeEscrowError(new Error('insufficient balance'))).toContain('Insufficient token balance');
    expect(decodeEscrowError(new Error('missing trustline'))).toContain('Missing trustline for the underlying asset.');
    expect(decodeEscrowError(new Error('invoice expired'))).toContain('expired');
    expect(decodeEscrowError(new Error('overfunded invalidstate'))).toContain('already funded');
    expect(decodeEscrowError({ error: 'HostError: Error(Contract, #1)' })).toContain('already registered');
    expect(decodeEscrowError({ error: 'HostError: Error(Contract, #2)' })).toContain('not been created');
    expect(decodeEscrowError({ error: 'HostError: Error(Contract, #5)' })).toContain('expired');
    expect(decodeEscrowError({ error: 'HostError: Error(Contract, #6)' })).toContain('already funded');
    expect(decodeEscrowError({ error: 'HostError: Error(Contract, #7)' })).toContain('already funded');
    expect(decodeEscrowError({ error: 'HostError: Error(Contract, #8)' })).toContain('hold period');
    expect(decodeEscrowError({ error: 'HostError: Error(Contract, #14)' })).toContain('seller');
    expect(isStaleFootprintError(new Error('restore_preamble required'))).toBe(true);
    expect(isStaleFootprintError(new Error('Error(Contract, #8)'))).toBe(false);
  });

  it('surfaces decoded simulate failures from buildEscrowOperation', async () => {
    const rpc = mockRpc({
      simulation: { _parsed: true, error: 'HostError: Error(Contract, #8)' },
    });
    await expect(
      buildEscrowOperation(invoice, 'fund', PAYER, depsWith(rpc)),
    ).rejects.toThrow('hold period has not elapsed');
  });

  it('confirmEscrowCall returns all fee fields from the simulation', async () => {
    const rpc = mockRpc();
    const deps = depsWith(rpc);
    const simulation = await buildEscrowOperation(invoice, 'fund', PAYER, deps);
    const result = await confirmEscrowCall(simulation, invoice, 'fund', PAYER, undefined, deps);
    expect(result).toMatchObject({
      hash: TX_HASH,
      resourceFee: '5000',
      inclusionFee: '100',
      totalFee: '5100',
      tokenAmount: '100000000',
    });
  });
});
