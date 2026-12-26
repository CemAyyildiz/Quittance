import { test, expect } from '@playwright/test';
import { Keypair } from '@stellar/stellar-sdk';
import { installScriptedFreighter } from './support/scripted-freighter';

// The landing page only renders its primary "Create invoice" action once the
// wallet store reports a connected wallet. Since #1264 the store persists
// only the intent to stay connected and re-reads the address from the wallet
// on load, so seed that intent and give the page a scripted Freighter to
// answer the probe — the returning-user path, without a real extension.
const CONNECTED_WALLET_STATE = {
  state: {
    intentToStayConnected: true,
  },
  version: 1,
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

  test('shows the Create invoice primary action', async ({ page }) => {
    await installScriptedFreighter(page, Keypair.random());
    await page.addInitScript((walletState) => {
      window.localStorage.setItem('wallet-storage', JSON.stringify(walletState));
    }, CONNECTED_WALLET_STATE);

    await page.goto('/');

    await expect(
      page.getByRole('button', { name: /create invoice/i }).first(),
    ).toBeVisible();
  });
});
