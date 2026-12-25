import { defineConfig } from '@playwright/test';

const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:38082';

export default defineConfig({
  testDir: '.',
  fullyParallel: false,
  retries: 0,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  outputDir: 'test-results',
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:38082',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ignoreHTTPSErrors: true,
  },
  testMatch: '*.spec.ts',
  testIgnore: process.env.PLAYWRIGHT_USE_WEBSERVER === 'false'
    ? ['**/scripted-wallet.spec.ts', '**/pay-accessibility.spec.ts']
    : [],
  projects: [
    {
      name: 'desktop-chromium',
      use: { browserName: 'chromium', viewport: { width: 1440, height: 1000 } },
    },
    {
      name: 'mobile-chromium',
      use: { browserName: 'chromium', viewport: { width: 390, height: 844 }, isMobile: true },
    },
  ],
  webServer: process.env.PLAYWRIGHT_USE_WEBSERVER === 'false'
    ? []
    : [
        {
      command: 'node support/start-test-servers.mjs',
      url: 'http://127.0.0.1:38081/api/health',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: 'cd .. && npm run dev -- --hostname 127.0.0.1 --port 38082',
      url: baseURL,
      reuseExistingServer: !process.env.CI,
      timeout: 240_000,
      env: {
        NEXT_PUBLIC_API_URL: 'http://127.0.0.1:38081/api',
        NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
        NEXT_PUBLIC_HORIZON_URL: 'https://127.0.0.1:38080',
        E2E_HORIZON_PORT: '38080',
        E2E_API_PORT: '38081',
        NEXT_PUBLIC_APP_URL: baseURL,
        NEXT_PUBLIC_USE_MOCK: 'false',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
});
