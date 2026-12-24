/**
 * Route definitions for /api/assets/*. Handlers live in src/server-mvp.ts.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { EXAMPLE_SELLER, errors, success } from './schemas';

export const getIssuerDomain = defineRoute({
  method: 'get',
  path: '/api/assets/issuer-domain',
  operationId: 'getIssuerDomain',
  summary: "Look up an asset issuer's verified home domain (stellar.toml)",
  description:
    'The server fetches the issuer stellar.toml so the browser never connects to issuer domains. Results are cached per issuer and the route is rate limited per client.',
  tags: ['Assets'],
  query: z.object({
    code: z.string().optional().meta({ description: 'Asset code (1-12 letters or digits).', example: 'USDC' }),
    issuer: z.string().optional().meta({ description: 'Issuer account (G...).', example: EXAMPLE_SELLER }),
  }),
  responses: {
    200: {
      description: 'The verified home domain, or null when the issuer does not list this asset.',
      schema: success(z.object({ domain: z.string().nullable() })),
      headers: { 'Cache-Control': 'Cached by clients for 5 minutes (public, max-age=300).' },
    },
    ...errors(400, 429, 502),
  },
});
