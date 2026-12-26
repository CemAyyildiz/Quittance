import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    testTimeout: 15000,
    env: { TEST_MODE: 'true' },
    include: ['src/**/*.test.ts', 'src/**/*.spec.ts', 'tests/**/*.test.ts'],
    // Fails a test file whose responses break the declared route contracts.
    setupFiles: ['tests/setup/contract-violations.ts'],
    exclude: ['tests/integration/**'],
  },
});
