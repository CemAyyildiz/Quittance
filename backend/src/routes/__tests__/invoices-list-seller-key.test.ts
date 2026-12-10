import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../server-mvp';

const VALID_G_KEY = `G${'A'.repeat(55)}`;

describe('GET /api/invoices sellerPublicKey validation (#1157)', () => {
  it('rejects a sellerPublicKey that is not a 56-char Stellar G address', async () => {
    const res = await request(app).get('/api/invoices?sellerPublicKey=not-a-valid-key');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/valid Stellar public key/i);
    expect(res.body.data).toBeUndefined();
  });

  it('rejects a sellerPublicKey with leading whitespace', async () => {
    const res = await request(app).get(
      `/api/invoices?sellerPublicKey=${encodeURIComponent(` ${VALID_G_KEY}`)}`,
    );
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/valid Stellar public key/i);
  });

  it('accepts a valid 56-character Stellar G address', async () => {
    const res = await request(app).get(`/api/invoices?sellerPublicKey=${VALID_G_KEY}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});
