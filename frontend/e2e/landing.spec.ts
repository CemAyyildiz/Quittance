import { test, expect } from '@playwright/test';

// Since #1264 only the intent to stay connected is persisted; the address
// and balances are re-read from Freighter. Seeding a legacy persisted
// "connected" wallet must therefore NOT make the app claim to be connected
// (no "Create invoice" action) without a real wallet answering.
const CONNECTED_WALLET_STATE = {
  state: {
    publicKey: 'G' + 'A'.repeat(55),
    balance: '0',
    connected: true,
  },
  version: 0,
};

test.describe('Landing page smoke', () => {
  test('loads the landing page and shows the app name', async ({ page }) => {
    const response = await page.goto('/');

    // Verify the page responds with a 200 status (no server-side crash).
    expect(response?.status()).toBe(200);

    // The page title should be set (Next.js default or custom).
    const title = await page.title();
    expect(title.length).toBeGreaterThan(0);

    // Confirm real page content rendered (not just a blank shell).
    await expect(page.getByText('Quittance').first()).toBeVisible();
  });

  test('does not claim to be connected from a legacy persisted wallet', async ({ page }) => {
    await page.addInitScript((walletState) => {
      window.localStorage.setItem('wallet-storage', JSON.stringify(walletState));
    }, CONNECTED_WALLET_STATE);

    await page.goto('/');

    await expect(
      page.getByRole('button', { name: 'Connect Wallet' }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Create invoice' }),
    ).toHaveCount(0);
  });
});
