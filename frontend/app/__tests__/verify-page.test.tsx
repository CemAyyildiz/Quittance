import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Metadata } from 'next';
import { nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk';
import * as freighter from '@stellar/freighter-api';

// Wallet-free verification must never invoke Freighter.
vi.mock('@stellar/freighter-api', () => ({
  isConnected: vi.fn(() => {
    throw new Error('Freighter must not be called on /verify/[id]');
  }),
  getPublicKey: vi.fn(() => {
    throw new Error('Freighter must not be called on /verify/[id]');
  }),
  signTransaction: vi.fn(() => {
    throw new Error('Freighter must not be called on /verify/[id]');
  }),
  isAllowed: vi.fn(() => {
    throw new Error('Freighter must not be called on /verify/[id]');
  }),
  setAllowed: vi.fn(() => {
    throw new Error('Freighter must not be called on /verify/[id]');
  }),
  getNetworkDetails: vi.fn(() => {
    throw new Error('Freighter must not be called on /verify/[id]');
  }),
}));

const mockSimulateTransaction = vi.fn();

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual<typeof import('@stellar/stellar-sdk')>(
    '@stellar/stellar-sdk',
  );
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(() => ({
        simulateTransaction: mockSimulateTransaction,
      })),
    },
  };
});

const mockGetById = vi.fn();
vi.mock('@/lib/api', () => ({
  invoiceApi: {
    getById: (...args: unknown[]) => mockGetById(...args),
  },
}));

const mockGetTransaction = vi.fn();
const mockForTransactionCall = vi.fn();
vi.mock('@/lib/stellar', () => ({
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  getTransaction: (...args: unknown[]) => mockGetTransaction(...args),
  server: {
    operations: () => ({
      forTransaction: () => ({
        call: (...args: unknown[]) => mockForTransactionCall(...args),
      }),
    }),
  },
  loadAccount: vi.fn(),
  getUserPublicKey: vi.fn(),
}));

import VerifyReceiptPage from '../verify/[id]/page';
import { generateMetadata } from '../verify/[id]/layout';
import {
  buildGetAnchorTransaction,
  hexToBytes,
  SIMULATION_SOURCE_ACCOUNT,
} from '@/lib/anchor';

const SELLER = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';
const PAYER = 'GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U';
const TX_HASH = 'ab'.repeat(32);
const INVOICE_ID = '11111111-1111-1111-1111-111111111111';
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const RPC_URL = 'https://soroban-testnet.stellar.org';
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
  customerEmail: PRIVATE_CUSTOMER_EMAIL,
};

function mockMatchingHorizon(overrides?: {
  tx?: Record<string, unknown>;
  op?: Record<string, unknown>;
}) {
  mockGetTransaction.mockResolvedValue({
    hash: TX_HASH,
    successful: true,
    memo: 'Invoice INV-001',
    memo_type: 'text',
    ledger_attr: 12345,
    created_at: '2026-01-15T10:30:00Z',
    ...overrides?.tx,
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

function makeAnchorScVal(invoiceId: string, digestHex: string): xdr.ScVal {
  return nativeToScVal({
    invoice_id: nativeToScVal(invoiceId, { type: 'string' }),
    digest: nativeToScVal(hexToBytes(digestHex), { type: 'bytes' }),
  });
}

function mockAnchorSuccess(digestHex: string, invoiceId = INVOICE_ID) {
  mockSimulateTransaction.mockResolvedValue({
    id: 'sim-1',
    latestLedger: 12346,
    events: [],
    _parsed: true,
    transactionData: {},
    minResourceFee: '100',
    cost: { cpuInsns: '1', memBytes: '1' },
    result: {
      auth: [],
      retval: makeAnchorScVal(invoiceId, digestHex),
    },
  });
}

function mockAnchorNotFound() {
  mockSimulateTransaction.mockResolvedValue({
    id: 'sim-2',
    latestLedger: 12346,
    events: [],
    _parsed: true,
    transactionData: {},
    minResourceFee: '100',
    cost: { cpuInsns: '1', memBytes: '1' },
    result: {
      auth: [],
      retval: xdr.ScVal.scvVoid(),
    },
  });
}

function mockAnchorArchived() {
  mockSimulateTransaction.mockResolvedValue({
    id: 'sim-3',
    latestLedger: 12346,
    events: [],
    _parsed: true,
    transactionData: {},
    minResourceFee: '100',
    cost: { cpuInsns: '1', memBytes: '1' },
    restorePreamble: {
      minResourceFee: '500',
      transactionData: { toXDR: () => '' },
    },
    result: {
      auth: [],
      retval: xdr.ScVal.scvVoid(),
    },
  });
}

async function computeExpectedDigest(invoice = basePaidInvoice): Promise<string> {
  const { computeReceiptDigest } = await import('@/lib/receiptDigest');
  return computeReceiptDigest(invoice);
}

describe('/verify/[id] receipt verification page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'TESTNET');
    vi.stubEnv('NEXT_PUBLIC_SOROBAN_RPC_URL', RPC_URL);
    vi.stubEnv('NEXT_PUBLIC_ANCHOR_CONTRACT_ID', CONTRACT_ID);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('builds a read-only unsigned zero-fee simulation transaction with a throwaway source account', () => {
    const tx = buildGetAnchorTransaction(CONTRACT_ID, INVOICE_ID);
    expect(tx.source).toBe(SIMULATION_SOURCE_ACCOUNT);
    expect(tx.fee).toBe('0');
    expect(tx.signatures).toHaveLength(0);
  });

  it('outcome 1: reports verified and anchored, shows digest inputs, and never exposes customer email', async () => {
    const digest = await computeExpectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon();
    mockAnchorSuccess(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'verified_and_anchored',
      );
    });

    expect(screen.getByText('Verified and anchored')).toBeInTheDocument();
    expect(screen.getByTestId('computed-digest')).toHaveTextContent(digest);
    expect(screen.getByTestId('anchored-digest')).toHaveTextContent(digest);
    // Input fields shown for PDF comparison
    expect(screen.getByText(SELLER)).toBeInTheDocument();
    expect(screen.getByText(PAYER)).toBeInTheDocument();
    expect(screen.getByText(TX_HASH)).toBeInTheDocument();
    expect(screen.getByText('Invoice INV-001')).toBeInTheDocument();
    // Customer email must never be exposed
    expect(screen.queryByText(PRIVATE_CUSTOMER_EMAIL)).not.toBeInTheDocument();
    // Wallet-free: Freighter is never called
    expect(freighter.isConnected).not.toHaveBeenCalled();
    expect(freighter.getPublicKey).not.toHaveBeenCalled();
  });

  it('outcome 2: reports verified but not anchored when contract returns no anchor', async () => {
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon();
    mockAnchorNotFound();

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'verified_not_anchored',
      );
    });

    expect(screen.getByText('Verified, not anchored')).toBeInTheDocument();
    expect(
      screen.getByText(/no anchor record exists in the contract/i),
    ).toBeInTheDocument();
  });

  it('outcome 3a: reports mismatch with the differing Horizon field (amount)', async () => {
    const digest = await computeExpectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon({ op: { amount: '9.5000000' } });
    mockAnchorSuccess(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'mismatch',
      );
    });

    expect(screen.getByText('Mismatch detected')).toBeInTheDocument();
    expect(screen.getByText(/Mismatch in/i)).toHaveTextContent('Mismatch in amount');
    expect(screen.getByText('9.5000000')).toBeInTheDocument();
  });

  it('outcome 3c: reports Horizon mismatches on destination, asset, memo, and failed transaction', async () => {
    const digest = await computeExpectedDigest();
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon({
      tx: { successful: false, memo: 'WRONG-MEMO', memo_type: 'text' },
      op: {
        to: PAYER,
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: SELLER,
      },
    });
    mockAnchorSuccess(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'mismatch',
      );
    });

    const mismatchItems = screen.getAllByText(/Mismatch in/i).map((el) => el.textContent);
    expect(mismatchItems).toEqual(
      expect.arrayContaining([
        'Mismatch in success',
        'Mismatch in destination',
        'Mismatch in asset',
        'Mismatch in memo',
      ]),
    );
  });

  it('outcome 3b: reports mismatch when the on-chain anchor digest differs from the recomputed digest', async () => {
    const wrongDigest = 'ff'.repeat(32);
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon();
    mockAnchorSuccess(wrongDigest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'mismatch',
      );
    });

    expect(screen.getByText('Mismatch detected')).toBeInTheDocument();
    expect(screen.getByText(/Mismatch in/i)).toHaveTextContent('Mismatch in anchor digest');
    expect(screen.getByTestId('anchored-digest')).toHaveTextContent(wrongDigest);
  });

  it('outcome 4: reports unavailable when Horizon fails with a network error', async () => {
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockGetTransaction.mockRejectedValue(new Error('Horizon connection timed out'));
    mockAnchorNotFound();

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'unavailable',
      );
    });

    expect(screen.getByText('Verification unavailable')).toBeInTheDocument();
    expect(screen.getAllByText(/Horizon connection timed out/i).length).toBeGreaterThan(0);
  });

  it('outcome 4b: reports unavailable when Soroban RPC fails with a network error', async () => {
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon();
    mockSimulateTransaction.mockRejectedValue(new Error('RPC 503 Service Unavailable'));

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'unavailable',
      );
    });

    expect(screen.getByText('Verification unavailable')).toBeInTheDocument();
    expect(screen.getAllByText(/RPC 503 Service Unavailable/i).length).toBeGreaterThan(0);
  });

  it('edge case 1: explains there is nothing to verify when the invoice is not paid', async () => {
    mockGetById.mockResolvedValue({
      success: true,
      data: {
        ...basePaidInvoice,
        status: 'PENDING',
        paymentTxHash: undefined,
        payerPublicKey: undefined,
      },
    });

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'not_paid',
      );
    });

    expect(screen.getByText('Nothing to verify')).toBeInTheDocument();
    expect(screen.getByText(/has not been paid yet/i)).toBeInTheDocument();
    expect(mockGetTransaction).not.toHaveBeenCalled();
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it('edge case 2: handles missing RPC URL or contract ID gracefully without calling RPC', async () => {
    vi.stubEnv('NEXT_PUBLIC_SOROBAN_RPC_URL', '');
    vi.stubEnv('NEXT_PUBLIC_ANCHOR_CONTRACT_ID', '');
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon();

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'verified_not_anchored',
      );
    });

    expect(screen.getByTestId('anchor-unconfigured-notice')).toHaveTextContent(
      /not configured/i,
    );
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it('edge case 3: surfaces an archived anchor entry cleanly', async () => {
    mockGetById.mockResolvedValue({ success: true, data: basePaidInvoice });
    mockMatchingHorizon();
    mockAnchorArchived();

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'verified_not_anchored',
      );
    });

    expect(screen.getByTestId('anchor-archived-notice')).toHaveTextContent(
      /anchor entry is archived/i,
    );
  });

  it('edge case 4 & offline mode: verifies a pasted proof JSON without calling the Quittance API and catches wrong network', async () => {
    // Initial API call fails (e.g. API offline)
    mockGetById.mockRejectedValue(new Error('API offline'));
    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'unavailable',
      );
    });
    expect(mockGetById).toHaveBeenCalledTimes(1);

    // 1) Paste a PUBLIC proof JSON while configured for TESTNET -> network mismatch, zero extra API calls
    const wrongNetworkProof = JSON.stringify({
      ...basePaidInvoice,
      network: 'PUBLIC',
    });
    fireEvent.change(screen.getByLabelText('Proof JSON'), {
      target: { value: wrongNetworkProof },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify Proof JSON/i }));

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'mismatch',
      );
    });
    expect(screen.getByText(/Mismatch in/i)).toHaveTextContent('Mismatch in network');
    expect(mockGetById).toHaveBeenCalledTimes(1);
    expect(mockGetTransaction).not.toHaveBeenCalled();

    // 2) Paste a valid TESTNET proof JSON -> verifies directly against Horizon & RPC with ZERO API calls
    const digest = await computeExpectedDigest();
    mockMatchingHorizon();
    mockAnchorSuccess(digest);

    fireEvent.change(screen.getByLabelText('Proof JSON'), {
      target: { value: JSON.stringify(basePaidInvoice) },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify Proof JSON/i }));

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'verified_and_anchored',
      );
    });

    // Still only the initial mount call — proof JSON verification never calls invoiceApi
    expect(mockGetById).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Proof JSON (API-free)')).toBeInTheDocument();
    expect(screen.queryByText(PRIVATE_CUSTOMER_EMAIL)).not.toBeInTheDocument();
  });

  it('verifies an uploaded proof JSON file without calling the Quittance API', async () => {
    const digest = await computeExpectedDigest();
    mockGetById.mockRejectedValue(new Error('API offline'));
    mockMatchingHorizon();
    mockAnchorSuccess(digest);

    render(<VerifyReceiptPage params={{ id: INVOICE_ID }} />);
    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'unavailable',
      );
    });
    expect(mockGetById).toHaveBeenCalledTimes(1);

    const fileInput = screen.getByLabelText(/Upload proof JSON file/i);
    const jsonFile = new File([JSON.stringify(basePaidInvoice)], 'receipt-proof.json', {
      type: 'application/json',
    });
    Object.defineProperty(jsonFile, 'text', {
      value: async () => JSON.stringify(basePaidInvoice),
    });

    fireEvent.change(fileInput, { target: { files: [jsonFile] } });

    await waitFor(() => {
      expect(screen.getByTestId('verify-outcome')).toHaveAttribute(
        'data-outcome',
        'verified_and_anchored',
      );
    });
    expect(mockGetById).toHaveBeenCalledTimes(1);
  });

  it('server-rendered metadata is safe and never leaks customer email or calls Freighter', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            ...basePaidInvoice,
            sellerEmail: 'seller-private@example.com',
            customerEmail: PRIVATE_CUSTOMER_EMAIL,
          },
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
