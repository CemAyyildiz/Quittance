/**
 * Route definitions for /api/seller/* (seller settings, issue #1269).
 * Handlers live in src/routes/seller-profile.ts and are registered in
 * src/server-mvp.ts behind the seller session.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { sellerProfileSchema } from '../../utils/seller-profile';
import { errors, success } from './schemas';

const TAGS = ['Seller'];

const sellerSession = {
  Authorization: { description: 'Bearer <seller session token> from POST /api/auth/token.', required: true },
  'X-Acting-For': { description: 'Optional seller account (G...) to act for as its delegate. Reading needs any role; saving is owner only.' },
};

const SellerAsset = z.object({ code: z.string(), issuer: z.string().optional() });

const SellerProfile = z
  .object({
    displayName: z.string(),
    contactEmail: z.string().nullable(),
    defaultAsset: SellerAsset,
    defaultExpiryDays: z.number().int(),
    acceptedAssets: z.array(SellerAsset),
    receiptEmail: z.boolean(),
    preferredMuxedAddress: z.string().nullable(),
  })
  .meta({ id: 'SellerProfile' });

const SellerSettings = z
  .object({
    profile: SellerProfile,
    hasProfile: z.boolean(),
    assets: z.array(SellerAsset.extend({ hasTrustline: z.boolean() })),
  })
  .meta({ id: 'SellerSettings' });

export const getSellerProfile = defineRoute({
  method: 'get',
  path: '/api/seller/profile',
  operationId: 'getSellerProfile',
  summary: "The session seller's settings and invoice defaults",
  tags: TAGS,
  headers: sellerSession,
  responses: {
    200: { description: 'Settings (defaults when none are saved).', schema: success(SellerSettings) },
    ...errors(401, 403, 503),
  },
});

export const updateSellerProfile = defineRoute({
  method: 'put',
  path: '/api/seller/profile',
  operationId: 'updateSellerProfile',
  summary: "Save the session seller's settings and invoice defaults",
  description: 'Credit asset issuers are checked on the configured Stellar network. New invoices use the saved defaults.',
  tags: TAGS,
  headers: sellerSession,
  body: sellerProfileSchema,
  responses: {
    200: { description: 'Saved settings.', schema: success(SellerSettings) },
    ...errors(400, 401, 403, 503),
  },
});
