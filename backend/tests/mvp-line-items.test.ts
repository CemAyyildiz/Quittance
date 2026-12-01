import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const { default: app } = await import('../src/server-mvp');
const { default: storage } = await import('../src/storage/memory-storage');

beforeEach(() => storage.clear());

describe('POST /api/invoices line item quantity validation (#1172)', () => {
  it('rejects a line item with zero quantity and stores no invoice', async () => {
    const response = await request(app)
      .post('/api/invoices')
      .send({
        amount: 10,
        sellerPublicKey: SELLER,
        lineItems: [
          { label: 'Design', quantity: 1, unitPrice: 10 },
          { label: 'Zero line', quantity: 0, unitPrice: 5 },
        ],
      });

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(storage.size()).toBe(0);
  });

  it('rejects a line item with negative quantity and stores no invoice', async () => {
    const response = await request(app)
      .post('/api/invoices')
      .send({
        amount: 10,
        sellerPublicKey: SELLER,
        lineItems: [
          { label: 'Design', quantity: 2, unitPrice: 6 },
          { label: 'Negative line', quantity: -1, unitPrice: 2 },
        ],
      });

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(storage.size()).toBe(0);
  });

  it('accepts positive quantities with positive unit prices', async () => {
    const response = await request(app)
      .post('/api/invoices')
      .send({
        amount: 25,
        sellerPublicKey: SELLER,
        lineItems: [
          { label: 'Design', quantity: 2, unitPrice: 10 },
          { label: 'Hosting', quantity: 1, unitPrice: 5 },
        ],
      });

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(storage.size()).toBe(1);
  });

  it('still accepts an invoice when lineItems is omitted', async () => {
    const response = await request(app)
      .post('/api/invoices')
      .send({
        amount: 42,
        sellerPublicKey: SELLER,
      });

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(storage.size()).toBe(1);
  });
});
