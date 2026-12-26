import { describe, it, expect, vi, beforeEach, afterEach, type ComponentProps } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import PaymentButton from '../PaymentButton';
import { Asset } from '@stellar/stellar-sdk';
import { RequotePathPayment } from '@/lib/pathPayment';
import { resetWalletStoreForTests } from '@/lib/store';

const {
  mockSendPayment,
  mockCheckAssetReadiness,
  mockGetTrustlineReserveRisk,
  mockOpenSponsoredTrustline,
  mockRequestTrustlineSponsorship,
  mockConfirmTrustlineSponsorship,
  mockRequestFeeSponsorship,
  mockCheckWalletConnection,
  mockIsWalletAllowed,
  mockRequestWalletAccess,
  mockGetUserPublicKey,
  mockGetAccountBalance,
  mockGetPaymentPathQuotes,
  mockRequestFriendbotFunding,
  mockIsValidPublicKey,
  mockVerify,
  mockGetWalletNetwork,
  mockToast,
} = vi.hoisted(() => ({
  mockSendPayment: vi.fn(),
  mockCheckAssetReadiness: vi.fn(),
  mockGetTrustlineReserveRisk: vi.fn(),
  mockOpenSponsoredTrustline: vi.fn(),
  mockRequestTrustlineSponsorship: vi.fn(),
  mockConfirmTrustlineSponsorship: vi.fn(),
  mockRequestFeeSponsorship: vi.fn(),
  mockCheckWalletConnection: vi.fn(),
  mockIsWalletAllowed: vi.fn(),
  mockRequestWalletAccess: vi.fn(),
  mockGetUserPublicKey: vi.fn(),
  mockGetAccountBalance: vi.fn(),
  mockGetPaymentPathQuotes: vi.fn(),
  mockRequestFriendbotFunding: vi.fn(),
  mockIsValidPublicKey: vi.fn(),
  mockVerify: vi.fn(),
  mockGetWalletNetwork: vi.fn(),
  mockToast: {
    error: vi.fn(),
    loading: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/stellar', () => ({
  sendPayment: mockSendPayment,
  checkAssetReadiness: mockCheckAssetReadiness,
  getTrustlineReserveRisk: mockGetTrustlineReserveRisk,
  openSponsoredTrustline: mockOpenSponsoredTrustline,
  checkWalletConnection: mockCheckWalletConnection,
  isWalletAllowed: mockIsWalletAllowed,
  requestWalletAccess: mockRequestWalletAccess,
  getUserPublicKey: mockGetUserPublicKey,
  getAccountBalance: mockGetAccountBalance,
  getPaymentPathQuotes: mockGetPaymentPathQuotes,
  requestFriendbotFunding: mockRequestFriendbotFunding,
  isValidPublicKey: mockIsValidPublicKey,
  getWalletNetwork: mockGetWalletNetwork,
  getConfiguredNetwork: () =>
    process.env.NEXT_PUBLIC_STELLAR_NETWORK?.trim().toUpperCase() === 'PUBLIC'
      ? 'PUBLIC'
      : 'TESTNET',
  isTestnetNetwork: () =>
    process.env.NEXT_PUBLIC_STELLAR_NETWORK?.trim().toUpperCase() !== 'PUBLIC',
  getNetworkMismatch: (wallet: string, configured: string) =>
    wallet !== 'UNKNOWN' && wallet !== configured,
  hasEnoughXlmForFee: (balance?: string) =>
    Number.isFinite(Number(balance)) && Number(balance) >= 0.00001,
}));

vi.mock('@/lib/api', () => ({
  requestTrustlineSponsorship: mockRequestTrustlineSponsorship,
  confirmTrustlineSponsorship: mockConfirmTrustlineSponsorship,
  requestFeeSponsorship: mockRequestFeeSponsorship,
  invoiceApi: {
    verify: mockVerify,
  },
}));

vi.mock('sonner', () => ({
  toast: mockToast,
}));

const DESTINATION = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const PAYER_PUBLIC_KEY = 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V';
const FEE_SOURCE = PAYER_PUBLIC_KEY;
const TX_HASH = 'a'.repeat(64);
const PAY_IDLE_LABEL = 'Pay with Freighter';
const PAY_PROCESSING_LABEL = 'Processing...';

// The full trustline sentence the button must render for a non-native asset.
// The render helper defaults to amount="10" and this test passes USDC +
// G-USDC-ISSUER, so the copy below is asserted verbatim.
const USDC_TRUSTLINE_GUIDANCE =
  'Your Freighter wallet needs a USDC trustline to issuer G-USDC-ISSUER and at least 10 USDC. Without it the payment cannot go through.';

type PaymentButtonProps = ComponentProps<typeof PaymentButton>;

function renderButton(overrides: Partial<PaymentButtonProps> = {}) {
  const onSuccess = overrides.onSuccess ?? vi.fn();
  const onError = overrides.onError ?? vi.fn();
  const view = render(
    <PaymentButton
      destination={DESTINATION}
      amount="10"
      memo="memo-482"
      onSuccess={onSuccess}
      onError={onError}
      {...overrides}
    />,
  );
  return { ...view, onSuccess, onError };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetWalletStoreForTests();
  window.localStorage.clear();
  vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'TESTNET');
  mockCheckWalletConnection.mockResolvedValue(true);
  mockIsWalletAllowed.mockResolvedValue(true);
  mockRequestWalletAccess.mockResolvedValue(true);
  mockGetWalletNetwork.mockResolvedValue('TESTNET');
  mockGetUserPublicKey.mockResolvedValue(PAYER_PUBLIC_KEY);
  mockGetAccountBalance.mockResolvedValue([{ assetCode: 'XLM', balance: '1' }]);
  mockIsValidPublicKey.mockReturnValue(true);
  mockSendPayment.mockResolvedValue(TX_HASH);
  mockVerify.mockResolvedValue({ success: true, data: { status: 'PAID' } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('PaymentButton', () => {
  it('renders an enabled "Pay with Freighter" button with no spinner while idle', () => {
    renderButton();

    const button = screen.getByRole('button', { name: PAY_IDLE_LABEL });
    expect(button).toBeEnabled();
    expect(screen.queryByText(PAY_PROCESSING_LABEL)).not.toBeInTheDocument();
    expect(button.querySelector('.animate-spin')).toBeNull();
  });

  it('shows a loading, disabled button while the payment is in progress and re-enables after it settles', async () => {
    let resolveSendPayment: (hash: string) => void;
    mockSendPayment.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          // Deliberately keep the payment pending so we can assert the
          // in-flight UI before it finishes.
          resolveSendPayment = resolve;
        }),
    );

    const { onSuccess } = renderButton();

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    // While sendPayment is still pending the button must swap to a spinner +
    // "Processing..." label and be disabled so the user cannot double-submit.
    await waitFor(() => {
      const processing = screen.getByRole('button', { name: PAY_PROCESSING_LABEL });
      expect(processing).toBeDisabled();
      expect(processing.querySelector('.animate-spin')).not.toBeNull();
      expect(screen.queryByRole('button', { name: PAY_IDLE_LABEL })).not.toBeInTheDocument();
    });

    // Resolve the pending payment; the button must return to the idle state.
    await act(async () => {
      resolveSendPayment!(TX_HASH);
    });

    expect(screen.getByRole('button', { name: PAY_IDLE_LABEL })).toBeEnabled();
    expect(screen.queryByText(PAY_PROCESSING_LABEL)).not.toBeInTheDocument();
    expect(onSuccess).toHaveBeenCalledWith(TX_HASH);
  });

  it('re-enables the button and reports failures when the payment errors', async () => {
    mockSendPayment.mockRejectedValueOnce(new Error('Horizon timeout'));

    const { onError } = renderButton();

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(onError).toHaveBeenCalled());

    expect(screen.getByRole('button', { name: PAY_IDLE_LABEL })).toBeEnabled();
    expect(screen.queryByText(PAY_PROCESSING_LABEL)).not.toBeInTheDocument();
  });

  it('cancels without sending when the user denies wallet access', async () => {
    mockCheckWalletConnection.mockResolvedValue(false);
    mockRequestWalletAccess.mockResolvedValue(false);

    renderButton();

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(mockRequestWalletAccess).toHaveBeenCalled());

    expect(mockSendPayment).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith('Access denied');
    expect(screen.getByRole('button', { name: PAY_IDLE_LABEL })).toBeEnabled();
  });

  it('verifies the invoice through the invoice API when an invoiceId is provided', async () => {
    const { onSuccess } = renderButton({
      invoiceId: 'inv-482',
      payerName: 'Ada Lovelace',
      payerEmail: 'ada@example.com',
    });

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() =>
      expect(mockVerify).toHaveBeenCalledWith('inv-482', TX_HASH, expect.objectContaining({
        payerName: 'Ada Lovelace',
        payerEmail: 'ada@example.com',
        submittedAt: expect.any(Number),
      })),
    );
    expect(mockToast.loading).toHaveBeenCalledWith('Confirm in wallet...', {
      id: 'payment-flow',
    });
    expect(onSuccess).toHaveBeenCalledWith(TX_HASH);
    // A verified payment has settled the invoice; the control must stay off.
    expect(screen.getByRole('button', { name: PAY_IDLE_LABEL })).toBeDisabled();
  });

  it('retries invoice verification while Horizon ingests the submitted transaction', async () => {
    mockVerify
      .mockResolvedValueOnce({ success: false, code: 'TX_PENDING_INGESTION', error: 'Pending' })
      .mockResolvedValueOnce({ success: true, data: { status: 'PAID' } });
    const { onSuccess } = renderButton({ invoiceId: 'inv-482' });

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(mockVerify).toHaveBeenCalledTimes(2));
    const firstSubmittedAt = mockVerify.mock.calls[0][2].submittedAt;
    expect(mockVerify.mock.calls[1][2].submittedAt).toBe(firstSubmittedAt);
    expect(onSuccess).toHaveBeenCalledWith(TX_HASH);
  });

  it('wraps the payment when a fee source is entered', async () => {
    renderButton({ invoiceId: 'inv-482' });

    fireEvent.click(
      screen.getByRole('checkbox', { name: /another account pays the network fee/i }),
    );
    fireEvent.change(screen.getByLabelText('Fee source account'), {
      target: { value: FEE_SOURCE },
    });
    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() =>
      expect(mockSendPayment).toHaveBeenCalledWith(
        DESTINATION,
        '10',
        'memo-482',
        'XLM',
        undefined,
        { feeSource: FEE_SOURCE },
      ),
    );
    expect(mockIsValidPublicKey).toHaveBeenCalledWith(FEE_SOURCE);
  });

  it('requests server sponsorship for an opted-in invoice without asking for a second fee source', async () => {
    renderButton({ invoiceId: 'inv-sponsor', feeSponsorshipEnabled: true });

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(mockSendPayment).toHaveBeenCalled());
    const call = mockSendPayment.mock.calls[0];
    expect(call.slice(0, 5)).toEqual([DESTINATION, '10', 'memo-482', 'XLM', undefined]);
    const options = call[5] as { sponsorFee?: (xdr: string, payer: string) => Promise<string | undefined> };
    expect(options).toEqual({ sponsorFee: expect.any(Function) });

    mockRequestFeeSponsorship.mockResolvedValue('fee-bump-xdr');
    await expect(options.sponsorFee!('inner-xdr', PAYER_PUBLIC_KEY)).resolves.toBe('fee-bump-xdr');
    expect(mockRequestFeeSponsorship).toHaveBeenCalledWith('inv-sponsor', 'inner-xdr', PAYER_PUBLIC_KEY);
    expect(screen.queryByLabelText('Fee source account')).not.toBeInTheDocument();
    expect(screen.getByText(/network fee for this payment may be sponsored/)).toBeInTheDocument();
  });

  it('does not ask for fee sponsorship when the invoice has not opted in', async () => {
    renderButton({ invoiceId: 'inv-plain' });

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(mockSendPayment).toHaveBeenCalled());
    expect(mockSendPayment.mock.calls[0][5]).toBeUndefined();
    expect(mockRequestFeeSponsorship).not.toHaveBeenCalled();
  });

  it('rejects an invalid fee source without sending anything', async () => {
    mockIsValidPublicKey.mockReturnValue(false);
    renderButton();

    fireEvent.click(
      screen.getByRole('checkbox', { name: /another account pays the network fee/i }),
    );
    fireEvent.change(screen.getByLabelText('Fee source account'), {
      target: { value: 'not-a-key' },
    });
    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith('Enter a valid fee source account'),
    );
    expect(mockSendPayment).not.toHaveBeenCalled();
  });

  it('shows testnet trustline guidance for non-native assets', () => {
    renderButton({ assetCode: 'USDC', assetIssuer: 'G-USDC-ISSUER' });

    expect(screen.getByText('Paying with USDC (testnet)')).toBeInTheDocument();

    // Assert the whole sentence, not a substring, so issuer, minimum amount and
    // the "without it" consequence can no longer drift silently.
    const guidance = screen.getByText(USDC_TRUSTLINE_GUIDANCE);
    expect(guidance).toBeInTheDocument();
    expect(guidance.textContent).toBe(USDC_TRUSTLINE_GUIDANCE);
  });

  it('omits trustline guidance for the native XLM asset', () => {
    renderButton();

    expect(screen.queryByText(/Paying with/)).not.toBeInTheDocument();
    expect(screen.queryByText(/trustline/)).not.toBeInTheDocument();
  });

  describe('invoice time bounds', () => {
    const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

    it('passes the invoice expiry in unix seconds to sendPayment as maxTime', async () => {
      const expiresAt = inSeconds(3600);
      renderButton({ expiresAt });

      fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

      await waitFor(() => expect(mockSendPayment).toHaveBeenCalled());
      expect(mockSendPayment.mock.calls[0][5]).toBe(Math.floor(Date.parse(expiresAt) / 1000));
    });

    it('refuses to pay an invoice that expires in under a minute', () => {
      renderButton({ expiresAt: inSeconds(30) });

      expect(screen.getByRole('alert')).toHaveTextContent('about to expire');
      const button = screen.getByRole('button', { name: PAY_IDLE_LABEL });
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(mockSendPayment).not.toHaveBeenCalled();
    });
  });
});

describe('PaymentButton testnet fee funding', () => {
  const FRIENDBOT_LABEL = /get test xlm from friendbot/i;

  it('offers Friendbot on testnet when XLM cannot cover the fee', async () => {
    mockGetAccountBalance.mockResolvedValue([{ assetCode: 'XLM', balance: '0.0000000' }]);
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    expect(
      await screen.findByRole('button', { name: FRIENDBOT_LABEL }),
    ).toBeInTheDocument();
    expect(mockSendPayment).not.toHaveBeenCalled();
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it('does not offer Friendbot when the account already has enough XLM', async () => {
    mockGetAccountBalance.mockResolvedValue([{ assetCode: 'XLM', balance: '100.0000000' }]);
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(mockSendPayment).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: FRIENDBOT_LABEL })).not.toBeInTheDocument();
  });

  it('does not offer Friendbot off testnet even with no XLM', async () => {
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'PUBLIC');
    mockGetWalletNetwork.mockResolvedValue('PUBLIC');
    mockGetAccountBalance.mockResolvedValue([{ assetCode: 'XLM', balance: '0.0000000' }]);
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(mockSendPayment).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: FRIENDBOT_LABEL })).not.toBeInTheDocument();
    expect(mockRequestFriendbotFunding).not.toHaveBeenCalled();
  });

  it('retries the payment after Friendbot funds the account', async () => {
    mockGetAccountBalance.mockResolvedValue([{ assetCode: 'XLM', balance: '0.0000000' }]);
    const { onSuccess } = renderButton({ invoiceId: 'inv-482' });

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));
    fireEvent.click(await screen.findByRole('button', { name: FRIENDBOT_LABEL }));

    await waitFor(() =>
      expect(mockRequestFriendbotFunding).toHaveBeenCalledWith(PAYER_PUBLIC_KEY),
    );
    await waitFor(() => expect(mockSendPayment).toHaveBeenCalled());
    await waitFor(() =>
      expect(mockVerify).toHaveBeenCalledWith('inv-482', TX_HASH, expect.objectContaining({
        payerName: undefined,
        payerEmail: undefined,
        submittedAt: expect.any(Number),
      })),
    );
    expect(onSuccess).toHaveBeenCalledWith(TX_HASH);
  });

  it('shows one sentence and keeps the invoice pending when Friendbot fails', async () => {
    mockGetAccountBalance.mockResolvedValue([{ assetCode: 'XLM', balance: '0.0000000' }]);
    mockRequestFriendbotFunding.mockRejectedValueOnce(new Error('friendbot unavailable'));
    const { onSuccess, onError } = renderButton({ invoiceId: 'inv-482' });

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));
    fireEvent.click(await screen.findByRole('button', { name: FRIENDBOT_LABEL }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Friendbot could not fund this account. Try again in a moment.',
    );
    expect(mockSendPayment).not.toHaveBeenCalled();
    expect(mockVerify).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // The offer stays available for another attempt.
    expect(screen.getByRole('button', { name: FRIENDBOT_LABEL })).toBeEnabled();
  });

  it('does not offer Friendbot for a USDC balance problem', async () => {
    mockGetAccountBalance.mockResolvedValue([
      { assetCode: 'XLM', balance: '100.0000000' },
      { assetCode: 'USDC', balance: '0.0000000' },
    ]);
    mockSendPayment.mockRejectedValueOnce(
      new Error('Insufficient USDC balance to send 10 USDC.'),
    );
    const { onError } = renderButton({
      assetCode: 'USDC',
      assetIssuer: 'G-USDC-ISSUER',
    });

    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));

    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(mockRequestFriendbotFunding).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: FRIENDBOT_LABEL })).not.toBeInTheDocument();
    expect(screen.getByText(USDC_TRUSTLINE_GUIDANCE)).toBeInTheDocument();
  });
});

it('uses the selected path and refreshes the quote when the order book moves', async () => {
  const quote = {
    payer: PAYER_PUBLIC_KEY, source: Asset.native(), destination: new Asset('USDC', DESTINATION),
    sourceAmount: '20.0', destinationAmount: '10', path: [], quotedAt: Date.now(), available: 300_000_000n,
  };
  mockGetPaymentPathQuotes.mockResolvedValue([quote]);
  mockSendPayment.mockRejectedValueOnce(new RequotePathPayment('Refresh the quote'));
  renderButton({ walletAddress: PAYER_PUBLIC_KEY, assetCode: 'USDC', assetIssuer: DESTINATION });
  const picker = await screen.findByRole('combobox', { name: /pay with/i });
  fireEvent.change(picker, { target: { value: 'XLM' } });
  expect(screen.getByText('10 USDC', { exact: true })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));
  await waitFor(() => expect(mockSendPayment).toHaveBeenCalledWith(DESTINATION, '10', 'memo-482',
    'USDC', DESTINATION, expect.objectContaining({ pathPayment: { quote, slippageBps: 50 } })));
  await waitFor(() => expect(mockToast.warning).toHaveBeenCalledWith('Refresh the quote', expect.anything()));
  await waitFor(() => expect(mockGetPaymentPathQuotes.mock.calls.length).toBeGreaterThan(1));
});

describe('sponsored trustline payment guidance', () => {
  it('opens the reserve-sponsored trustline without submitting or verifying a payment', async () => {
    const grant = { xdr: 'fixture', txHash: 'b'.repeat(64), sponsor: DESTINATION, expiresAt: '2030-01-01' };
    mockCheckAssetReadiness.mockResolvedValue('no-trustline');
    mockGetTrustlineReserveRisk.mockResolvedValue('needs-sponsor');
    mockRequestTrustlineSponsorship.mockResolvedValue(grant);
    mockOpenSponsoredTrustline.mockResolvedValue(grant.txHash);
    mockConfirmTrustlineSponsorship.mockResolvedValue({ success: true });
    const { onSuccess } = renderButton({ invoiceId: 'invoice', assetCode: 'USDC',
      assetIssuer: DESTINATION, sponsorshipEnabled: true });
    fireEvent.click(screen.getByRole('button', { name: PAY_IDLE_LABEL }));
    const open = await screen.findByRole('button', { name: 'Open sponsored trustline' });
    fireEvent.click(open);
    await screen.findByText(/Trustline opened. Add USDC/);
    expect(mockRequestTrustlineSponsorship).toHaveBeenCalledWith('invoice', PAYER_PUBLIC_KEY);
    expect(mockOpenSponsoredTrustline).toHaveBeenCalledWith(grant, PAYER_PUBLIC_KEY, 'USDC', DESTINATION);
    expect(mockConfirmTrustlineSponsorship).toHaveBeenCalledWith('invoice', grant.txHash);
    expect(mockSendPayment).not.toHaveBeenCalled();
    expect(mockVerify).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
