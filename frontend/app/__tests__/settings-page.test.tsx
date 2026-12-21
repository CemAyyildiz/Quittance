import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import Settings from '../settings/page';

const mock = vi.hoisted(() => ({
  profile: {
    displayName: 'Seller', contactEmail: null, defaultAsset: { code: 'XLM' },
    defaultExpiryDays: 7, acceptedAssets: [], receiptEmail: false, preferredMuxedAddress: null,
  },
  load: vi.fn(),
  save: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('section=defaults') }));
vi.mock('@/components/WalletConnect', () => ({
  default: ({ onConnect }: { onConnect: (wallet: string) => void }) =>
    <button onClick={() => onConnect('wallet')}>Connect fixture wallet</button>,
}));
vi.mock('@/lib/sellerSettings', () => ({
  loadSellerSettings: mock.load, saveSellerSettings: mock.save,
  sellerAssetId: (asset: { code: string }) => asset.code,
  sellerSettingsError: String,
}));

it('loads an authenticated seller profile and saves invoice defaults', async () => {
  mock.load.mockResolvedValue({ profile: mock.profile, assets: [], hasProfile: true });
  mock.save.mockResolvedValue({ profile: { ...mock.profile, defaultExpiryDays: 21 }, assets: [], hasProfile: true });
  render(<Settings />);
  fireEvent.click(screen.getByRole('button', { name: 'Connect fixture wallet' }));
  const days = await screen.findByLabelText('Expiry in days');
  fireEvent.change(days, { target: { value: '21' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await waitFor(() => expect(mock.save).toHaveBeenCalledWith('wallet', { ...mock.profile, defaultExpiryDays: 21 }));
  expect((await screen.findByRole('status')).textContent).toBe('Settings saved.');
});
