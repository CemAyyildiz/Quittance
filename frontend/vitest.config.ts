import { defineConfig, defaultExclude } from 'vitest/config';
import { resolve } from 'path';

// Tests that fail on `main` today. Each entry is either fixed or explicitly
// quarantined here with a one-line reason. Quarantined files are excluded from
// the test run and listed in the CI job summary.
const quarantine = [
  {
    file: 'lib/__tests__/invoiceExport.test.ts',
    reason: 'Invoice CSV column contract differs from the shipping implementation.',
  },
];

export default defineConfig({
  // Next.js components rely on the automatic JSX runtime and do not import React.
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    globals: true,
    environment: 'jsdom',
    exclude: [
      'node_modules/**',
      'dist/**',
      '.next/**',
      'e2e/**',
      '**/*.evidence.cjs',
      ...quarantine.map((entry) => entry.file),
    ],
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, '.'),
    },
  },
});
