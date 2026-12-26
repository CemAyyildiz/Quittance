import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { QueryClient, QueryProvider } from '@/lib/queries/client';

/**
 * Render a page with a fresh, isolated query cache (#1265), so cached
 * invoice data never leaks between tests. Retries are disabled so error
 * states surface immediately; retry/backoff itself is covered in
 * `lib/__tests__/queries.test.tsx`.
 */
export function renderWithTestCache(ui: ReactElement) {
  const client = new QueryClient({ retry: 0 });
  const view = render(<QueryProvider client={client}>{ui}</QueryProvider>);
  return {
    ...view,
    client,
    rerenderWithTestCache: (next: ReactElement) =>
      view.rerender(<QueryProvider client={client}>{next}</QueryProvider>),
  };
}
