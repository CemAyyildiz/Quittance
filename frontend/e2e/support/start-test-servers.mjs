import { createServer } from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import StellarSdk from '@stellar/stellar-sdk';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const supportDirectory = path.dirname(fileURLToPath(import.meta.url));
const backend = path.join(root, 'backend');
const horizonPort = Number(process.env.E2E_HORIZON_PORT || 38080);
const backendPort = Number(process.env.E2E_API_PORT || 38081);
const keyPath = path.join(supportDirectory, '.horizon-test-key.pem');
const certPath = path.join(supportDirectory, '.horizon-test-cert.pem');
const networkPassphrase = StellarSdk.Networks.TESTNET;
const accountSequences = new Map();
const sellerAccounts = new Set();
const transactions = new Map();
const payments = [];
let ledger = 100;

const cleanupCertificates = () => {
  for (const certificatePath of [keyPath, certPath]) {
    try {
      unlinkSync(certificatePath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
};

execFileSync('openssl', [
  'req',
  '-x509',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-keyout',
  keyPath,
  '-out',
  certPath,
  '-days',
  '1',
  '-subj',
  '/CN=127.0.0.1',
  '-addext',
  'subjectAltName=IP:127.0.0.1',
], { stdio: 'ignore' });

const sendJson = (res, status, data) => {
  res.writeHead(status, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': '*',
    'content-type': 'application/json',
  });
  res.end(JSON.stringify(data));
};

const assetInfo = (asset) => ({
  asset_type: asset.getAssetType(),
  ...(asset.getAssetType() === 'native'
    ? {}
    : { asset_code: asset.getCode(), asset_issuer: asset.getIssuer() }),
});

const accountResponse = (publicKey) => {
  const balances = [{ asset_type: 'native', balance: '1000.0000000' }];
  if (sellerAccounts.has(publicKey)) {
    balances.push({
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      balance: '1000.0000000',
    });
    balances.push({
      asset_type: 'credit_alphanum4',
      asset_code: 'USDT',
      asset_issuer: 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V',
      balance: '1000.0000000',
    });
  }

  return {
    account_id: publicKey,
    sequence: String(accountSequences.get(publicKey) ?? 0),
    subentry_count: 2,
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    flags: {
      auth_required: false,
      auth_revocable: false,
      auth_immutable: false,
      auth_clawback_enabled: false,
    },
    balances,
    signers: [{ key: publicKey, weight: 1, type: 'ed25519_public_key' }],
  };
};

const operationRecords = (transaction) =>
  transaction.operations
    .filter((operation) => operation.type !== 'changeTrust')
    .map((operation, index) => {
      const asset = operation.asset;
      const info = assetInfo(asset);
      return {
        id: `${transaction.hash}-${index}`,
        type: operation.type,
        transaction_successful: true,
        transaction_hash: transaction.hash,
        source_account: transaction.source,
        from: transaction.source,
        to: operation.destination,
        destination: operation.destination,
        amount: operation.amount,
        ...info,
        created_at: transaction.createdAt,
        ledger: transaction.ledger,
      };
    });

const transactionResponse = (transaction) => ({
  hash: transaction.hash,
  successful: true,
  ledger: transaction.ledger,
  ledger_sequence: transaction.ledger,
  created_at: transaction.createdAt,
  source_account: transaction.source,
  source_account_sequence: transaction.sequence,
  fee_charged: transaction.fee,
  memo_type: transaction.memoType,
  memo: transaction.memo,
  min_time: transaction.minTime,
  max_time: transaction.maxTime,
  preconditions: {
    timebounds: {
      min_time: transaction.minTime,
      max_time: transaction.maxTime,
    },
  },
  operation_count: transaction.operations.length,
});

const horizon = createServer({
  key: readFileSync(keyPath),
  cert: readFileSync(certPath),
}, async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': '*',
    });
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', `http://127.0.0.1:${horizonPort}`);
  const parts = url.pathname.split('/').filter(Boolean);

  // The backend probes Horizon's root document before allowing the payment
  // monitor to settle invoices. Keep this scripted root compatible with the
  // fields returned by Horizon's `/` endpoint.
  if (req.method === 'GET' && url.pathname === '/') {
    sendJson(res, 200, {
      network_passphrase: networkPassphrase,
      history_latest_ledger: ledger,
      history_latest_ledger_closed_at: new Date().toISOString(),
      core_latest_ledger: ledger,
      core_latest_ledger_closed_at: new Date().toISOString(),
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/__test/accounts') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { publicKey } = JSON.parse(body);
      StellarSdk.Keypair.fromPublicKey(publicKey);
      sellerAccounts.add(publicKey);
      sendJson(res, 201, { registered: true });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (req.method === 'GET' && parts[0] === 'accounts' && parts.length === 2) {
    sendJson(res, 200, accountResponse(decodeURIComponent(parts[1])));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fee_stats') {
    sendJson(res, 200, { last_ledger: String(ledger), last_ledger_base_fee: '100' });
    return;
  }
  if (req.method === 'GET' && parts[0] === 'ledgers') {
    sendJson(res, 200, {
      _embedded: { records: [{ sequence: ledger, closed_at: new Date().toISOString() }] },
    });
    return;
  }
  if (req.method === 'GET' && parts[0] === 'paths') {
    sendJson(res, 200, { _embedded: { records: [] } });
    return;
  }
  if (req.method === 'GET' && parts[0] === 'accounts' && parts[2] === 'payments') {
    if (req.headers.accept?.includes('text/event-stream')) {
      res.writeHead(200, {
        'access-control-allow-origin': '*',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'content-type': 'text/event-stream',
      });
      res.write(': scripted Horizon stream ready\n\n');
      req.on('close', () => res.end());
      return;
    }

    const publicKey = decodeURIComponent(parts[1]);
    sendJson(res, 200, {
      _embedded: {
        records: payments.filter((payment) => payment.to === publicKey).reverse(),
      },
    });
    return;
  }
  if (req.method === 'GET' && parts[0] === 'transactions' && parts.length === 2) {
    const transaction = transactions.get(parts[1]);
    if (!transaction) {
      sendJson(res, 404, { type: 'https://stellar.org/horizon-errors/not_found' });
      return;
    }
    sendJson(res, 200, transactionResponse(transaction));
    return;
  }
  if (
    req.method === 'GET' &&
    parts[0] === 'transactions' &&
    parts[2] === 'operations'
  ) {
    const transaction = transactions.get(parts[1]);
    if (!transaction) {
      sendJson(res, 404, { type: 'https://stellar.org/horizon-errors/not_found' });
      return;
    }
    sendJson(res, 200, { _embedded: { records: operationRecords(transaction) } });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/transactions') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const envelope = new URLSearchParams(body).get('tx');
      if (!envelope) throw new Error('Missing transaction envelope');
      const transaction = StellarSdk.TransactionBuilder.fromXDR(
        decodeURIComponent(envelope),
        networkPassphrase,
      );
      if (!(transaction instanceof StellarSdk.Transaction)) {
        throw new Error('Only regular transactions are accepted by the test network');
      }

      const sourceKey = StellarSdk.Keypair.fromPublicKey(transaction.source);
      const hasValidSignature = transaction.signatures.some((decoratedSignature) => {
        const signature =
          typeof decoratedSignature.signature === 'function'
            ? decoratedSignature.signature()
            : decoratedSignature.signature;
        return sourceKey.verify(transaction.hash(), signature);
      });
      if (!hasValidSignature) throw new Error('Transaction has no valid source signature');

      const expectedSequence = BigInt(accountSequences.get(transaction.source) ?? 0) + 1n;
      if (BigInt(transaction.sequence) !== expectedSequence) {
        throw new Error(`Invalid sequence: expected ${expectedSequence}`);
      }

      const createdAt = new Date().toISOString();
      const hash = transaction.hash().toString('hex');
      ledger += 1;
      accountSequences.set(transaction.source, expectedSequence);
      const memoType = transaction.memo.type;
      const memoValue = transaction.memo.value;
      const memo =
        memoType === 'text'
          ? typeof memoValue === 'string'
            ? memoValue
            : Buffer.from(memoValue).toString('utf8')
          : '';
      const stored = {
        hash,
        ledger,
        createdAt,
        source: transaction.source,
        sequence: transaction.sequence,
        fee: String(transaction.fee),
        memo,
        memoType,
        minTime: transaction.timeBounds?.minTime ?? '0',
        maxTime: transaction.timeBounds?.maxTime ?? '0',
        operations: transaction.operations,
      };
      transactions.set(hash, stored);
      payments.push(...operationRecords(stored));
      sendJson(res, 200, {
        hash,
        ledger,
        successful: true,
        source_account: transaction.source,
        fee_charged: String(transaction.fee),
      });
    } catch (error) {
      console.error(
        'Scripted Horizon rejected transaction:',
        error instanceof Error ? error.message : String(error),
      );
      sendJson(res, 400, {
        type: 'https://stellar.org/horizon-errors/transaction_failed',
        title: 'Transaction failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/__test/state') {
    sendJson(res, 200, {
      ledger,
      transactions: [...transactions.values()].map(({ hash, source, memo, memoType, operations }) => ({
        hash,
        source,
        memo,
        memoType,
        operationTypes: operations.map(({ type }) => type),
      })),
    });
    return;
  }

  sendJson(res, 404, { error: `No scripted Horizon route for ${req.method} ${url.pathname}` });
});

await new Promise((resolve, reject) => {
  horizon.once('error', reject);
  horizon.listen(horizonPort, '127.0.0.1', resolve);
});

// Runs the TypeScript source directly: `npm start` needs a compiled dist/.
const npxCommand = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const backendProcess = spawn(npxCommand, ['tsx', 'src/server-mvp.ts'], {
  cwd: backend,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    PORT: String(backendPort),
    FRONTEND_URL: 'http://127.0.0.1:38082',
    STELLAR_NETWORK: 'TESTNET',
    STELLAR_HORIZON_URL: `https://127.0.0.1:${horizonPort}`,
    SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    RATE_LIMIT_ENABLED: 'false',
    // Seller sign-in with throwaway per-process credentials. The backend
    // honours this only outside production.
    AUTH_ALLOW_TEST_CONFIG: '1',
    ...(process.env.NODE_ENV === 'production' ? { NODE_ENV: 'development' } : {}),
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
  },
});

const shutdown = () => {
  backendProcess.kill('SIGTERM');
  horizon.close();
  horizon.closeAllConnections();
  cleanupCertificates();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', cleanupCertificates);
backendProcess.on('exit', (code) => {
  horizon.close(() => {
    cleanupCertificates();
  });
  process.exit(code ?? 0);
});
