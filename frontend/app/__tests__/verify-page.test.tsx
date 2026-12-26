import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Metadata } from 'next';
import {
  Account,
  Address,
  Contract,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import * as freighter from '@stellar/freighter-api';

// Wallet-free verification must never invoke Freighter.
vi.mock('@stellar/freighter-api', () => {
  const forbidden = () => {
    throw new Error('Freighter must not be called on /verify/[id]');
  };
  return {
    isConnected: vi.fn(forbidden),
    getPublicKey: vi.fn(forbidden),
    signTransaction: vi.fn(forbidden),
    isAllowed: vi.fn(forbidden),
    setAllowed: vi.fn(forbidden),
    getNetworkDetails: vi.fn(forbidden),
  };
});

const mockSimulateTransaction = vi.fn();

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual<typeof import('@stellar/stellar-sdk')>('@stellar/stellar-sdk');
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(() => ({ simulateTransaction: mockSimulateTransaction })),
    },
  };
});

const mockGetById = vi.fn();
const mockRestoreArchivedAnchor = vi.fn();
vi.mock('@/lib/api', () => ({
  invoiceApi: { getById: (...args: unknown[]) => mockGetById(...args) },
  restoreArchivedAnchor: (...args: unknown[]) => mockRestoreArchivedAnchor(...args),
}));

const mockGetTransaction = vi.fn();
const mockForTransactionCall = vi.fn();
vi.mock('@/lib/stellar', () => ({
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  getTransaction: (...args: unknown[]) => mockGetTransaction(...args),
  server: {
    operations: () => ({
      forTransaction: () => ({ call: (...args: unknown[]) => mockForTransactionCall(...args) }),
    }),
  },
  loadAccount: vi.fn(),
  getUserPublicKey: vi.fn(),
}));

import VerifyReceiptPage from '../verify/[id]/page';
import { generateMetadata } from '../verify/[id]/layout';
import { buildGetAnchorTransaction, hexToBytes, SIMULATION_SOURCE_ACCOUNT } from '@/lib/anchor';
import { computeReceiptDigest } from '@/lib/receiptDigest';
import { clearSellerSession, saveSellerSession } from '@/lib/seller-session';

const SELLER = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';
const PAYER = 'GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U';
const TX_HASH = 'ab'.repeat(32);
const ANCHOR_TX_HASH = 'cd'.repeat(32);
const INVOICE_ID = '11111111-1111-1111-1111-111111111111';
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const PRIVATE_CUSTOMER_EMAIL = 'accountant-hidden-client@example.com';

const basePaidInvoice = {
  id: INVOICE_ID,
  network: 'TESTNET',
  status: 'PAID',
  amount: 10,
  assetCode: 'XLM',
  memo: 'Invoice INV-001',
  sellerPublicKey: SELLER,
  sellerName: 'Acme Studio',
  payerPublicKey: PAYER,
  paymentTxHash: TX_HASH,
  ledger: 12345,
  paidAt: '2026-01-15T10:30:00.000Z',
  anchoringTxHash: ANCHOR_TX_HASH,
  payments: [
    { txHash: TX_HASH, amount: '10.0000000', payerPublicKey: PAYER, ledger: 12345, paidAt: '2026-01-15T10:30:00.000Z' },
  ],
  customerEmail: PRIVATE_CUSTOMER_EMAIL,
};

function anchorEnvelope(digestHex: string, seller = SELLER, invoiceId = INVOICE_ID): string {
  return new TransactionBuilder(new Account(seller, '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(
      new Contract(CONTRACT_ID).call(
        'anchor',
        new Address(seller).toScVal(),
        nativeToScVal(invoiceId, { type: 'string' }),
        nativeToScVal(hexToBytes(digestHex), { type: 'bytes' }),
      ),
    )
    .setTimeout(30)
    .build()
    .toEnvelope()
    .toXDR('base64');
}

function mockHorizon(
  anchoredDigest: string,
  overrides?: { tx?: Record<string, unknown>; op?: Record<string, unknown> },
) {
  mockGetTransaction.mockImplementation(async (hash: string) => {
    if (hash === ANCHOR_TX_HASH) {
      return { hash, successful: true, source_account: SELLER, envelope_xdr: anchorEnvelope(anchoredDigest) };
    }
    return {
      hash: TX_HASH,
      successful: true,
      memo: 'Invoice INV-001',
      memo_type: 'text',
      ledger_attr: 12345,
      created_at: '2026-01-15T10:30:00Z',
      ...overrides?.tx,
    };
  });
  mockForTransactionCall.mockResolvedValue({
    records: [
      {
        type: 'payment',
        to: SELLER,
        from: PAYER,
        amount: '10.0000000',
        asset_type: 'native',
        transaction_successful: true,
        ...overrides?.op,
      },
    ],
  });
}

function simulation(retval: xdr.ScVal, extra: Record<string, unknown> = {}) {
  return {
    id: 'sim',
    latestLedger: 12346,
    events: [],
    _parsed: true,
    transactionData: {},
    minResourceFee: '100',
    cost: { cpuInsns: '1', memBytes: '1' },
    result: { auth: [], retval },
    ...extra,
  };
}

function mockAnchorStored(digestHex: string, invoiceId = INVOICE_ID) {
  mockSimulateTransaction.mockResolvedValue(
    simulation(
      nativeToScVal({
        invoice_id: nativeToScVal(invoiceId, { type: 'string' }),
        digest: nativeToScVal(hexToBytes(digestHex), { type: 'bytes' }),
      }),
    ),
  );
}

function expectedDigest(): Promise<string> {
  return computeReceiptDigest({ ...basePaidInvoice, networkPassphrase: Networks.TESTNET });
}

async function outcome(value: string) {
  await waitFor(() => expect(screen.getByTestId('verify-outcome')).toHaveAttribute('data-outcome', value));
}

function mismatchFields(): string[] {
  return Array.from(document.querySelectorAll('[data-field]')).map((el) => el.getAttribute('data-field') ?? '');
}

describe('/verify/[id] receipt verification page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'TESTNET');
    vi.stubEnv('NEXT_PUBLIC_SOROBAN_RPC_URL', 'https://soroban-testnet.stellar.org');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('builds a read-only, unsigned, zero-fee get_anchor(seller, invoice_id) simulation', () => {
    const tx = buildGetAnchorTransaction({ contractId: CONTRACT_ID, seller: SELLER, invoiceId: INVOICE_ID });
    expect(tx.source).toBe(SIMULATION_SOURCE_ACCOUNT);
    expect(tx.fee).toBe('0');
    expect(tx.signatures).toHaveLength(0);
    const operation = tx.operations[0];
    if (operation.type !== 'invokeHostFunction') throw new Error('expected a contract call');
    const call = operation.func.invokeContract();
    expect(call.functionName().toString()).toBe('get_anchor');
    const [sellerArg, invoiceArg] = call.args();
    expect(Address.fromScVal(sellerArg).toString()).toBe(SELLER);
    expect(invoiceArg.str().toString()).toBe(INVOICE_ID);
  });

  it('reports verified and anchored, shows digest inputs, and never exposes customer email', async () => {
    const digest = await expectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest);
    mockAnchorStored(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('verified_and_anchored');

    expect(screen.getByText('Verified and anchored')).toBeInTheDocument();
    expect(screen.getByTestId('computed-digest')).toHaveTextContent(digest);
    expect(screen.getByTestId('anchored-digest')).toHaveTextContent(digest);
    expect(screen.getByText(SELLER)).toBeInTheDocument();
    expect(screen.getByText(PAYER)).toBeInTheDocument();
    expect(screen.getByText(TX_HASH)).toBeInTheDocument();
    expect(screen.getByText(CONTRACT_ID)).toBeInTheDocument();
    expect(screen.queryByText(PRIVATE_CUSTOMER_EMAIL)).not.toBeInTheDocument();
    expect(freighter.isConnected).not.toHaveBeenCalled();
    expect(freighter.getPublicKey).not.toHaveBeenCalled();
  });

  it('reports verified but not anchored when the invoice has no anchoring transaction', async () => {
    mockGetById.mockResolvedValue({ success: true, data: { ...basePaidInvoice, anchoringTxHash: undefined } });
    mockHorizon('00'.repeat(32));

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('verified_not_anchored');

    expect(screen.getByText('Verified, not anchored')).toBeInTheDocument();
    expect(screen.getByText(/No on-chain anchor was found/i)).toBeInTheDocument();
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it('reports verified but not anchored when get_anchor returns None', async () => {
    const digest = await expectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest);
    mockSimulateTransaction.mockResolvedValue(simulation(xdr.ScVal.scvVoid()));

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('verified_not_anchored');
  });

  it('reports the differing Horizon amount', async () => {
    const digest = await expectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest, { op: { amount: '9.5000000' } });
    mockAnchorStored(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('mismatch');

    expect(screen.getByText('Mismatch detected')).toBeInTheDocument();
    expect(mismatchFields()).toEqual(['amount']);
  });

  it('reports Horizon mismatches on success, destination, payer, asset, memo and ledger', async () => {
    const digest = await expectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest, {
      tx: { successful: false, memo: 'WRONG-MEMO', memo_type: 'text', ledger_attr: 999 },
      op: { to: PAYER, from: SELLER, asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: SELLER },
    });
    mockAnchorStored(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('mismatch');

    expect(mismatchFields()).toEqual(
      expect.arrayContaining(['success', 'destination', 'payer', 'asset', 'memo', 'ledger']),
    );
  });

  it('reports a mismatch when the stored anchor digest differs from the recomputed digest', async () => {
    const digest = await expectedDigest();
    const wrongDigest = 'ff'.repeat(32);
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest);
    mockAnchorStored(wrongDigest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('mismatch');

    expect(mismatchFields()).toEqual(['anchorDigest']);
    expect(screen.getByTestId('anchored-digest')).toHaveTextContent(wrongDigest);
  });

  it('reports a mismatch when the stored anchor names a different invoice', async () => {
    const digest = await expectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest);
    mockAnchorStored(digest, 'another-invoice');

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('mismatch');

    expect(mismatchFields()).toEqual(['anchorInvoice']);
  });

  it('reports unavailable when Horizon fails with a network error', async () => {
    mockGetById.mockResolvedValue({ success: true, data: { ...basePaidInvoice, anchoringTxHash: undefined } });
    mockGetTransaction.mockRejectedValue(new Error('Horizon connection timed out'));

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('unavailable');

    expect(screen.getByText('Verification unavailable')).toBeInTheDocument();
    expect(screen.getAllByText(/Horizon connection timed out/i).length).toBeGreaterThan(0);
  });

  it('reports unavailable when Soroban RPC fails with a network error', async () => {
    const digest = await expectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest);
    mockSimulateTransaction.mockRejectedValue(new Error('RPC 503 Service Unavailable'));

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('unavailable');

    expect(screen.getAllByText(/RPC 503 Service Unavailable/i).length).toBeGreaterThan(0);
  });

  it('explains there is nothing to verify when the invoice is not paid', async () => {
    mockGetById.mockResolvedValue({
      success: true,
      data: { ...basePaidInvoice, status: 'PENDING', paymentTxHash: undefined, payerPublicKey: undefined },
    });

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('not_paid');

    expect(screen.getByText('Nothing to verify')).toBeInTheDocument();
    expect(mockGetTransaction).not.toHaveBeenCalled();
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it('surfaces an archived anchor entry and only shows restore to the signed-in owning seller', async () => {
    clearSellerSession();
    const digest = await expectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockHorizon(digest);
    mockSimulateTransaction.mockResolvedValue(
      simulation(xdr.ScVal.scvVoid(), {
        restorePreamble: { minResourceFee: '500', transactionData: { toXDR: () => '' } },
      }),
    );

    const { unmount } = render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('verified_not_anchored');

    expect(screen.getByTestId('anchor-archived-notice')).toHaveTextContent(/Anchor entry is archived/i);
    expect(screen.queryByTestId('restore-anchor-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('anchor-archived-notice')).toHaveTextContent(/Sign in as the invoice seller/i);
    unmount();

    // When the owning seller has an active session, the restore action is shown and invokes the API
    saveSellerSession({
      account: SELLER,
      token: 'seller-session-token',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    mockRestoreArchivedAnchor.mockResolvedValue({
      success: true,
      data: {
        status: 'restored',
        invoiceId: INVOICE_ID,
        ledgerKey: 'key',
        liveUntilLedger: 500_000,
        approximateExpiresAt: '2026-09-01T00:00:00.000Z',
      },
    });
    try {
      render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
      await outcome('verified_not_anchored');
      const button = screen.getByTestId('restore-anchor-button');
      fireEvent.click(button);
      await waitFor(() => expect(mockRestoreArchivedAnchor).toHaveBeenCalledWith(INVOICE_ID));
    } finally {
      clearSellerSession();
      mockRestoreArchivedAnchor.mockReset();
    }
  });

  it('verifies a pasted proof JSON without calling the Quittance API and catches the wrong network', async () => {
    mockGetById.mockRejectedValue(new Error('API offline'));
    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('unavailable');
    expect(mockGetById).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('Proof JSON'), {
      target: { value: JSON.stringify({ ...basePaidInvoice, network: 'PUBLIC' }) },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify proof JSON/i }));
    await outcome('mismatch');
    expect(mismatchFields()).toEqual(['network']);
    expect(mockGetTransaction).not.toHaveBeenCalled();

    const digest = await expectedDigest();
    mockHorizon(digest);
    mockAnchorStored(digest);
    fireEvent.change(screen.getByLabelText('Proof JSON'), {
      target: { value: JSON.stringify(basePaidInvoice) },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify proof JSON/i }));
    await outcome('verified_and_anchored');

    expect(mockGetById).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Proof JSON (no API)')).toBeInTheDocument();
    expect(screen.queryByText(PRIVATE_CUSTOMER_EMAIL)).not.toBeInTheDocument();
  });

  it('does not verify a proof JSON with an empty memo', async () => {
    mockGetById.mockRejectedValue(new Error('API offline'));
    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('unavailable');

    mockHorizon('00'.repeat(32), { tx: { memo: '', memo_type: 'none' } });
    fireEvent.change(screen.getByLabelText('Proof JSON'), {
      target: { value: JSON.stringify({ ...basePaidInvoice, memo: '', anchoringTxHash: undefined }) },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify proof JSON/i }));
    await outcome('mismatch');
    expect(mismatchFields()).toEqual(['memo']);
  });

  it('verifies an uploaded proof JSON file without calling the Quittance API', async () => {
    const digest = await expectedDigest();
    mockGetById.mockRejectedValue(new Error('API offline'));
    mockHorizon(digest);
    mockAnchorStored(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('unavailable');

    const jsonFile = new File([JSON.stringify(basePaidInvoice)], 'receipt-proof.json', { type: 'application/json' });
    Object.defineProperty(jsonFile, 'text', { value: async () => JSON.stringify(basePaidInvoice) });
    fireEvent.change(screen.getByLabelText(/Upload proof JSON file/i), { target: { files: [jsonFile] } });

    await outcome('verified_and_anchored');
    expect(mockGetById).toHaveBeenCalledTimes(1);
  });

  it('refuses an uploaded file over 256 KiB without reading it', async () => {
    mockGetById.mockRejectedValue(new Error('API offline'));
    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await outcome('unavailable');

    const text = vi.fn(async () => '{}');
    const bigFile = new File(['x'], 'big.json', { type: 'application/json' });
    Object.defineProperty(bigFile, 'size', { value: 256 * 1024 + 1 });
    Object.defineProperty(bigFile, 'text', { value: text });
    fireEvent.change(screen.getByLabelText(/Upload proof JSON file/i), { target: { files: [bigFile] } });

    expect(await screen.findByRole('alert')).toHaveTextContent(/larger than 256 KiB/i);
    expect(text).not.toHaveBeenCalled();
  });

  it('server-rendered metadata is safe and never leaks customer email or calls Freighter', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { ...basePaidInvoice, sellerEmail: 'seller-private@example.com' },
        }),
      }),
    );

    const metadata: Metadata = await generateMetadata({ params: { id: INVOICE_ID } });
    const title = typeof metadata.title === 'string' ? metadata.title : '';
    const description = typeof metadata.description === 'string' ? metadata.description : '';
    const headHtml = renderToStaticMarkup(
      <head>
        <title>{title}</title>
        <meta name="description" content={description} />
      </head>,
    );

    expect(headHtml).toContain('Verify 10 XLM receipt from Acme Studio');
    expect(headHtml).not.toContain(PRIVATE_CUSTOMER_EMAIL);
    expect(headHtml).not.toContain('seller-private@example.com');
    expect(headHtml).not.toContain(PAYER);
    expect(freighter.isConnected).not.toHaveBeenCalled();
  });
});
