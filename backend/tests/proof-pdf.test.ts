/**
 * proof-pdf.test.ts
 *
 * Server-rendered proof PDF (issue #1262): byte determinism, extractable
 * text for the proof fields, ETag and conditional requests, invalidation
 * after refund and anchor, authorization, signed payer links, bounded
 * rendering, and long or non-Latin content.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createHash } from 'crypto';
import request from 'supertest';
import { extractText, getDocumentProxy } from 'unpdf';

import app from '../src/server-mvp';
import { sellerAuthorization, sellerHeaders } from './seller-session-fixture';
import memoryStorage from '../src/storage/memory-storage';
import invoiceService from '../src/services/invoice-memory.service';
import { computeCanonicalDigest } from '../src/utils/canonical-proof';
import { proofPdfCache } from '../src/pdf/proof-cache';
import { createProofToken } from '../src/pdf/proof-link';
import { buildProofModel } from '../src/pdf/proof-model';
import { ProofPdfService, setProofPdfService } from '../src/pdf/proof-pdf.service';
import {
  ProofRenderPool,
  RenderSaturatedError,
  RenderTimeoutError,
} from '../src/pdf/proof-render-pool';
import { renderProofPdf } from '../src/pdf/proof-renderer';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const TX = 'ab'.repeat(32);
const PAID_AT = new Date('2026-03-04T05:06:07.000Z');

let pool: ProofRenderPool;
let counter = 0;

async function paidInvoice(overrides: Record<string, unknown> = {}) {
  counter += 1;
  const invoice = memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    sellerName: 'Atelier Nord',
    sellerEmail: 'seller@atelier.example',
    amount: 42.5,
    assetCode: 'XLM',
    memo: `PROOF-${counter}`,
    customerName: 'Ada Lovelace',
    customerEmail: 'ada@client.example',
    description: 'Logo design, revision 2',
    expiresAt: new Date(Date.now() + 86_400_000),
    ...overrides,
  });
  const txHash = (overrides.txHash as string | undefined) ?? `${TX.slice(0, 62)}${counter.toString(16).padStart(2, '0')}`;
  await invoiceService.markAsPaid(invoice.id, txHash, PAYER, 5_000 + counter, PAID_AT);
  return memoryStorage.getInvoiceById(invoice.id)!;
}

/** `seller` sends that seller's session; a signed link goes in `query.token`. */
function getPdf(id: string, query: Record<string, string> = {}, seller?: string) {
  return request(app)
    .get(`/api/invoices/${id}/proof.pdf`)
    .set(sellerHeaders(seller))
    .query(query)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
}

async function text(pdf: Buffer): Promise<{ pages: number; text: string }> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const result = await extractText(doc, { mergePages: true });
  return { pages: result.totalPages, text: result.text as string };
}

function sha256(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

beforeAll(() => {
  // The real worker pool, so the worker path is what the routes exercise.
  pool = new ProofRenderPool({ size: 2, maxQueue: 8, timeoutMs: 30_000 });
  setProofPdfService(new ProofPdfService({ pool, frontendUrl: () => 'https://app.example' }));
});

afterAll(async () => {
  setProofPdfService(undefined);
  await pool.close();
});

beforeEach(() => {
  memoryStorage.clear();
  proofPdfCache.clear();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('GET /api/invoices/:id/proof.pdf', () => {
  it('returns the proof to the owning seller, with its SHA-256 and an ETag', async () => {
    const invoice = await paidInvoice();
    const res = await getPdf(invoice.id, {}, SELLER);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="invoice-proof-${invoice.id}-2026-03-04.pdf"`,
    );
    const body = res.body as Buffer;
    expect(body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(res.headers['x-content-sha256']).toBe(sha256(body));
    expect(res.headers.etag).toBe(`"${sha256(body)}"`);
    expect(res.headers['repr-digest']).toBe(`sha-256=:${createHash('sha256').update(body).digest('base64')}:`);
    expect(res.headers['x-proof-digest']).toBe(computeCanonicalDigest(invoice));
    expect(res.headers['cache-control']).toBe('private, no-cache');
  }, 30_000);

  it('contains selectable text for every proof field, the digest and the links', async () => {
    const invoice = await paidInvoice({
      assetCode: 'USDC',
      assetIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    });
    const res = await getPdf(invoice.id, {}, SELLER);
    const { text: content } = await text(res.body);

    for (const value of [
      invoice.id,
      '42.5 USDC',
      'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      invoice.memo,
      SELLER,
      PAYER,
      invoice.paymentTxHash!,
      String(invoice.ledger),
      'TESTNET',
      '2026-03-04 05:06:07 UTC',
      'Logo design, revision 2',
      'Atelier Nord',
      'seller@atelier.example',
      'Ada Lovelace',
      computeCanonicalDigest(invoice),
      // The unified receipt digest scheme (#1263), as in the DTO/anchor.
      'quittance-receipt-v1',
      `https://app.example/verify/${invoice.id}`,
    ]) {
      expect(content).toContain(value);
    }
    // The explorer URL wraps across lines; check it without whitespace.
    expect(content.replace(/\s+/g, '')).toContain(
      `https://stellar.expert/explorer/testnet/tx/${invoice.paymentTxHash}`,
    );
    // Customer email only on opt-in.
    expect(content).not.toContain('ada@client.example');
  }, 30_000);

  it('adds the customer email only when the seller opts in', async () => {
    const invoice = await paidInvoice();
    const withEmail = await getPdf(invoice.id, { includeCustomerEmail: 'true' }, SELLER);
    expect((await text(withEmail.body)).text).toContain('ada@client.example');
    const without = await getPdf(invoice.id, {}, SELLER);
    expect(without.headers.etag).not.toBe(withEmail.headers.etag);
  }, 30_000);

  it('is byte-identical for the same invoice state, cached or freshly rendered', async () => {
    const invoice = await paidInvoice();
    const first = await getPdf(invoice.id, {}, SELLER);
    expect(first.headers['x-proof-cache']).toBe('miss');
    const cached = await getPdf(invoice.id, {}, SELLER);
    expect(cached.headers['x-proof-cache']).toBe('hit');

    proofPdfCache.clear();
    const fresh = await getPdf(invoice.id, {}, SELLER);
    expect(fresh.headers['x-proof-cache']).toBe('miss');
    expect(Buffer.compare(first.body, fresh.body)).toBe(0);
    expect(Buffer.compare(first.body, cached.body)).toBe(0);

    // Worker and main-thread renders agree too.
    const model = buildProofModel(invoice, { network: 'TESTNET', frontendUrl: 'https://app.example' });
    const inline = await renderProofPdf({ ...model, sellerEmail: 'seller@atelier.example' });
    expect(sha256(inline)).toBe(first.headers['x-content-sha256']);
  }, 30_000);

  it('answers a matching If-None-Match with 304', async () => {
    const invoice = await paidInvoice();
    const first = await getPdf(invoice.id, {}, SELLER);
    const again = await request(app)
      .get(`/api/invoices/${invoice.id}/proof.pdf`)
      .set('Authorization', sellerAuthorization(SELLER))
      .set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.headers.etag).toBe(first.headers.etag);

    const stale = await getPdf(invoice.id, {}, SELLER).set('If-None-Match', '"0000"');
    expect(stale.status).toBe(200);
  }, 30_000);

  it('drops the cached file and changes the document after a refund', async () => {
    const invoice = await paidInvoice();
    const before = await getPdf(invoice.id, {}, SELLER);
    expect(proofPdfCache.size).toBe(1);

    const refundTx = 'cd'.repeat(32);
    await invoiceService.markAsRefunded(invoice.id, refundTx, 9_999, new Date('2026-03-10T00:00:00Z'));
    expect(proofPdfCache.size).toBe(0);

    const stale = await request(app)
      .get(`/api/invoices/${invoice.id}/proof.pdf`)
      .set('Authorization', sellerAuthorization(SELLER))
      .set('If-None-Match', before.headers.etag);
    expect(stale.status).toBe(200);
    expect(stale.headers.etag).not.toBe(before.headers.etag);

    const { text: content } = await text((await getPdf(invoice.id, {}, SELLER)).body);
    expect(content).toContain('REFUNDED');
    expect(content).toContain(refundTx);
    expect(content).toContain('2026-03-10 00:00:00 UTC');
    // Same receipt digest: the refund does not change what was paid.
    expect(stale.headers['x-proof-digest']).toBe(before.headers['x-proof-digest']);
  }, 30_000);

  it('drops the cached file after the proof is anchored', async () => {
    const invoice = await paidInvoice();
    await getPdf(invoice.id, {}, SELLER);
    expect(proofPdfCache.size).toBe(1);
    const anchorTx = 'ef'.repeat(32);
    await invoiceService.anchorProof(invoice.id, computeCanonicalDigest(invoice), anchorTx);
    expect(proofPdfCache.size).toBe(0);
    const { text: content } = await text((await getPdf(invoice.id, {}, SELLER)).body);
    expect(content).toContain(anchorTx);
  }, 30_000);

  it('lists partial payments', async () => {
    const invoice = memoryStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 10,
      assetCode: 'XLM',
      memo: 'PARTIAL-1',
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await invoiceService.recordPayment(
      invoice.id,
      { txHash: '11'.repeat(32), amount: '4', payerPublicKey: PAYER, ledger: 10, paidAt: new Date('2026-03-01T00:00:00Z') },
      '4',
      false,
    );
    await invoiceService.recordPayment(
      invoice.id,
      { txHash: '22'.repeat(32), amount: '6', payerPublicKey: PAYER, ledger: 11, paidAt: new Date('2026-03-02T00:00:00Z') },
      '10',
      true,
    );
    const paid = memoryStorage.getInvoiceById(invoice.id)!;
    expect(paid.status).toBe('PAID');

    const { text: content } = await text((await getPdf(invoice.id, {}, SELLER)).body);
    expect(content).toContain('Payments (2)');
    // Hashes wrap inside their table column.
    const compact = content.replace(/\s+/g, '');
    expect(compact).toContain('11'.repeat(32));
    expect(compact).toContain('22'.repeat(32));
  }, 30_000);
});

describe('authorization and availability', () => {
  it('refuses anyone but the owning seller without a signed link', async () => {
    const invoice = await paidInvoice();
    const anonymous = await request(app).get(`/api/invoices/${invoice.id}/proof.pdf`);
    expect(anonymous.status).toBe(403);
    expect(anonymous.body.code).toBe('PROOF_FORBIDDEN');
    // A seller key in the query is not a session.
    const keyOnly = await request(app).get(`/api/invoices/${invoice.id}/proof.pdf`).query({ sellerPublicKey: SELLER });
    expect(keyOnly.status).toBe(403);
    const other = await getPdf(invoice.id, {}, OTHER);
    expect(other.status).toBe(403);
    const badToken = await request(app).get(`/api/invoices/${invoice.id}/proof.pdf`).set('Authorization', 'Bearer not.a.token');
    expect(badToken.status).toBe(403);
    expect((await request(app).get('/api/invoices/missing/proof.pdf')).status).toBe(404);
  });

  it('has no proof for an unpaid invoice or a simulated payment', async () => {
    const pending = memoryStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 1,
      assetCode: 'XLM',
      memo: 'PENDING-1',
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const res = await request(app).get(`/api/invoices/${pending.id}/proof.pdf`).set('Authorization', sellerAuthorization(SELLER));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'PROOF_NOT_AVAILABLE', reason: 'NOT_PAID' });

    const simulated = await paidInvoice({ txHash: 'MOCK_TX_ABC_123' });
    const sim = await request(app).get(`/api/invoices/${simulated.id}/proof.pdf`).set('Authorization', sellerAuthorization(SELLER));
    expect(sim.status).toBe(409);
    expect(sim.body.reason).toBe('NO_ONCHAIN_PAYMENT');
    const link = await request(app).post(`/api/invoices/${simulated.id}/proof-link`).set('Authorization', sellerAuthorization(SELLER)).send({});
    expect(link.status).toBe(409);
  });

  it('has no proof for a credit asset payment without an issuer (#1149)', async () => {
    const missing = await paidInvoice({ assetCode: 'USDC', assetIssuer: undefined });
    const res = await request(app).get(`/api/invoices/${missing.id}/proof.pdf`).set('Authorization', sellerAuthorization(SELLER));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'PROOF_NOT_AVAILABLE', reason: 'MISSING_ASSET_ISSUER' });

    const blank = await paidInvoice({ assetCode: 'USDC', assetIssuer: '  ' });
    const link = await request(app).post(`/api/invoices/${blank.id}/proof-link`).set('Authorization', sellerAuthorization(SELLER)).send({});
    expect(link.status).toBe(409);
    expect(link.body.reason).toBe('MISSING_ASSET_ISSUER');
  });
});

describe('signed payer links', () => {
  it('lets only the owning seller mint a link', async () => {
    const invoice = await paidInvoice();
    const anonymous = await request(app).post(`/api/invoices/${invoice.id}/proof-link`).send({ sellerPublicKey: SELLER });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('SESSION_REQUIRED');
    // Another seller's session gets the same answer as a missing invoice.
    const other = await request(app)
      .post(`/api/invoices/${invoice.id}/proof-link`)
      .set('Authorization', sellerAuthorization(OTHER))
      .send({ sellerPublicKey: SELLER });
    expect(other.status).toBe(404);
    expect(other.body.code).toBe('INVOICE_NOT_FOUND');
    const missing = await request(app)
      .post('/api/invoices/missing/proof-link')
      .set('Authorization', sellerAuthorization(SELLER))
      .send({});
    expect(missing.status).toBe(404);
  });

  it('serves the proof to the payer through the link, without seller or customer email', async () => {
    const invoice = await paidInvoice();
    const minted = await request(app)
      .post(`/api/invoices/${invoice.id}/proof-link`)
      .set('Authorization', sellerAuthorization(SELLER))
      .send({ ttlSeconds: 3600 });
    expect(minted.status).toBe(201);
    expect(minted.body.data.path).toBe(
      `/api/invoices/${invoice.id}/proof.pdf?token=${encodeURIComponent(minted.body.data.token)}`,
    );

    const res = await getPdf(invoice.id, { token: minted.body.data.token, includeCustomerEmail: 'true' });
    expect(res.status).toBe(200);
    const { text: content } = await text(res.body);
    expect(content).toContain(invoice.paymentTxHash!);
    expect(content).not.toContain('ada@client.example');
    expect(content).not.toContain('seller@atelier.example');
  }, 30_000);

  it('lets the seller mint a longer link, up to 30 days', async () => {
    const invoice = await paidInvoice();
    const week = await request(app).post(`/api/invoices/${invoice.id}/proof-link`).set('Authorization', sellerAuthorization(SELLER)).send({});
    const weekMs = new Date(week.body.data.expiresAt).getTime() - Date.now();
    expect(weekMs).toBeGreaterThan(6.9 * 86_400_000);
    expect(weekMs).toBeLessThanOrEqual(7 * 86_400_000);
    const capped = await request(app)
      .post(`/api/invoices/${invoice.id}/proof-link`)
      .set('Authorization', sellerAuthorization(SELLER))
      .send({ ttlSeconds: 365 * 86_400 });
    expect(new Date(capped.body.data.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(30 * 86_400_000);
    const bad = await request(app)
      .post(`/api/invoices/${invoice.id}/proof-link`)
      .set('Authorization', sellerAuthorization(SELLER))
      .send({ ttlSeconds: 5 });
    expect(bad.status).toBe(400);
  });

  it('refuses an expired, tampered or foreign link', async () => {
    const invoice = await paidInvoice();
    const other = await paidInvoice();

    const expired = createProofToken(invoice.id, new Date(Date.now() - 1000));
    const gone = await request(app).get(`/api/invoices/${invoice.id}/proof.pdf`).query({ token: expired });
    expect(gone.status).toBe(410);
    expect(gone.body.code).toBe('PROOF_LINK_EXPIRED');

    const foreign = createProofToken(other.id, new Date(Date.now() + 60_000));
    const wrong = await request(app).get(`/api/invoices/${invoice.id}/proof.pdf`).query({ token: foreign });
    expect(wrong.status).toBe(403);
    expect(wrong.body.code).toBe('PROOF_LINK_INVALID');

    // Extending the expiry in the payload breaks the signature.
    const valid = createProofToken(invoice.id, new Date(Date.now() + 60_000));
    const [, signature] = valid.split('.');
    const forged = `${Buffer.from(JSON.stringify({ i: invoice.id, x: 9_999_999_999 })).toString('base64url')}.${signature}`;
    const tampered = await request(app).get(`/api/invoices/${invoice.id}/proof.pdf`).query({ token: forged });
    expect(tampered.status).toBe(403);
  });
});

describe('bounded rendering', () => {
  it('answers 503 with Retry-After when rendering is saturated or times out', async () => {
    const invoice = await paidInvoice();
    for (const error of [new RenderSaturatedError(7), new RenderTimeoutError(3)]) {
      setProofPdfService(
        new ProofPdfService({ pool: { render: () => Promise.reject(error), close: async () => undefined } }),
      );
      const res = await request(app).get(`/api/invoices/${invoice.id}/proof.pdf`).set('Authorization', sellerAuthorization(SELLER));
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe(String(error.retryAfterSeconds));
      expect(res.body.code).toBe(error instanceof RenderSaturatedError ? 'PROOF_RENDER_BUSY' : 'PROOF_RENDER_TIMEOUT');
    }
    setProofPdfService(new ProofPdfService({ pool, frontendUrl: () => 'https://app.example' }));
  });

  it('refuses work beyond its concurrency and queue, and stops a render that runs too long', async () => {
    const invoice = await paidInvoice();
    const model = buildProofModel(invoice, { network: 'TESTNET', frontendUrl: 'https://app.example' });

    const small = new ProofRenderPool({ size: 1, maxQueue: 1, timeoutMs: 30_000, workers: false });
    const results = await Promise.allSettled([small.render(model), small.render(model), small.render(model)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect((results[2] as PromiseRejectedResult).reason).toBeInstanceOf(RenderSaturatedError);
    await small.close();

    const slow = new ProofRenderPool({ size: 1, maxQueue: 0, timeoutMs: 1 });
    await expect(slow.render(model)).rejects.toBeInstanceOf(RenderTimeoutError);
    expect(slow.stats.workers).toBe(0); // the worker was terminated
    await slow.close();
  }, 30_000);

  it('identical concurrent requests share one render', async () => {
    const invoice = await paidInvoice();
    const render = vi.fn((m) => renderProofPdf(m));
    setProofPdfService(new ProofPdfService({ pool: { render, close: async () => undefined } }));
    const responses = await Promise.all([1, 2, 3].map(() => getPdf(invoice.id, {}, SELLER)));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(render).toHaveBeenCalledTimes(1);
    setProofPdfService(new ProofPdfService({ pool, frontendUrl: () => 'https://app.example' }));
  }, 30_000);
});

describe('long and non-Latin content', () => {
  it('paginates 20 line items and a long description, with names in an embedded font', async () => {
    const invoice = await paidInvoice({
      customerName: 'Ярослав Ωμέγα',
      sellerName: 'Ателье «Ромашка»',
      description: 'Работа над логотипом. '.repeat(25),
      amount: 210,
      lineItems: Array.from({ length: 20 }, (_, i) => ({
        label: `Позиция ${i + 1}: a long label that has to wrap inside its column`,
        quantity: 1,
        unitPrice: i + 1,
      })),
    });
    const res = await getPdf(invoice.id, {}, SELLER);
    const { pages, text: content } = await text(res.body);

    expect(pages).toBeGreaterThan(1);
    expect(content).toContain('Ярослав Ωμέγα');
    expect(content).toContain('Ателье «Ромашка»');
    expect(content).toContain('Позиция 20');
    expect(content).toContain(`Page ${pages} of ${pages}`);
    // TrueType font program embedded (subset), not a reference to a system font.
    expect(res.body.toString('latin1')).toContain('/FontFile2');
  }, 30_000);
});
