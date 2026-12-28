/**
 * Route definitions for /api/seller/memberships and /api/seller/delegates
 * (seller delegation, issue #1209).
 * Handlers live in src/server-mvp.ts.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { EXAMPLE_PAYER, EXAMPLE_SELLER, errors, success } from './schemas';

const TAGS = ['Seller delegation'];

const session = {
  Authorization: { description: 'Bearer <seller session token> from POST /api/auth/token.', required: true },
};

const Role = z.enum(['owner', 'manager', 'operator', 'viewer']).meta({ id: 'SellerRole' });
const DelegateRole = z.enum(['manager', 'operator', 'viewer']).meta({ id: 'SellerDelegateRole' });

const Delegate = z
  .object({
    account: z.string().meta({ description: 'Delegate wallet (G...).', example: EXAMPLE_PAYER }),
    role: DelegateRole,
    createdAt: z.string().meta({ description: 'ISO 8601 time the delegation was first granted.' }),
  })
  .meta({ id: 'SellerDelegate' });

export const listSellerMemberships = defineRoute({
  method: 'get',
  path: '/api/seller/memberships',
  operationId: 'listSellerMemberships',
  summary: 'Sellers the session account can act for',
  description: 'The session account itself (owner), then every seller that delegated a role to it. X-Acting-For is ignored.',
  tags: TAGS,
  headers: session,
  responses: {
    200: {
      description: 'Memberships.',
      schema: success(z.array(z.object({
        sellerAccount: z.string().meta({ example: EXAMPLE_SELLER }),
        role: Role,
      }))),
    },
    ...errors(401, 503),
  },
});

export const listSellerDelegates = defineRoute({
  method: 'get',
  path: '/api/seller/delegates',
  operationId: 'listSellerDelegates',
  summary: "List the session seller's delegates",
  description: 'Owner only: a delegate acting for the seller gets 403.',
  tags: TAGS,
  headers: session,
  responses: {
    200: { description: 'Delegates, oldest first.', schema: success(z.array(Delegate)) },
    ...errors(401, 403, 503),
  },
});

export const putSellerDelegate = defineRoute({
  method: 'post',
  path: '/api/seller/delegates',
  operationId: 'putSellerDelegate',
  summary: 'Grant or change a delegate role',
  description: 'Owner only. Granting again changes the role. A seller can have at most 50 delegates.',
  tags: TAGS,
  headers: session,
  body: z.object({
    account: z.unknown().optional().meta({ description: 'Delegate wallet (G...).', example: EXAMPLE_PAYER }),
    role: z.unknown().optional().meta({ description: 'viewer, operator or manager.' }),
  }),
  responses: {
    201: { description: 'The delegation.', schema: success(Delegate) },
    ...errors(400, 401, 403, 409, 503),
  },
});

export const deleteSellerDelegate = defineRoute({
  method: 'delete',
  path: '/api/seller/delegates/:account',
  operationId: 'deleteSellerDelegate',
  summary: 'Revoke a delegate',
  description: 'Owner only. Sessions the delegate already holds stay valid, but every call acting for the seller is refused from now on.',
  tags: TAGS,
  headers: session,
  params: z.object({
    account: z.string().min(1).meta({ description: 'Delegate wallet (G...).', example: EXAMPLE_PAYER }),
  }),
  responses: {
    200: { description: 'Revoked.', schema: success(z.object({ account: z.string() })) },
    ...errors(400, 401, 403, 404, 503),
  },
});
