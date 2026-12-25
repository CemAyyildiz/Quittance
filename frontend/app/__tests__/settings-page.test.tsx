import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Settings from '../settings/page';

const mock = vi.hoisted(() => ({
  profile: {
    displayName: 'Seller', contactEmail: null, defaultAsset: { code: 'XLM' },
    defaultExpiryDays: 7, acceptedAssets: [], receiptEmail: false, preferredMuxedAddress: null,
  },
  load: vi.fn(),
  save: vi.fn(),
  signIn: vi.fn(),
  signedIn: true,
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('section=defaults') }));
vi.mock('@/components/WalletConnect', () => ({
  default: ({ onConnect }: { onConnect: (wallet: string) => void }) =>
    <button onClick={() => onConnect('wallet')}>connect-fixture-wallet</button>,
}));
vi.mock('@/components/SellerSignIn', () => ({
  default: ({ onSignIn }: { onSignIn: () => void }) => <button onClick={onSignIn}>sign-in-fixture</button>,
}));
vi.mock('@/lib/seller-session', () => ({
  useSellerSession: (account: string | null | undefined) => {
    const signedIn = Boolean(account) && mock.signedIn;
    return {
      session: signedIn ? { account, token: 'test-session', expiresAt: 4_102_444_800 } : null,
      signedIn,
      signingIn: false,
      signInFailed: false,
      signIn: mock.signIn,
    };
  },
}));
vi.mock('@/lib/sellerSettings', () => ({
  EMPTY_SELLER_PROFILE: mock.profile,
  loadSellerSettings: mock.load,
  saveSellerSettings: mock.save,
  sellerAssetId: (asset: { code: string }) => asset.code,
  sellerSettingsError: String,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mock.signedIn = true;
});

describe('Settings page', () => {
  it('asks a connected seller without a session to sign in first', async () => {
    mock.signedIn = false;
    render(<Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'connect-fixture-wallet' }));
    fireEvent.click(await screen.findByRole('button', { name: 'sign-in-fixture' }));
    expect(mock.signIn).toHaveBeenCalled();
    expect(mock.load).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Save settings' })).not.toBeInTheDocument();
  });

  it('loads the signed-in seller profile and saves invoice defaults', async () => {
    mock.load.mockResolvedValue({ profile: mock.profile, assets: [], hasProfile: true });
    mock.save.mockResolvedValue({ profile: { ...mock.profile, defaultExpiryDays: 21 }, assets: [], hasProfile: true });
    render(<Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'connect-fixture-wallet' }));
    const days = await screen.findByLabelText('Expiry in days');
    fireEvent.change(days, { target: { value: '21' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith('wallet', { ...mock.profile, defaultExpiryDays: 21 }));
    expect((await screen.findByRole('status')).textContent).toBe('Settings saved.');
  });
});
