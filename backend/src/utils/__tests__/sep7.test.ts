import { describe, expect, it } from 'vitest';
import * as Stellar from '@stellar/stellar-sdk';
import {
  SEP7_SIGNATURE_PREFIX,
  buildSep7InvoiceRequests,
  buildSep7PaymentTransactionXdr,
  buildSep7PayUri,
  buildSep7TxUri,
  buildSignedSep7PayUri,
  buildSignedSep7TxUri,
  normalizeOriginDomain,
  parseSep7Uri,
  sep7SigningPayload,
  signSep7Uri,
  stripSep7Signature,
  verifySep7UriSignature,
} from '../sep7';

const SECRET = 'SBPOVRVKTTV7W3IOX2FJPSMPCJ5L2WU2YKTP3HCLYPXNI5MDIGREVNYC';
const PUBLIC = 'GD7ACHBPHSC5OJMJZZBXA7Z5IAUFTH6E6XVLNBPASDQYJ7LO5UIYBDQW';
const DEST = Stellar.Keypair.random().publicKey();
const ISSUER = Stellar.Keypair.random().publicKey();
const MUXED = Stellar.encodeMuxedAccountToAddress(Stellar.encodeMuxedAccount(DEST, '42'), true);
const NETWORK = Stellar.Networks.TESTNET;

describe('SEP-7 signature payload', () => {
  it('uses the SEP-7 reference payload construction', () => {
    const uri =
      'web+stellar:pay?destination=GCALNQQBXAPZ2WIRSDDBMSTAKCUH5SG6U76YBFLQLIXJTF7FE5AX7AOO&amount=120.1234567&memo=skdjfasf&msg=pay%20me%20with%20lumens&origin_domain=someDomain.com';
    const payload = sep7SigningPayload(uri);
    const expected = Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4]),
      Buffer.from(`${SEP7_SIGNATURE_PREFIX}${uri}`, 'utf8'),
    ]);
    expect(payload.equals(expected)).toBe(true);
    expect(payload.length).toBe(36 + Buffer.byteLength(`${SEP7_SIGNATURE_PREFIX}${uri}`));
  });

  it('signs the SEP-7 example with the documented signing key', () => {
    const uri =
      'web+stellar:pay?destination=GCALNQQBXAPZ2WIRSDDBMSTAKCUH5SG6U76YBFLQLIXJTF7FE5AX7AOO&amount=120.1234567&memo=skdjfasf&msg=pay%20me%20with%20lumens&origin_domain=someDomain.com';
    const signed = signSep7Uri(uri, SECRET);
    expect(signed).toBe(
      `${uri}&signature=JTlGMGzxUv90P2SWxUY9xo%2BLlbXaDloend6gkpyylY8X4bUNf6%2F9mFTMJs7JKqSDPRtejlK1kQvrsJfRZSJeAQ%3D%3D`,
    );
    expect(verifySep7UriSignature(signed, PUBLIC)).toBe(true);
    expect(verifySep7UriSignature(`${signed}x`, PUBLIC)).toBe(false);
    expect(verifySep7UriSignature(uri, PUBLIC)).toBe(false);
  });

  it('signs percent-encoded memo text in its encoded form', () => {
    const unsigned = buildSep7PayUri({
      destination: DEST,
      amount: '1',
      memo: 'thanks & coffee',
      originDomain: 'app.example.com',
    });
    expect(unsigned).toContain('memo=thanks%20%26%20coffee');
    const signed = signSep7Uri(unsigned, SECRET);
    const publicKey = Stellar.Keypair.fromSecret(SECRET).publicKey();
    expect(verifySep7UriSignature(signed, publicKey)).toBe(true);
    // A URI whose signed portion carries decoded memo text cannot reuse the
    // signature computed over the percent-encoded form.
    const decoded = signed.replace('memo=thanks%20%26%20coffee', 'memo=thanks & coffee');
    expect(verifySep7UriSignature(decoded, publicKey)).toBe(false);
  });
});

describe('SEP-7 parameter encoding', () => {
  it('round-trips muxed destination, issuer and encoded memo parameters', () => {
    const uri = buildSep7PayUri({
      destination: MUXED,
      amount: '42.5',
      assetCode: 'USDC',
      assetIssuer: ISSUER,
      memo: 'order #123',
    });
    expect(uri).toContain(`destination=${MUXED}`);
    expect(uri).toContain(`asset_code=USDC&asset_issuer=${ISSUER}`);
    expect(uri).toContain('memo=order%20%23123&memo_type=MEMO_TEXT');
    const parsed = parseSep7Uri(uri);
    expect(parsed.operation).toBe('pay');
    expect(parsed.params).toMatchObject({
      destination: MUXED,
      amount: '42.5',
      asset_code: 'USDC',
      asset_issuer: ISSUER,
      memo: 'order #123',
      memo_type: 'MEMO_TEXT',
    });
    expect(parsed.unsignedUri).toBe(uri);
  });

  it('encodes callback and xdr transaction parameters once', () => {
    const txUri = buildSep7TxUri({
      xdr: 'AAAA+AB/yz==',
      callback: 'url:https://api.example.com/api/sep7/callback/inv_1',
      replace: 'sourceAccount:SRC,seqNum:SEQ;SRC:source,SEQ:sequence',
      originDomain: 'preview.example.com',
    });
    expect(txUri).toContain('xdr=AAAA%2BAB%2Fyz%3D%3D');
    expect(txUri).toContain('callback=url%3Ahttps%3A%2F%2Fapi.example.com%2Fapi%2Fsep7%2Fcallback%2Finv_1');
    const parsed = parseSep7Uri(txUri);
    expect(parsed.params.xdr).toBe('AAAA+AB/yz==');
    expect(parsed.params.callback).toBe('url:https://api.example.com/api/sep7/callback/inv_1');
    expect(parsed.params.origin_domain).toBe('preview.example.com');
  });

  it('strips only the trailing signature parameter', () => {
    const signed = signSep7Uri('web+stellar:pay?destination=G&amount=1', SECRET);
    expect(stripSep7Signature(signed)).toBe('web+stellar:pay?destination=G&amount=1');
    expect(stripSep7Signature('web+stellar:pay?destination=G&amount=1')).toBe(
      'web+stellar:pay?destination=G&amount=1',
    );
  });
});

describe('SEP-7 signing configuration', () => {
  it('skips origin_domain and signature when the key or domain is missing', () => {
    const params = { destination: DEST, amount: '10', memo: 'INV-1' };
    const unsigned = buildSep7PayUri(params);
    expect(buildSignedSep7PayUri(params, { originDomain: 'app.example.com' })).toBe(unsigned);
    expect(buildSignedSep7PayUri(params, { signingSecret: SECRET })).toBe(unsigned);
    expect(buildSignedSep7PayUri(params, {})).toBe(unsigned);
  });

  it('adds origin_domain and a verifiable signature when both are configured', () => {
    const publicKey = Stellar.Keypair.fromSecret(SECRET).publicKey();
    const signed = buildSignedSep7PayUri(
      { destination: DEST, amount: '10', memo: 'INV 1' },
      { signingSecret: SECRET, originDomain: 'https://app.example.com/pay' },
    );
    expect(signed).toContain('origin_domain=app.example.com');
    expect(signed).toContain('&signature=');
    expect(signed.endsWith('&signature=' + signed.split('&signature=')[1])).toBe(true);
    expect(verifySep7UriSignature(signed, publicKey)).toBe(true);

    const txSigned = buildSignedSep7TxUri(
      { xdr: 'AAAAAAAA', callback: 'url:https://api.example.com/cb' },
      { signingSecret: SECRET, originDomain: 'app.example.com' },
    );
    expect(txSigned).toContain('origin_domain=app.example.com&signature=');
    expect(verifySep7UriSignature(txSigned, publicKey)).toBe(true);
  });

  it('normalizes a preview or production origin from its URL', () => {
    expect(normalizeOriginDomain('https://preview-123.vercel.app/pay')).toBe('preview-123.vercel.app');
    expect(normalizeOriginDomain('APP.Example.COM')).toBe('app.example.com');
    expect(normalizeOriginDomain('https://app.example.com:8443')).toBe('app.example.com');
    expect(normalizeOriginDomain('')).toBeUndefined();
  });
});

describe('SEP-7 transaction request', () => {
  it('builds a placeholder payment transaction with memo and invoice expiry', () => {
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const xdr = buildSep7PaymentTransactionXdr({
      destination: DEST,
      amount: '1.5',
      memo: 'INV-ABC',
      maxTime: expiry,
      networkPassphrase: NETWORK,
    });
    const tx = Stellar.TransactionBuilder.fromXDR(xdr, NETWORK) as Stellar.Transaction;
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0].type).toBe('payment');
    expect(Number(tx.timeBounds?.maxTime)).toBe(expiry);
    expect(tx.memo.type).toBe('text');
    expect(tx.source).toBe('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');
  });

  it('builds a signed tx URI with callback and replace placeholders', () => {
    const publicKey = Stellar.Keypair.fromSecret(SECRET).publicKey();
    const requests = buildSep7InvoiceRequests({
      invoiceId: 'inv_1',
      destination: MUXED,
      amount: '2',
      assetCode: 'USDC',
      assetIssuer: ISSUER,
      memo: 'INV-1',
      expiresAt: new Date(Date.now() + 3600_000),
      apiPublicUrl: 'https://api.example.com/',
      networkPassphrase: NETWORK,
      network: 'TESTNET',
      signing: { signingSecret: SECRET, originDomain: 'app.example.com' },
    });
    expect(requests.stellarPaymentUri).toContain(`destination=${MUXED}`);
    expect(requests.stellarPaymentUri).toContain('origin_domain=app.example.com');
    expect(verifySep7UriSignature(requests.stellarPaymentUri, publicKey)).toBe(true);

    const parsed = parseSep7Uri(requests.stellarTxUri!);
    expect(parsed.operation).toBe('tx');
    expect(parsed.params.callback).toBe('url:https://api.example.com/api/sep7/callback/inv_1');
    expect(parsed.params.replace).toContain('sourceAccount:SRC,seqNum:SEQ');
    expect(parsed.params.network_passphrase).toBe(NETWORK);
    expect(parsed.params.origin_domain).toBe('app.example.com');
    expect(verifySep7UriSignature(requests.stellarTxUri!, publicKey)).toBe(true);
    const tx = Stellar.TransactionBuilder.fromXDR(parsed.params.xdr, NETWORK) as Stellar.Transaction;
    expect(tx.operations[0].type).toBe('payment');
  });
});
