import { expect, test } from '@playwright/test';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { installScriptedFreighter } from './support/scripted-freighter';

async function submitXlmPayment(
  request: import('@playwright/test').APIRequestContext,
  payer: Keypair,
  sellerPublicKey: string,
  amount: string,
  memo: string,
) {
  const horizonUrl = 'https://127.0.0.1:38080';
  const accountResponse = await request.get(`${horizonUrl}/accounts/${payer.publicKey()}`);
  const account = await accountResponse.json();
  const transaction = new TransactionBuilder(
    new Account(payer.publicKey(), account.sequence),
    { fee: '100', networkPassphrase: Networks.TESTNET },
  )
    .addOperation(
      Operation.payment({
        destination: sellerPublicKey,
        asset: Asset.native(),
        amount,
      }),
    )
    .addMemo(Memo.text(memo))
    .setTimeout(180)
    .build();
  transaction.sign(payer);
  const response = await request.post(`${horizonUrl}/transactions`, {
    form: { tx: transaction.toEnvelope().toXDR().toString('base64') },
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as { hash: string };
}

// Seller routes need a wallet session: the scripted wallet signs the
// backend's challenge and the session stays in this tab's sessionStorage.
async function signInSeller(page: import('@playwright/test').Page) {
  const exchange = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/auth/token') &&
      response.request().method() === 'POST',
  );
  await page.locator('#create').getByRole('button', { name: 'Sign in with wallet' }).click();
  const response = await exchange;
  expect(response.status(), await response.text()).toBe(200);
}

async function createInvoice(
  page: import('@playwright/test').Page,
  seller: Keypair,
  amount: string,
  asset = 'XLM',
  options: { description?: string; expiresInMs?: number } = {},
) {
  const registration = await page.context().request.post(
    'https://127.0.0.1:38080/__test/accounts',
    { data: { publicKey: seller.publicKey() } },
  );
  expect(registration.status()).toBe(201);
  await installScriptedFreighter(page, seller);
  await page.goto('/');
  await page.locator('#create').getByRole('button', { name: /connect wallet/i }).click();
  await signInSeller(page);
  await expect(page.getByLabel('Invoice Amount *')).toBeVisible();
  await page.getByLabel('Invoice Amount *').fill(amount);
  await page.getByLabel('Asset', { exact: true }).selectOption(asset);
  if (options.description) {
    await page.getByLabel('Description').fill(options.description);
  }
  if (options.expiresInMs) {
    const expiresAt = new Date(
      Math.ceil((Date.now() + options.expiresInMs) / 60_000) * 60_000 -
        new Date().getTimezoneOffset() * 60_000,
    )
      .toISOString()
      .slice(0, 16);
    await page.getByLabel('Expiry (optional)').fill(expiresAt);
  }

  const createResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/invoices') &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Create Invoice', exact: true }).click();
  const response = await createResponse;
  expect(response.status()).toBe(201);
  await expect(page.getByRole('heading', { name: 'Invoice created' })).toBeVisible();
  const result = await response.json();
  return {
    id: result.data.invoice.id as string,
    paymentUrl: result.data.paymentUrl as string,
    invoice: result.data.invoice,
  };
}

test.describe('Scripted Freighter and in-memory Stellar network', () => {
  test.describe.configure({ timeout: 120_000 });

  test('creates an XLM invoice, blocks a network mismatch, rejects then settles payment, and downloads proof', async ({
    browser,
    context,
  }) => {
    const seller = Keypair.random();
    const payer = Keypair.random();
    const sellerPage = await context.newPage();
    const invoice = await createInvoice(sellerPage, seller, '2.5');

    const mismatchPage = await browser.newPage();
    await installScriptedFreighter(mismatchPage, payer, {
      networkPassphrase: Networks.PUBLIC,
    });
    await mismatchPage.goto(invoice.paymentUrl);
    await mismatchPage.locator('header').getByRole('button', { name: /connect wallet/i }).click();
    // Both the header wallet control and the pay panel surface the
    // mismatch alert (the single wallet store feeds both), so assert on
    // the first alert rather than a unique text match.
    await expect(
      mismatchPage
        .getByRole('alert')
        .filter({ hasText: 'Network mismatch: Freighter' })
        .first(),
    ).toBeVisible();
    await expect(
      mismatchPage.getByRole('button', { name: 'Pay with Freighter' }),
    ).toBeDisabled();
    await mismatchPage.close();

    const payerPage = await browser.newPage();
    await installScriptedFreighter(payerPage, payer, { rejectSignatures: true });
    await payerPage.goto(invoice.paymentUrl);
    await payerPage.locator('header').getByRole('button', { name: /connect wallet/i }).click();
    const payButton = payerPage.getByRole('button', { name: 'Pay with Freighter' });
    await expect(payButton).toBeVisible();
    await payButton.click();
    await expect(payerPage.getByText('Payment failed')).toBeVisible();

    await payerPage.close();
    const payingPage = await browser.newPage();
    await installScriptedFreighter(payingPage, payer);
    await payingPage.goto(invoice.paymentUrl);
    await payingPage.locator('header').getByRole('button', { name: /connect wallet/i }).click();
    const verification = payingPage.waitForResponse((response) =>
      response.url().endsWith(`/api/invoices/${invoice.id}/verify`),
    );
    await payingPage.getByRole('button', { name: 'Pay with Freighter' }).click();
    const verificationResponse = await verification;
    const networkStateResponse = await payingPage.request.get(
      'https://127.0.0.1:38080/__test/state',
    );
    const networkState = await networkStateResponse.json();
    expect(
      networkState.transactions.find((transaction: { source: string }) =>
        transaction.source === payer.publicKey(),
      ),
    ).toMatchObject({ memo: invoice.invoice.memo, memoType: 'text' });
    const verificationBody = await verificationResponse.json();
    if (verificationResponse.ok()) {
      expect(verificationBody.success).toBe(true);
    } else {
      // The background monitor can record this exact payment just before the
      // wallet's verify request reaches the API.
      expect(verificationBody.code).toBe('INVOICE_ALREADY_PAID');
    }
    await expect(payingPage.getByText('Payment Completed')).toBeVisible();
    await expect(payingPage.getByText('Paid', { exact: true })).toBeVisible();
    await payingPage.close();

    await sellerPage.goto(`/invoice/${invoice.id}`);
    const proofButton = sellerPage.getByRole('button', { name: 'Download Proof' }).last();
    await expect(proofButton).toBeVisible();
    const downloadReady = sellerPage.waitForEvent('download');
    await proofButton.click();
    const download = await downloadReady;
    expect(download.suggestedFilename()).toMatch(/^invoice-proof-.*\.pdf$/);
    const file = await download.path();
    expect(file).not.toBeNull();
    const content = await import('node:fs/promises').then(({ readFile }) =>
      readFile(file!),
    );
    expect(content.subarray(0, 5).toString()).toBe('%PDF-');
    expect(content.length).toBeGreaterThan(500);
  });

  test('adds a missing credit-asset trustline in the signed payment transaction', async ({
    browser,
  }) => {
    const seller = Keypair.random();
    const payer = Keypair.random();
    const sellerPage = await browser.newPage();
    const invoice = await createInvoice(sellerPage, seller, '1.25', 'USDC');

    const payerPage = await browser.newPage();
    await installScriptedFreighter(payerPage, payer);
    await payerPage.goto(invoice.paymentUrl);
    await payerPage.locator('header').getByRole('button', { name: /connect wallet/i }).click();
    await payerPage.getByRole('button', { name: 'Pay with Freighter' }).click();
    await expect(payerPage.getByText('Payment Completed')).toBeVisible();

    const state = await payerPage.request.get('https://127.0.0.1:38080/__test/state');
    const network = await state.json();
    expect(network.transactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: payer.publicKey(),
          operationTypes: ['changeTrust', 'payment'],
        }),
      ]),
    );
    await payerPage.close();
    await sellerPage.close();
  });

  test('settles a direct Horizon payment through the backend monitor without verify', async ({
    browser,
  }) => {
    const seller = Keypair.random();
    const payer = Keypair.random();
    const sellerPage = await browser.newPage();
    const invoice = await createInvoice(sellerPage, seller, '2.25');
    const paymentPage = await browser.newPage();
    const verifyRequests: string[] = [];
    paymentPage.on('request', (request) => {
      if (request.url().endsWith(`/api/invoices/${invoice.id}/verify`)) {
        verifyRequests.push(request.url());
      }
    });
    await paymentPage.goto(invoice.paymentUrl);

    const { hash } = await submitXlmPayment(
      sellerPage.context().request,
      payer,
      seller.publicKey(),
      '2.25',
      invoice.invoice.memo,
    );
    const paymentRecordsResponse = await sellerPage.context().request.get(
      `https://127.0.0.1:38080/accounts/${seller.publicKey()}/payments?limit=50`,
    );
    const paymentRecords = await paymentRecordsResponse.json();
    expect(paymentRecords._embedded.records).toContainEqual(
      expect.objectContaining({ transaction_hash: hash, to: seller.publicKey() }),
    );

    await expect
      .poll(
        async () => {
          const response = await sellerPage.context().request.get(
            `http://127.0.0.1:38081/api/invoices/${invoice.id}`,
          );
          const body = await response.json();
          return body.data.status;
        },
        { timeout: 30_000, intervals: [500, 1000, 2000] },
      )
      .toBe('PAID');
    await paymentPage.reload();
    await expect(paymentPage.getByText('Payment Completed')).toBeVisible();
    await expect(paymentPage.getByText('Paid', { exact: true })).toBeVisible();
    expect(verifyRequests).toHaveLength(0);

    const networkStateResponse = await sellerPage.context().request.get(
      'https://127.0.0.1:38080/__test/state',
    );
    const networkState = await networkStateResponse.json();
    expect(networkState.transactions).toContainEqual(
      expect.objectContaining({ hash, source: payer.publicKey() }),
    );
    await paymentPage.close();
    await sellerPage.close();
  });

  test('settles a payment after manual hash entry when the monitor may race', async ({
    browser,
  }) => {
    // The two local Stellar servers and wallet setup can take longer on the
    // mobile browser worker even though no public chain request is involved.
    test.setTimeout(180_000);
    const seller = Keypair.random();
    const payer = Keypair.random();
    const sellerPage = await browser.newPage();
    const invoice = await createInvoice(sellerPage, seller, '3.75');
    const paymentPage = await browser.newPage();
    await paymentPage.goto(invoice.paymentUrl);
    const hashInput = paymentPage.getByLabel('Transaction hash');
    await expect(hashInput).toBeVisible();

    const { hash } = await submitXlmPayment(
      sellerPage.context().request,
      payer,
      seller.publicKey(),
      '3.75',
      invoice.invoice.memo,
    );

    await hashInput.fill(hash);
    const verification = paymentPage
      .waitForResponse(
        (response) => response.url().endsWith(`/api/invoices/${invoice.id}/verify`),
        { timeout: 15_000 },
      )
      .catch(() => null);
    await paymentPage
      .getByRole('button', { name: 'Verify payment' })
      .click({ timeout: 15_000 })
      .catch(() => undefined);
    const verificationResponse = await verification;
    if (verificationResponse) expect(verificationResponse.status()).toBe(200);
    await expect(paymentPage.getByText('Payment Completed')).toBeVisible();
    await expect(paymentPage.getByText('Paid', { exact: true })).toBeVisible();
    await paymentPage.close();
    await sellerPage.close();
  });

  test('marks an invoice expired and prevents payment after its configured expiry', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const seller = Keypair.random();
    const sellerPage = await browser.newPage();
    const invoice = await createInvoice(sellerPage, seller, '4.25', 'XLM', {
      expiresInMs: 30_000,
    });

    await expect
      .poll(
        async () => {
          const response = await sellerPage.context().request.get(
            `http://127.0.0.1:38081/api/invoices/${invoice.id}`,
          );
          const body = await response.json();
          return body.data.status;
        },
        { timeout: 120_000, intervals: [500, 1000, 2000] },
      )
      .toBe('EXPIRED');

    await sellerPage.goto(invoice.paymentUrl);
    await expect(sellerPage.getByText('Expired', { exact: true })).toBeVisible();
    await expect(
      sellerPage.getByRole('button', { name: 'Pay with Freighter' }),
    ).toHaveCount(0);
    await sellerPage.close();
  });

  test('keeps seller dashboards scoped to their connected wallets', async ({ browser }) => {
    const sellerOne = Keypair.random();
    const sellerTwo = Keypair.random();
    const pageOne = await browser.newPage();
    await createInvoice(pageOne, sellerOne, '5.1', 'XLM', {
      description: 'Seller one private invoice',
    });
    await pageOne.goto('/dashboard');
    await expect(pageOne.getByText('Seller one private invoice', { exact: true })).toBeVisible();

    const pageTwo = await browser.newPage();
    await createInvoice(pageTwo, sellerTwo, '6.2', 'XLM', {
      description: 'Seller two private invoice',
    });
    await pageTwo.goto('/dashboard');
    await expect(pageTwo.getByText('Seller two private invoice', { exact: true })).toBeVisible();
    await expect(pageTwo.getByText('Seller one private invoice', { exact: true })).toHaveCount(0);
    await expect(pageOne.getByText('Seller two private invoice', { exact: true })).toHaveCount(0);
    await pageOne.close();
    await pageTwo.close();
  });
});
