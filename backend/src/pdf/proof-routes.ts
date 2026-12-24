/**
 * Proof PDF routes (issue #1262).
 *
 * GET  /api/invoices/:id/proof.pdf
 *   Authorization: Bearer <session>  the owning seller (seller session)
 *   &includeCustomerEmail=true       seller opt-in: add the customer email
 *   ?token=...                       a signed, expiring payer link
 *
 * POST /api/invoices/:id/proof-link  { ttlSeconds? }, owning seller session
 *   The owning seller mints a link for their payer: 7 days by default, at
 *   most 30. The proof is the seller's record (docs/PROOF_FIELDS.md), so the
 *   seller decides who else receives it. A link never shows the seller's or
 *   the customer's email.
 */
import type { Application, Request, RequestHandler, Response } from 'express';

import type { Invoice } from '../storage/memory-storage';
import { createProofToken, verifyProofToken } from './proof-link';
import { PROOF_UNAVAILABLE_MESSAGES, proofAvailability, ProofUnavailableError, type ProofUnavailableReason } from './proof-model';
import { getProofPdfService } from './proof-pdf.service';
import { RenderFailedError, RenderSaturatedError, RenderTimeoutError } from './proof-render-pool';
import { ProofTooLargeError } from './proof-renderer';
import logger, { errorFields } from '../utils/log';

export interface ProofRouteDeps {
  getInvoice: (id: string) => Promise<Invoice | null | undefined>;
  /** Requires a seller session (sets req.sellerAccount). */
  sellerOnly: RequestHandler;
  /** Sets req.sellerAccount when a valid seller session is sent. */
  sellerIfPresent: RequestHandler;
  now?: () => Date;
}

const DAY_SECONDS = 24 * 60 * 60;
const SELLER_DEFAULT_TTL = 7 * DAY_SECONDS;
const SELLER_MAX_TTL = 30 * DAY_SECONDS;
const MIN_TTL = 60;

function isTrue(value: unknown): boolean {
  return value === 'true' || value === '1';
}

function unavailable(res: Response, reason: ProofUnavailableReason) {
  return res.status(409).json({
    success: false,
    code: 'PROOF_NOT_AVAILABLE',
    reason,
    error: PROOF_UNAVAILABLE_MESSAGES[reason],
  });
}

export function registerProofPdfRoutes(app: Application, deps: ProofRouteDeps): void {
  const now = deps.now ?? (() => new Date());

  app.get('/api/invoices/:id/proof.pdf', deps.sellerIfPresent, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const invoice = await deps.getInvoice(id);
      if (!invoice) {
        return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
      }

      const { token } = req.query;
      let isSeller = false;
      if (typeof token === 'string' && token) {
        const check = verifyProofToken(token, invoice.id, now());
        if (!check.ok) {
          return check.reason === 'expired'
            ? res.status(410).json({ success: false, code: 'PROOF_LINK_EXPIRED', error: 'This proof link has expired' })
            : res.status(403).json({ success: false, code: 'PROOF_LINK_INVALID', error: 'This proof link is not valid' });
        }
      } else if (req.sellerAccount && req.sellerAccount === invoice.sellerPublicKey) {
        isSeller = true;
      } else {
        return res.status(403).json({
          success: false,
          code: 'PROOF_FORBIDDEN',
          error: 'The proof is available to the owning seller or through a signed link',
        });
      }

      const result = await getProofPdfService().render(invoice, {
        includeSellerEmail: isSeller,
        includeCustomerEmail: isSeller && isTrue(req.query.includeCustomerEmail),
      });

      res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${result.filename}"`,
        'Cache-Control': 'private, no-cache',
        ETag: result.etag,
        'X-Content-SHA256': result.sha256,
        'Repr-Digest': `sha-256=:${Buffer.from(result.sha256, 'hex').toString('base64')}:`,
        'X-Proof-Digest': result.model.digest.hex,
        'X-Proof-Cache': result.cache,
        'X-Content-Type-Options': 'nosniff',
      });
      // Express answers 304 when If-None-Match matches the ETag set above.
      if (req.fresh) return res.status(304).end();
      return res.status(200).end(result.pdf);
    } catch (error) {
      if (error instanceof ProofUnavailableError) return unavailable(res, error.reason);
      if (error instanceof RenderSaturatedError || error instanceof RenderTimeoutError) {
        res.set('Retry-After', String(error.retryAfterSeconds));
        return res.status(503).json({
          success: false,
          code: error instanceof RenderSaturatedError ? 'PROOF_RENDER_BUSY' : 'PROOF_RENDER_TIMEOUT',
          error: 'The proof could not be rendered right now; try again shortly',
        });
      }
      if (error instanceof RenderFailedError && error.causeName === 'ProofTooLargeError') {
        return res.status(422).json({ success: false, code: 'PROOF_TOO_LARGE', error: error.message });
      }
      if (error instanceof ProofTooLargeError) {
        return res.status(422).json({ success: false, code: 'PROOF_TOO_LARGE', error: error.message });
      }
      logger.error('Proof PDF error', errorFields(error));
      return res.status(500).json({ success: false, code: 'PROOF_RENDER_FAILED', error: 'Failed to render the proof' });
    }
  });

  app.post('/api/invoices/:id/proof-link', deps.sellerOnly, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const invoice = await deps.getInvoice(id);
      // Another seller's invoice gets the same answer as a missing one.
      if (!invoice || invoice.sellerPublicKey !== req.sellerAccount) {
        return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
      }
      const { ttlSeconds } = req.body ?? {};
      const reason = proofAvailability(invoice);
      if (reason) return unavailable(res, reason);

      if (ttlSeconds !== undefined && (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds < MIN_TTL)) {
        return res.status(400).json({ success: false, code: 'INVALID_TTL', error: `ttlSeconds must be a number of at least ${MIN_TTL}` });
      }
      const ttl = Math.floor(Math.min(ttlSeconds ?? SELLER_DEFAULT_TTL, SELLER_MAX_TTL));

      const expiresAt = new Date(now().getTime() + ttl * 1000);
      const token = createProofToken(invoice.id, expiresAt);
      const path = `/api/invoices/${encodeURIComponent(invoice.id)}/proof.pdf?token=${encodeURIComponent(token)}`;
      const base = process.env.API_PUBLIC_URL?.trim().replace(/\/+$/, '');

      return res.status(201).json({
        success: true,
        data: {
          token,
          path,
          ...(base ? { url: `${base}${path}` } : {}),
          expiresAt: expiresAt.toISOString(),
        },
      });
    } catch (error) {
      logger.error('Proof link error', errorFields(error));
      return res.status(500).json({ success: false, error: 'Failed to create the proof link' });
    }
  });
}
