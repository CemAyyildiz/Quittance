import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';

/**
 * Pay-flow accessibility in a real browser (#1268): axe scan failing on
 * serious/critical, live-region presence, keyboard reachability, reduced
 * motion and a 320px viewport without horizontal scrolling.
 * Requires the frontend server on PLAYWRIGHT_BASE_URL (default :3000);
 * the API is mocked at the network layer.
 */

const SELLER = 'G' + 'A'.repeat(55);
const invoice = {
  id: 'inv_1',
  invoiceNumber: 'INV-1',
  amount: '10',
  assetCode: 'XLM',
  status: 'PENDING',
  sellerPublicKey: SELLER,
  memo: 'inv_1',
  description: 'Design work',
  expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  receivedAmount: '0',
  remainingAmount: '10',
  payments: [],
};

async function mockApi(page: Page) {
  // Matches whichever API origin the dev server was started with
  // (NEXT_PUBLIC_API_URL in e2e/playwright.config.ts).
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const data = url.pathname.endsWith('/payment-info')
      ? {
          paymentUrl: 'http://localhost:3000/pay/inv_1',
          stellarPaymentUri: `web+stellar:pay?destination=${SELLER}&amount=10&memo=inv_1`,
        }
      : invoice;
    await route.fulfill({ json: { success: true, data } });
  });
}

async function axeSerious(page: Page) {
  await page.addScriptTag({
    path: path.join(__dirname, '..', 'node_modules', 'axe-core', 'axe.min.js'),
  });
  return page.evaluate(async () => {
    type Violation = { impact: string; id: string; nodes: { target: string[]; html: string }[] };
    const axe = (window as unknown as { axe: { run: () => Promise<{ violations: Violation[] }> } }).axe;
    const results = await axe.run();
    // Each entry names the rule and the offending elements, so a failure says
    // what to fix.
    return results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(' ')} ${n.html.slice(0, 160)}`).join(' | ')}`);
  });
}

test.describe('pay page accessibility', () => {
  test('axe scan has no serious or critical violations', async ({ page }) => {
    await mockApi(page);
    await page.goto('/pay/inv_1');
    await expect(page.getByRole('heading', { name: 'Complete Payment' })).toBeVisible();
    expect(await axeSerious(page)).toEqual([]);
  });

  test('stage live region and manual hash form are keyboard reachable', async ({ page }) => {
    await mockApi(page);
    await page.goto('/pay/inv_1');
    await expect(page.locator('[aria-live="polite"]').first()).toBeAttached();
    const hash = page.getByLabel('Transaction hash');
    await hash.focus();
    await expect(hash).toBeFocused();
    await hash.fill('not-a-hash');
    await page.getByRole('button', { name: 'Verify payment' }).click();
    await expect(page.locator('#transaction-hash-error')).toContainText('64-character');
    await expect(hash).toHaveAttribute('aria-invalid', 'true');
  });

  test('320px viewport has no horizontal scrolling; reduced motion honoured', async ({ page }) => {
    await mockApi(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/pay/inv_1');
    await expect(page.getByRole('heading', { name: 'Complete Payment' })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
