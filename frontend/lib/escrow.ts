import * as StellarSdk from '@stellar/stellar-sdk';
import { getUserPublicKey, loadAccount, NETWORK_PASSPHRASE, signWalletTransaction } from './stellar';
import { configuredInvoiceKey } from './invoiceKey';
import { amountToStroops } from './formatStroops';

const DEFAULT_RPC_URLS = {
  TESTNET: 'https://soroban-testnet.stellar.org',
  PUBLIC: 'https://soroban-rpc.mainnet.stellar.gateway.fm',
};

/** Default escrow hold period used when the invoice does not set one. */
export const DEFAULT_ESCROW_HOLD_SECS = 7 * 24 * 60 * 60;

export type EscrowMethod = 'create' | 'fund' | 'release' | 'refund';

export interface EscrowInvoice {
  id: string;
  settlement?: 'classic' | 'escrow';
  escrowContractId?: string;
  escrowContractAddress?: string;
  contractId?: string;
  tokenContractAddress?: string;
  tokenContractId?: string;
  escrowInvoiceKey?: string;
  invoiceKey?: string;
  amount: number | string;
  assetCode: string;
  assetIssuer?: string;
  expiresAt?: string | Date;
  holdSecs?: number;
  releaseAfter?: number;
  escrowCreateTxHash?: string;
  fundingTxHash?: string;
  releaseTxHash?: string;
}

export interface EscrowSimulation {
  transaction: StellarSdk.Transaction;
  result: any;
  resourceFee: string;
  inclusionFee: string;
  totalFee: string;
  minResourceFee: string;
  tokenAmount: string;
}

export interface EscrowCallResult {
  hash: string;
  resourceFee: string;
  inclusionFee: string;
  totalFee: string;
  tokenAmount: string;
  refreshed?: boolean;
}

export interface EscrowRpc {
  simulateTransaction: (_transaction: any) => Promise<any>;
  sendTransaction: (_transaction: any) => Promise<any>;
  getTransaction: (_hash: string) => Promise<any>;
}

export interface EscrowDeps {
  rpc?: EscrowRpc;
  /** Defaults to `rpc.assembleTransaction`; injectable for tests. */
  assemble?: (_transaction: StellarSdk.Transaction, _simulation: any) => any;
  signTransaction?: typeof signWalletTransaction;
  loadAccount?: (_publicKey: string) => Promise<any>;
  getUserPublicKey?: () => Promise<string | null>;
  networkPassphrase?: string;
  baseFee?: string;
  sleep?: (_ms: number) => Promise<void>;
}

function configuredNetwork(): 'TESTNET' | 'PUBLIC' {
  return (process.env.NEXT_PUBLIC_STELLAR_NETWORK || 'TESTNET').trim().toUpperCase() === 'PUBLIC'
    ? 'PUBLIC'
    : 'TESTNET';
}

export function getEscrowRpcServer(): EscrowRpc {
  const url = process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || DEFAULT_RPC_URLS[configuredNetwork()];
  return new StellarSdk.rpc.Server(url, { allowHttp: url.startsWith('http://') }) as unknown as EscrowRpc;
}

/** Raised when an invoice or a simulation does not match this site's escrow configuration. */
export class EscrowAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EscrowAuthorizationError';
  }
}

function sameContract(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

/**
 * The escrow contract comes only from this site's configuration. An address
 * carried by the invoice is never used: an invoice that names a different
 * contract is refused.
 */
export function escrowContractId(invoice?: EscrowInvoice): string {
  const configured = process.env.NEXT_PUBLIC_ESCROW_CONTRACT_ID?.trim();
  if (!configured) throw new Error('Escrow contract is not configured');
  const claimed = invoice?.escrowContractId || invoice?.escrowContractAddress || invoice?.contractId;
  if (claimed && !sameContract(claimed, configured)) {
    throw new EscrowAuthorizationError(
      'This invoice names an escrow contract this site does not use.',
    );
  }
  return configured;
}

/**
 * The token contract for the invoice asset comes only from this site's
 * configuration (`NEXT_PUBLIC_ESCROW_TOKEN_CONTRACTS`, a JSON map by asset
 * code). An invoice that names a different token contract is refused.
 */
export function escrowTokenAddress(invoice: EscrowInvoice): string {
  const envMap = process.env.NEXT_PUBLIC_ESCROW_TOKEN_CONTRACTS;
  let configured: string | undefined;
  if (envMap) {
    try {
      const parsed = JSON.parse(envMap);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const wanted = (invoice.assetCode || '').trim().toUpperCase();
        for (const [code, value] of Object.entries(parsed)) {
          if (code.trim().toUpperCase() === wanted && typeof value === 'string' && value.trim()) {
            configured = value.trim();
          }
        }
      }
    } catch {
      configured = undefined;
    }
  }
  if (!configured) throw new Error('Escrow token contract is not configured for this asset');
  const claimed = invoice.tokenContractAddress || invoice.tokenContractId;
  if (claimed && !sameContract(claimed, configured)) {
    throw new EscrowAuthorizationError(
      'This invoice names a token contract this site does not use for this asset.',
    );
  }
  return configured;
}

export function escrowInvoiceKey(invoice: EscrowInvoice): string {
  const key =
    invoice.escrowInvoiceKey ||
    invoice.invoiceKey ||
    (invoice.id ? configuredInvoiceKey(invoice.id) : undefined);
  if (!key || !/^[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('Escrow invoice key is missing');
  }
  return key.toLowerCase();
}

export function escrowTokenAmount(invoice: EscrowInvoice): bigint {
  const stroops = amountToStroops(invoice.amount);
  if (!stroops) throw new Error('Invalid escrow amount');
  return BigInt(stroops);
}

const STALE_FOOTPRINT_CODES = [
  'restore_preamble',
  'restorepreamble',
  'footprint',
  'bad_seq_age',
  'tx_expired',
  'host_data_expired',
  'transaction_expired',
  'stale',
  'archived',
  'tryagainlater',
];

const ESCROW_ERROR_MESSAGES: Record<number, string> = {
  1: 'This invoice is already registered in escrow.',
  2: 'The escrow contract has not been created for this invoice yet.',
  3: 'The escrow amount is not valid.',
  4: 'This invoice has expired.',
  5: 'This invoice has expired.',
  6: 'This invoice is already funded.',
  7: 'This invoice is already funded.',
  8: 'The escrow hold period has not elapsed yet.',
  9: 'The required escrow confirmations are not complete yet.',
  10: 'The escrow has not expired yet.',
  11: 'There is no contribution to reclaim.',
  12: 'This escrow has no funds to refund.',
  13: 'Your account has no contribution to this escrow.',
  14: 'Only the invoice seller can perform this action.',
  15: 'The escrow amount is not valid.',
  16: 'Too many payers have funded this escrow.',
  112: 'The dispute window is still open or a dispute is unresolved. Funds can be released once it closes.',
  113: 'This escrow contract has no dispute contract configured.',
};

function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function errorText(error: unknown): string {
  return [
    errorMessage(error),
    (error as any)?.result?.error,
    (error as any)?.error,
    JSON.stringify((error as any)?.response?.data ?? ''),
    JSON.stringify((error as any)?.events ?? ''),
  ].join(' ').toLowerCase();
}

function contractErrorCode(text: string): number | undefined {
  const match = /error\s*\(\s*contract\s*,\s*#(\d+)\s*\)/i.exec(text);
  if (match) return Number(match[1]);
  const alt = /contract\s*,\s*#(\d+)/i.exec(text);
  return alt ? Number(alt[1]) : undefined;
}

/** Decode an RPC/simulation failure into a payer-facing explanation. */
export function decodeEscrowError(error: unknown): string {
  if (error instanceof EscrowAuthorizationError) return error.message;
  const text = errorText(error);

  // Token contract / trustline failures come from the nested SAC call.
  if (/trust|trustline|no_trust|notrustline|allowtrust/.test(text)) {
    return 'Missing trustline for the underlying asset.';
  }
  if (
    /insufficient|underfunded|balance|not enough funds|insufficientbalance/.test(text)
  ) {
    return 'Insufficient token balance to fund this invoice.';
  }

  const code = contractErrorCode(text);
  if (code !== undefined && ESCROW_ERROR_MESSAGES[code]) {
    return ESCROW_ERROR_MESSAGES[code];
  }

  if (/holdnotelapsed|hold.*not.*elapsed|hold.*elapsed/.test(text)) {
    return 'The escrow hold period has not elapsed yet.';
  }
  if (STALE_FOOTPRINT_CODES.some((token) => text.includes(token))) {
    return 'The simulated footprint expired. Refresh and try again.';
  }
  if (/alreadyfunded|overfunded|invalidstate/.test(text)) {
    return 'This invoice is already funded.';
  }
  if (/alreadyexists|already exists/.test(text)) {
    return 'This invoice is already registered in escrow.';
  }
  if (/expired|invalidexpiry|invoiceexpired/.test(text)) {
    return 'This invoice has expired.';
  }
  if (/notfound|no escrow|missing escrow/.test(text)) {
    return 'The escrow contract has not been created for this invoice yet.';
  }
  return 'The escrow contract could not simulate this operation.';
}

export function isStaleFootprintError(error: unknown): boolean {
  const text = errorText(error);
  if (contractErrorCode(text) !== undefined) return false;
  return STALE_FOOTPRINT_CODES.some((token) => text.includes(token));
}

function simulationResourceFee(simulation: any): string {
  const direct = simulation?.minResourceFee ?? simulation?.resourceFee;
  if (direct !== undefined && direct !== null && String(direct) !== '') {
    return String(direct);
  }
  try {
    const data = simulation?.transactionData;
    if (data && typeof data.build === 'function') {
      return String(data.build().resourceFee());
    }
  } catch {
    // fall through
  }
  return '0';
}

/**
 * Split a Soroban simulation fee into its two parts: the resource fee from
 * simulation and the classic inclusion fee (base fee per operation). The
 * transaction fee that assembleTransaction writes is the sum of both.
 */
export function escrowSimulationFees(simulation: any, inclusionFee?: string) {
  const resourceFee = simulationResourceFee(simulation);
  const fee = inclusionFee ?? String(StellarSdk.BASE_FEE);
  const totalFee = String(Number(resourceFee) + Number(fee));
  return { resourceFee, inclusionFee: fee, totalFee, minResourceFee: resourceFee };
}

function sourceAccountAddress(credentials: any): string | undefined {
  try {
    const address = credentials?.address?.()?.address?.();
    if (!address) return undefined;
    if (address && typeof address.switch === 'function') {
      return StellarSdk.Address.fromScAddress(address).toString();
    }
    if (address instanceof StellarSdk.Address) return address.toString();
    return String(address);
  } catch {
    return undefined;
  }
}

function invocationMatches(
  invocation: any,
  contractId: string,
  functionName: string,
  args: StellarSdk.xdr.ScVal[],
  subInvocationCount: number,
): boolean {
  const fn = invocation.function();
  if (
    fn.switch().value !==
    StellarSdk.xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn().value
  ) {
    return false;
  }
  const call = fn.contractFn();
  if (StellarSdk.Address.fromScAddress(call.contractAddress()).toString() !== contractId) {
    return false;
  }
  if (call.functionName().toString() !== functionName) return false;
  const actual: StellarSdk.xdr.ScVal[] = call.args();
  if (actual.length !== args.length) return false;
  for (let index = 0; index < args.length; index += 1) {
    if (actual[index].toXDR('base64') !== args[index].toXDR('base64')) return false;
  }
  return invocation.subInvocations().length === subInvocationCount;
}

/**
 * Check what a simulated `fund` asks the payer to authorise. The only
 * accepted tree is one entry for the payer:
 *
 *   escrow.fund(payer, invoice_key, amount)
 *     -> token.transfer(payer, escrow, amount)
 *
 * with the escrow and token contracts from this site's configuration and the
 * invoice amount. Anything else (another token, another amount, a deeper or
 * additional call) throws before the wallet is asked to sign.
 */
export function assertEscrowFundAuth(simulation: any, invoice: EscrowInvoice, payer: string): void {
  const escrow = escrowContractId(invoice);
  const token = escrowTokenAddress(invoice);
  const refuse = (): never => {
    throw new EscrowAuthorizationError(
      'This escrow payment asks for an authorization it should not need. Nothing was signed.',
    );
  };
  let ok = false;
  try {
    const auth = simulation?.result?.auth;
    if (Array.isArray(auth) && auth.length === 1) {
      const entry = auth[0];
      const payerAddress = StellarSdk.Address.fromString(payer);
      const credentials = entry.credentials();
      const credentialType = credentials.switch().value;
      const forPayer =
        credentialType ===
          StellarSdk.xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount().value ||
        (credentialType ===
          StellarSdk.xdr.SorobanCredentialsType.sorobanCredentialsAddress().value &&
          sourceAccountAddress(credentials) === payerAddress.toString());
      const root = entry.rootInvocation();
      const amount = StellarSdk.nativeToScVal(escrowTokenAmount(invoice), { type: 'i128' });
      ok =
        forPayer &&
        invocationMatches(root, escrow, 'fund', escrowArguments(invoice, 'fund', payer), 1) &&
        invocationMatches(
          root.subInvocations()[0],
          token,
          'transfer',
          [payerAddress.toScVal(), StellarSdk.Address.fromString(escrow).toScVal(), amount],
          0,
        );
    }
  } catch {
    ok = false;
  }
  if (!ok) refuse();
}

/**
 * Use source-account authorization for nested calls made by the payer's
 * address (notably the token `transfer` inside `fund`). Freighter only signs
 * the outer transaction, so no separate authorization-entry signing is needed.
 *
 * For a payer's `fund` call pass the invoice as `fundInvoice`: the simulated
 * authorization tree is then checked with `assertEscrowFundAuth` before any
 * credential is converted, and a tree that does not match throws.
 */
export function applySourceAccountAuth(
  simulation: any,
  publicKey: string,
  fundInvoice?: EscrowInvoice,
): any {
  if (fundInvoice) assertEscrowFundAuth(simulation, fundInvoice, publicKey);
  const auth = simulation?.result?.auth;
  if (!Array.isArray(auth) || auth.length === 0) return simulation;
  let sourceAddress: string | undefined;
  try {
    sourceAddress = StellarSdk.Address.fromString(publicKey).toString();
  } catch {
    return simulation;
  }

  const updated = auth.map((entry: any) => {
    try {
      const credentials = entry?.credentials?.();
      if (
        credentials?.switch?.()?.value !==
        StellarSdk.xdr.SorobanCredentialsType.sorobanCredentialsAddress().value
      ) {
        return entry;
      }
      const address = sourceAccountAddress(credentials);
      if (address && address === sourceAddress) {
        return new StellarSdk.xdr.SorobanAuthorizationEntry({
          credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: entry.rootInvocation(),
        });
      }
    } catch {
      return entry;
    }
    return entry;
  });

  return { ...simulation, result: { ...simulation.result, auth: updated } };
}

function escrowArguments(
  invoice: EscrowInvoice,
  method: EscrowMethod,
  source: string,
): StellarSdk.xdr.ScVal[] {
  const key = StellarSdk.nativeToScVal(Buffer.from(escrowInvoiceKey(invoice), 'hex'), {
    type: 'bytes',
  });

  if (method === 'fund') {
    return [
      StellarSdk.Address.fromString(source).toScVal(),
      key,
      StellarSdk.nativeToScVal(escrowTokenAmount(invoice), { type: 'i128' }),
    ];
  }
  if (method === 'create') {
    const expiresAt = invoice.expiresAt
      ? Math.floor(new Date(invoice.expiresAt).getTime() / 1000)
      : Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
    return [
      StellarSdk.Address.fromString(source).toScVal(),
      key,
      StellarSdk.Address.fromString(escrowTokenAddress(invoice)).toScVal(),
      StellarSdk.nativeToScVal(escrowTokenAmount(invoice), { type: 'i128' }),
      StellarSdk.nativeToScVal(expiresAt, { type: 'u64' }),
      StellarSdk.nativeToScVal(invoice.holdSecs ?? DEFAULT_ESCROW_HOLD_SECS, { type: 'u64' }),
      StellarSdk.xdr.ScVal.scvVoid(),
    ];
  }
  return [key];
}

/** Build and simulate an escrow invocation without signing or submitting. */
export async function buildEscrowOperation(
  invoice: EscrowInvoice,
  method: EscrowMethod,
  payerAddress?: string,
  deps: EscrowDeps = {},
): Promise<EscrowSimulation> {
  const getKey = deps.getUserPublicKey ?? getUserPublicKey;
  const source = payerAddress || (await getKey());
  if (!source) throw new Error('Connect your wallet first');

  const load = deps.loadAccount ?? loadAccount;
  const account = await load(source);
  const networkPassphrase = deps.networkPassphrase ?? NETWORK_PASSPHRASE;
  const baseFee = deps.baseFee ?? StellarSdk.BASE_FEE;
  const contract = new StellarSdk.Contract(escrowContractId(invoice));
  const transaction = new StellarSdk.TransactionBuilder(account, {
    fee: baseFee,
    networkPassphrase,
  })
    .addOperation(contract.call(method, ...escrowArguments(invoice, method, source)))
    .setTimeout(180)
    .build();

  const rpc = deps.rpc ?? getEscrowRpcServer();
  let simulation: any;
  try {
    simulation = await rpc.simulateTransaction(transaction);
  } catch (error) {
    throw new Error(decodeEscrowError(error));
  }
  if (!simulation || StellarSdk.rpc.Api.isSimulationError(simulation)) {
    throw new Error(decodeEscrowError(simulation));
  }
  // A payer's fund call is refused here, before any wallet prompt, unless the
  // simulated authorization is exactly the expected fund -> token transfer.
  simulation = applySourceAccountAuth(simulation, source, method === 'fund' ? invoice : undefined);
  // assembleTransaction charges the classic fee per operation plus the
  // resource fee returned by simulation.
  const inclusionFee = String(Number(baseFee) * Math.max(1, transaction.operations.length));
  const fees = escrowSimulationFees(simulation, inclusionFee);
  return {
    transaction,
    result: simulation,
    ...fees,
    tokenAmount: escrowTokenAmount(invoice).toString(),
  };
}

export async function simulateEscrowTransaction(
  invoice: EscrowInvoice,
  method: EscrowMethod = 'fund',
  payerAddress?: string,
  deps: EscrowDeps = {},
): Promise<EscrowSimulation> {
  return buildEscrowOperation(invoice, method, payerAddress, deps);
}

export async function buildEscrowFundTransaction(
  invoice: EscrowInvoice,
  deps: EscrowDeps = {},
) {
  return buildEscrowOperation(invoice, 'fund', undefined, deps);
}

/** Assemble the simulated transaction into the signable transaction. */
export async function assembleEscrowTransaction(
  transaction: StellarSdk.Transaction,
  simulation: any,
  deps: EscrowDeps = {},
): Promise<StellarSdk.Transaction> {
  if (!simulation || StellarSdk.rpc.Api.isSimulationError(simulation)) {
    throw new Error(decodeEscrowError(simulation));
  }
  const assemble = deps.assemble ?? StellarSdk.rpc.assembleTransaction;
  const builder = assemble(transaction, simulation);
  // assembleTransaction clones the transaction, including its time bounds;
  // calling setTimeout again would overwrite them and throw.
  if (builder && typeof builder.build === 'function') {
    return builder.build();
  }
  return builder as StellarSdk.Transaction;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll Soroban RPC until the transaction is final or attempts run out. */
export async function pollEscrowTransaction(
  hash: string,
  attempts = 30,
  delayMs = 1000,
  rpc: EscrowRpc = getEscrowRpcServer(),
  sleep: (_ms: number) => Promise<void> = defaultSleep,
): Promise<any> {
  const statuses = StellarSdk.rpc.Api.GetTransactionStatus;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result: any = await rpc.getTransaction(hash);
    if (result?.status === statuses.SUCCESS) return result;
    if (result?.status === statuses.FAILED) {
      throw new Error(decodeEscrowError(result));
    }
    if (result?.status !== statuses.NOT_FOUND) {
      throw new Error(decodeEscrowError(result));
    }
    if (attempt + 1 < attempts) await sleep(delayMs);
  }
  throw new Error('Escrow transaction is still pending.');
}

export interface SubmitEscrowOptions {
  poll?: boolean;
  rpc?: EscrowRpc;
  signTransaction?: typeof signWalletTransaction;
  networkPassphrase?: string;
  attempts?: number;
  delayMs?: number;
  sleep?: (_ms: number) => Promise<void>;
}

/** Sign the assembled transaction with the active wallet and submit it through RPC. */
export async function submitEscrowTransaction(
  transaction: StellarSdk.Transaction,
  options: SubmitEscrowOptions = {},
): Promise<string> {
  const networkPassphrase = options.networkPassphrase ?? NETWORK_PASSPHRASE;
  const sign = options.signTransaction ?? signWalletTransaction;
  const rpc = options.rpc ?? getEscrowRpcServer();
  const signedXdr = await sign(transaction.toXDR(), {
    networkPassphrase,
  });
  if (!signedXdr) throw new Error('The wallet did not return a signed transaction');
  const signed = StellarSdk.TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  let submitted: any;
  try {
    submitted = await rpc.sendTransaction(signed as any);
  } catch (error) {
    throw new Error(decodeEscrowError(error));
  }
  if (submitted?.error || submitted?.status === 'ERROR') {
    throw new Error(decodeEscrowError(submitted));
  }
  const hash = submitted?.hash;
  if (!hash) throw new Error(decodeEscrowError(submitted));
  if (options.poll !== false) {
    await pollEscrowTransaction(
      hash,
      options.attempts ?? 30,
      options.delayMs ?? 1000,
      rpc,
      options.sleep ?? defaultSleep,
    );
  }
  return hash;
}

function submitOptionsFromDeps(deps: EscrowDeps): SubmitEscrowOptions {
  return {
    rpc: deps.rpc,
    signTransaction: deps.signTransaction,
    networkPassphrase: deps.networkPassphrase,
    sleep: deps.sleep,
  };
}

/**
 * Simulate, show fees, assemble, sign, submit and poll. If the simulated
 * footprint became stale while the wallet prompt was open, re-simulate once
 * and ask the wallet to sign the refreshed transaction.
 */
export async function confirmEscrowCall(
  simulation: EscrowSimulation,
  invoice: EscrowInvoice,
  method: EscrowMethod,
  payerAddress?: string,
  onRefresh?: () => void,
  deps: EscrowDeps = {},
): Promise<EscrowCallResult> {
  if (method === 'fund') {
    // Last gate before the wallet prompt: the simulation being assembled must
    // still authorise only the expected transfer.
    assertEscrowFundAuth(simulation.result, invoice, simulation.transaction.source);
  }
  try {
    const assembled = await assembleEscrowTransaction(
      simulation.transaction,
      simulation.result,
      deps,
    );
    const hash = await submitEscrowTransaction(assembled, submitOptionsFromDeps(deps));
    return {
      hash,
      resourceFee: simulation.resourceFee,
      inclusionFee: simulation.inclusionFee,
      totalFee: simulation.totalFee,
      tokenAmount: simulation.tokenAmount,
    };
  } catch (error) {
    if (error instanceof EscrowAuthorizationError) throw error;
    if (!isStaleFootprintError(error)) throw new Error(decodeEscrowError(error));
    onRefresh?.();
    const refreshed = await buildEscrowOperation(invoice, method, payerAddress, deps);
    const assembled = await assembleEscrowTransaction(
      refreshed.transaction,
      refreshed.result,
      deps,
    );
    try {
      const hash = await submitEscrowTransaction(assembled, submitOptionsFromDeps(deps));
      return {
        hash,
        resourceFee: refreshed.resourceFee,
        inclusionFee: refreshed.inclusionFee,
        totalFee: refreshed.totalFee,
        tokenAmount: refreshed.tokenAmount,
        refreshed: true,
      };
    } catch (retryError) {
      throw new Error(decodeEscrowError(retryError));
    }
  }
}

/** Convenience wrapper for callers that do not need an intermediate fee prompt. */
export async function assembleAndSignEscrow(
  invoice: EscrowInvoice,
  method: EscrowMethod,
  payerAddress?: string,
  onRefresh?: () => void,
  deps: EscrowDeps = {},
): Promise<EscrowCallResult> {
  const simulation = await buildEscrowOperation(invoice, method, payerAddress, deps);
  return confirmEscrowCall(simulation, invoice, method, payerAddress, onRefresh, deps);
}

/** Seller's escrow create call; the resulting hash is recorded by the API. */
export async function createEscrowInvoice(
  invoice: EscrowInvoice,
  sellerAddress?: string,
  deps: EscrowDeps = {},
) {
  return assembleAndSignEscrow(invoice, 'create', sellerAddress, undefined, deps);
}
