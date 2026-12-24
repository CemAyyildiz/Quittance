import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../src/server-mvp';
import storage from '../src/storage/memory-storage';
import { sellerAuthorization } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const CLIENT_EMAIL = 'secret-client@example.com';

function captureLogs() {
  const lines: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return {
    text: () => lines.join(''),
    restore: () => {
      stdout.mockRestore();
      stderr.mockRestore();
    },
  };
}

function jsonLogLines(text: string) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  storage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MVP logs omit customer email', () => {
  it('creates an invoice without writing customerEmail, while still storing it', async () => {
    const logs = captureLogs();
    const response = await request(app)
      .post('/api/invoices')
      .set('Authorization', sellerAuthorization(SELLER))
      .set('x-request-id', 'req-create-1')
      .send({
        amount: 3.5,
        sellerPublicKey: SELLER,
        customerEmail: CLIENT_EMAIL,
      });
    const captured = logs.text();
    logs.restore();

    expect(response.status).toBe(201);
    const invoiceId = response.body.data.invoice.id as string;
    expect(storage.getInvoiceById(invoiceId)?.customerEmail).toBe(CLIENT_EMAIL);
    expect(captured).not.toContain(CLIENT_EMAIL);
    expect(captured).not.toContain('customerEmail');
    expect(captured).toContain(invoiceId);
    expect(captured).toContain('req-create-1');
  });

  it('keeps the create log shape when the invoice has no email', async () => {
    const withEmailLogs = captureLogs();
    const withEmail = await request(app).post('/api/invoices').set('Authorization', sellerAuthorization(SELLER)).send({
      amount: 3.5,
      sellerPublicKey: SELLER,
      memo: 'EMAIL-YES',
      customerEmail: CLIENT_EMAIL,
    });
    const withEmailText = withEmailLogs.text();
    withEmailLogs.restore();

    const withoutEmailLogs = captureLogs();
    const withoutEmail = await request(app).post('/api/invoices').set('Authorization', sellerAuthorization(SELLER)).send({
      amount: 3.5,
      sellerPublicKey: SELLER,
      memo: 'EMAIL-NO',
    });
    const withoutEmailText = withoutEmailLogs.text();
    withoutEmailLogs.restore();

    const createdWith = jsonLogLines(withEmailText).find((line) => line.message === 'Invoice created');
    const createdWithout = jsonLogLines(withoutEmailText).find((line) => line.message === 'Invoice created');

    expect(withEmail.status).toBe(201);
    expect(withoutEmail.status).toBe(201);
    expect(createdWith).toBeTruthy();
    expect(createdWithout).toBeTruthy();
    expect(Object.keys(createdWith!).sort()).toEqual(Object.keys(createdWithout!).sort());
    expect(withEmailText).not.toContain(CLIENT_EMAIL);
  });

  it('does not write the customer email on create or verify failures', async () => {
    const createLogs = captureLogs();
    const failedCreate = await request(app)
      .post('/api/invoices')
      .set('Authorization', sellerAuthorization(SELLER))
      .set('x-request-id', 'req-create-fail')
      .send({
        amount: -1,
        sellerPublicKey: SELLER,
        customerEmail: CLIENT_EMAIL,
      });
    const createText = createLogs.text();
    createLogs.restore();

    expect(failedCreate.status).toBe(400);
    expect(createText).not.toContain(CLIENT_EMAIL);
    expect(createText).toContain('req-create-fail');

    const invoice = storage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 2,
      assetCode: 'XLM',
      memo: 'VERIFY-EMAIL',
      customerEmail: CLIENT_EMAIL,
    });

    const verifyLogs = captureLogs();
    const failedVerify = await request(app)
      .post(`/api/invoices/${invoice.id}/verify`)
      .set('x-request-id', 'req-verify-fail')
      .send({ txHash: 'not-a-hash' });
    const verifyText = verifyLogs.text();
    verifyLogs.restore();

    expect(failedVerify.status).toBe(400);
    expect(verifyText).not.toContain(CLIENT_EMAIL);
    expect(storage.getInvoiceById(invoice.id)?.customerEmail).toBe(CLIENT_EMAIL);
  });
});
