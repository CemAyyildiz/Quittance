/**
 * Issue #1263: GET /api/invoices/:id/proof-digest and the anchor routes
 * return/validate the same unified receipt digest the invoice DTO
 * publishes as `receiptDigest` (scheme quittance-receipt-v1).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../src/server-mvp';
import storage from '../src/storage/memory-storage';
import { sellerHeaders } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

beforeEach(() => storage.clear());

function seedPaid(id = 'receipt-1') {
  storage.createInvoice({
    id,
    sellerPublicKey: SELLER,
    memo: `MEMO-${id}`,
    amount: 10,
    assetCode: 'XLM',
  });
  return storage.markAsPaid(id, 'ab'.repeat(32), PAYER, { ledger: 12345 })!;
}

describe('unified receipt digest routes', () => {
  it('proof-digest returns the same value as the DTO receiptDigest', async () => {
    const invoice = seedPaid();

    const dtoResponse = await request(app).get(`/api/invoices/${invoice.id}`);
    expect(dtoResponse.status).toBe(200);
    const dto = dtoResponse.body.data;
    expect(dto.receiptDigest.scheme).toBe('quittance-receipt-v1');
    expect(dto.receiptFields).toMatchObject({
      paymentTxHash: 'ab'.repeat(32),
      ledger: 12345,
      payerPublicKey: PAYER,
      amountStroops: '100000000',
      assetCode: 'XLM',
      assetIssuer: null,
    });
    expect(dto).not.toHaveProperty('proofDigest');
    expect(dto.deprecatedLegacyProofDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(dto.deprecatedLegacyProofDigest).not.toBe(dto.receiptDigest.hex);

    const digestResponse = await request(app)
      .get(`/api/invoices/${invoice.id}/proof-digest`)
      .set(sellerHeaders(SELLER));
    expect(digestResponse.status).toBe(200);
    expect(digestResponse.body.data.scheme).toBe('quittance-receipt-v1');
    expect(digestResponse.body.data.digest).toBe(dto.receiptDigest.hex);
    expect(digestResponse.body.data.receiptDigest).toEqual(dto.receiptDigest);
    expect(digestResponse.body.data.receiptFields).toEqual(dto.receiptFields);
  });

  it('anchor/prepare validates the DTO digest and rejects other schemes', async () => {
    const invoice = seedPaid();
    const dto = (await request(app).get(`/api/invoices/${invoice.id}`)).body.data;

    const prepared = await request(app)
      .post(`/api/invoices/${invoice.id}/anchor/prepare`)
      .set(sellerHeaders(SELLER, true))
      .send({
        digest: dto.receiptDigest.hex,
        scheme: 'quittance-receipt-v1',
      });
    expect(prepared.status).toBe(200);
    expect(prepared.body.data.digest).toBe(dto.receiptDigest.hex);
    expect(prepared.body.data.scheme).toBe('quittance-receipt-v1');

    const wrongScheme = await request(app)
      .post(`/api/invoices/${invoice.id}/anchor/prepare`)
      .set(sellerHeaders(SELLER, true))
      .send({
        digest: dto.receiptDigest.hex,
        scheme: 'legacy-string-digest',
      });
    expect(wrongScheme.status).toBe(400);
    expect(wrongScheme.body.code).toBe('DIGEST_SCHEME_MISMATCH');

    const legacyDigest = await request(app)
      .post(`/api/invoices/${invoice.id}/anchor/prepare`)
      .set(sellerHeaders(SELLER, true))
      .send({ digest: dto.deprecatedLegacyProofDigest });
    expect(legacyDigest.status).toBe(400);
    expect(legacyDigest.body.code).toBe('DIGEST_MISMATCH');
  });

  it('proof-digest is unavailable for a simulated payment', async () => {
    storage.createInvoice({
      id: 'simulated-1',
      sellerPublicKey: SELLER,
      memo: 'MEMO-simulated-1',
      amount: 10,
      assetCode: 'XLM',
    });
    storage.markAsPaid('simulated-1', 'MOCK_TX_ABC123', PAYER, { ledger: 1 });

    const dto = (await request(app).get('/api/invoices/simulated-1')).body.data;
    expect(dto.receiptDigest).toBeUndefined();
    expect(dto.deprecatedLegacyProofDigest).toBeUndefined();

    const digestResponse = await request(app)
      .get('/api/invoices/simulated-1/proof-digest')
      .set(sellerHeaders(SELLER));
    expect(digestResponse.status).toBe(400);
    expect(digestResponse.body.code).toBe('RECEIPT_DIGEST_UNAVAILABLE');
  });
});
