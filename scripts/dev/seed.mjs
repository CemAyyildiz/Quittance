import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

const require = createRequire(new URL("../../backend/package.json", import.meta.url));
const { Asset, BASE_FEE, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder } =
  require("@stellar/stellar-sdk");

const horizonUrl = process.env.QUITTANCE_SEED_HORIZON || "http://stellar:8000";
const apiUrl = process.env.QUITTANCE_SEED_API || "http://localhost:3001/api";
const smoke = process.argv.includes("--smoke");
const printKeys = process.argv.includes("--print-keys") && process.stdout.isTTY;
const targets = [horizonUrl, apiUrl].map((value) => new URL(value));
if (targets.some(({ protocol, hostname }) => protocol !== "http:" ||
    !["stellar", "localhost", "127.0.0.1", "[::1]"].includes(hostname))) {
  throw new Error("Seed endpoints must use the local compose network or loopback");
}

const horizon = new Horizon.Server(horizonUrl, { allowHttp: true });
const root = await fetch(horizonUrl, { signal: AbortSignal.timeout(10_000) }).then((response) => response.json());
if (root.network_passphrase !== Networks.STANDALONE) throw new Error("Seed requires a standalone Stellar network");

async function funded() {
  const key = Keypair.random();
  const url = new URL("/friendbot", horizonUrl);
  url.searchParams.set("addr", key.publicKey());
  const response = await fetch(url, { signal: AbortSignal.timeout(25_000) });
  if (!response.ok) throw new Error(`Local Friendbot returned ${response.status}`);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await horizon.loadAccount(key.publicKey());
      return key;
    } catch (error) {
      if (error.response?.status !== 404 || attempt === 19) throw error;
      await wait(500);
    }
  }
}

async function submit(key, operation, memo) {
  const account = await horizon.loadAccount(key.publicKey());
  const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.STANDALONE })
    .addOperation(operation).setTimeout(60);
  if (memo) builder.addMemo(Memo.text(memo));
  const tx = builder.build();
  tx.sign(key);
  const result = await horizon.submitTransaction(tx);
  return result.hash;
}

let sellerToken;

async function api(path, body) {
  const headers = {
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...(sellerToken ? { Authorization: `Bearer ${sellerToken}` } : {}),
  };
  const response = await fetch(apiUrl + path, {
    signal: AbortSignal.timeout(25_000),
    headers,
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const error = new Error(`${path}: HTTP ${response.status} ${data.code ?? data.error ?? ""}`);
    error.code = data.code;
    throw error;
  }
  return data.data?.invoice ?? data.data ?? data;
}

const seller = await funded();
const payer = await funded();
const issuer = await funded();
const asset = new Asset("QDTEST", issuer.publicKey());
const sellerPublicKey = seller.publicKey();

// Sign in as the seller with the wallet challenge (/api/auth), as the
// dashboard does; seller routes require the resulting session token.
{
  const challenge = await api(`/auth/challenge?account=${sellerPublicKey}`);
  const tx = TransactionBuilder.fromXDR(challenge.transaction, challenge.network_passphrase);
  tx.sign(seller);
  const session = await api("/auth/token", { transaction: tx.toXDR() });
  sellerToken = session.token;
}

for (const key of [seller, payer]) {
  await submit(key, Operation.changeTrust({ asset, limit: "10000" }));
}
await submit(issuer, Operation.payment({ destination: payer.publicKey(), asset, amount: "1000" }));

const batch = randomBytes(5).toString("hex");
const create = (scenario, options) => api("/invoices", {
  sellerPublicKey, amount: 10, assetCode: asset.code, assetIssuer: asset.issuer,
  memo: `dev-${batch}-${scenario}`, description: `Development scenario ${scenario}`, ...options,
});
const payment = (invoice, amount = "10") => submit(payer,
  Operation.payment({ destination: sellerPublicKey, asset, amount }), invoice.memo);
const markPaid = async (invoice) => {
  const txHash = await payment(invoice);
  try {
    await api(`/invoices/${invoice.id}/verify`, { txHash });
  } catch (error) {
    if (error?.code !== "INVOICE_ALREADY_PAID") throw error;
    const settled = await api(`/invoices/${invoice.id}`);
    if (settled.paymentTxHash !== txHash) throw error;
  }
  return invoice;
};
const show = async (label, invoice, expected) => {
  const result = await api(`/invoices/${invoice.id}`);
  if (result.status !== expected) throw new Error(`${label}: expected ${expected}, got ${result.status}`);
  console.log(`${label}: ${result.id} (${result.status})`);
};

await show("paid", await markPaid(await create("paid")), "PAID");
if (!smoke) {
  await show("pending", await create("pending"), "PENDING");
  const expiresAt = new Date(Date.now() + 15_000);
  const expired = await create("expired", { expiresAt: expiresAt.toISOString() });
  const cancelled = await create("cancelled");
  await api(`/invoices/${cancelled.id}/cancel`, {});
  await show("cancelled", cancelled, "CANCELLED");
  const uncollectible = await create("uncollectible");
  await api(`/invoices/${uncollectible.id}/uncollectible`, {});
  await show("uncollectible", uncollectible, "UNCOLLECTIBLE");

  const partial = await create("partial");
  const partialHash = await payment(partial, "4");
  await api(`/invoices/${partial.id}/partial-payment`, { txHash: partialHash });
  await show("partial payment", partial, "PENDING");

  const refunded = await markPaid(await create("refunded"));
  // A refund carries the invoice's refund reference as its memo and names
  // the payment it reverses.
  const settled = await api(`/invoices/${refunded.id}`);
  const refundTxHash = await submit(seller,
    Operation.payment({ destination: payer.publicKey(), asset, amount: "10" }), settled.refundReference);
  await api(`/invoices/${refunded.id}/refund`, {
    refundTxHash, paymentTxHash: settled.paymentTxHash, refundAmount: "10",
  });
  await show("refunded", refunded, "REFUNDED");
  await wait(Math.max(0, expiresAt.getTime() - Date.now() + 1_000));
  await show("expired", expired, "EXPIRED");
}
for (const [label, key] of Object.entries({ seller, payer, issuer })) {
  console.log(`${label} address: ${key.publicKey()}`);
  if (printKeys) console.log(`${label} local seed: ${key.secret()}`);
}
