'use strict';

const { Contract, Keypair, rpc } = require('../../backend/node_modules/@stellar/stellar-sdk');

async function main() {
  const [action, url, id] = process.argv.slice(2);
  if (action === 'account') {
    console.log(Keypair.fromSecret(process.env.STELLAR_ACCOUNT).publicKey());
    return;
  }
  if (action !== 'ledger') throw new Error('Unknown RPC command');
  const parsed = new URL(url);
  const allowHttp = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  const server = new rpc.Server(url, { allowHttp });
  const result = await server.getLedgerEntries(new Contract(id).getFootprint());
  const ledger = result.entries[0]?.lastModifiedLedgerSeq;
  if (!Number.isSafeInteger(ledger) || ledger < 1) throw new Error('Contract instance ledger unavailable');
  console.log(ledger);
}

main().catch(() => {
  console.error('Unable to resolve the deployer or contract ledger');
  process.exitCode = 1;
});
