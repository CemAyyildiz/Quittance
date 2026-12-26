import * as StellarSdk from '@stellar/stellar-sdk';
import { getConfig } from '../config/env';
import { normalizeStroops } from './amount-compare';
import { configuredInvoiceKey } from './invoice-key';
import type { Invoice } from '../storage/memory-storage';
import type { InvoiceStore } from '../storage/storage-factory';

const DEFAULT_TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const DEFAULT_PUBLIC_RPC = 'https://soroban-rpc.mainnet.stellar.gateway.fm';

export interface EscrowRpcLike {
  getTransaction(hash: string): Promise<any>;
}

export function escrowRpcUrl(): string {
  const config = getConfig();
  if (config.sorobanRpcUrl) return config.sorobanRpcUrl;
  return config.stellarNetwork.trim().toUpperCase() === 'PUBLIC'
    ? DEFAULT_PUBLIC_RPC
    : DEFAULT_TESTNET_RPC;
}

export function getEscrowRpcServer(): StellarSdk.rpc.Server {
  const url = escrowRpcUrl();
  return new StellarSdk.rpc.Server(url, { allowHttp: url.startsWith('http://') });
}

/** Escrow contract configured on the server. */
export function configuredEscrowContractId(): string | undefined {
  const value = getConfig().escrowContractId?.trim();
  return value || undefined;
}

/**
 * Token contract configured for an invoice asset. The map is JSON:
 * `{"XLM":"C...","USDC":"C..."}`.
 */
export function configuredEscrowTokenContract(assetCode: string | undefined): string | undefined {
  const raw = getConfig().escrowTokenContracts?.trim();
  if (!raw || !assetCode) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const wanted = assetCode.trim().toUpperCase();
    for (const [key, value] of Object.entries(parsed)) {
      if (key.trim().toUpperCase() === wanted && typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Invoice key is derived from the invoice id; it never comes from a request body. */
export function escrowInvoiceKeyFor(invoice: Pick<Invoice, 'id'>): string {
  return configuredInvoiceKey(invoice.id);
}

function decodeScValLike(value: any): any {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') {
    if (/^[0-9a-fA-F]{64}$/.test(value)) return value;
    if (value.length > 8) {
      try {
        const scVal = StellarSdk.xdr.ScVal.fromXDR(value, 'base64');
        return StellarSdk.scValToNative(scVal);
      } catch {
        // Not XDR; treat it as a plain string.
      }
    }
    return value;
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return value;
  if (typeof value === 'object' && (typeof value.switch === 'function' || typeof value._switchOn === 'function')) {
    try {
      return StellarSdk.scValToNative(value);
    } catch {
      return value;
    }
  }
  return value;
}

function decodeLoose(value: any): any {
  const decoded = decodeScValLike(value);
  if (Array.isArray(decoded)) return decoded.map((item) => decodeScValLike(item));
  return decoded;
}

function bytesToHex(value: any): string | undefined {
  if (Buffer.isBuffer(value)) {
    return value.length === 32 ? value.toString('hex') : undefined;
  }
  if (value instanceof Uint8Array) {
    return value.length === 32 ? Buffer.from(value).toString('hex') : undefined;
  }
  if (typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value)) {
    return value.toLowerCase();
  }
  return undefined;
}

function toBigInt(value: any): bigint | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    try {
      return BigInt(value.trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function toNumber(value: any): number | undefined {
  const big = toBigInt(value);
  if (big === undefined) return undefined;
  const number = Number(big);
  return Number.isSafeInteger(number) ? number : undefined;
}

function topicKeyHex(topic: any): string | undefined {
  return bytesToHex(decodeLoose(topic));
}

function stringAddress(value: any): string | undefined {
  return typeof value === 'string' && /^(G|C)[A-Z2-7]{55}$/.test(value) ? value : undefined;
}

function normalizeEventName(value: any): string {
  if (typeof value !== 'string') return '';
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

type EscrowTopicType = 'created' | 'funded' | 'released' | 'refunded' | 'transfer';

/**
 * Event prefix topics emitted by `#[contractevent]` in the invoice_escrow
 * contract (struct name in snake_case) plus the token contract's `transfer`
 * event.
 */
const TOPIC_TYPES: Record<string, EscrowTopicType> = {
  escrowcreatedevent: 'created',
  escrowcreated: 'created',
  created: 'created',
  fundedevent: 'funded',
  funded: 'funded',
  releasedevent: 'released',
  released: 'released',
  refundedevent: 'refunded',
  refunded: 'refunded',
  transfer: 'transfer',
  transferevent: 'transfer',
};

function topicEventType(topic: any): EscrowTopicType | undefined {
  const decoded = decodeLoose(topic);
  if (typeof decoded !== 'string') return undefined;
  return TOPIC_TYPES[normalizeEventName(decoded)];
}

interface NormalizedRawEvent {
  topics: any[];
  value: any;
  contractId?: string;
  txHash?: string;
  ledger?: number;
  closedAt?: Date | string;
  token?: string;
  /** Already decoded event (tests and internal callers). */
  decoded?: EscrowEvent;
}

function normalizeContractId(value: any): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return value.length === 32 ? StellarSdk.StrKey.encodeContract(Buffer.from(value)) : undefined;
  }
  try {
    if (typeof value.contractId === 'function') {
      const id = value.contractId();
      if (typeof id === 'string') return id;
    }
  } catch {
    // fall through to XDR conversion
  }
  try {
    if (typeof value.toXDR === 'function') {
      const raw = value.toXDR();
      if (Buffer.isBuffer(raw) && raw.length === 32) {
        return StellarSdk.StrKey.encodeContract(raw);
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function contractEventToRaw(event: any, fallbackTxHash?: string): NormalizedRawEvent | undefined {
  if (!event) return undefined;
  try {
    const body = typeof event.body === 'function' ? event.body() : event.body;
    let topics: any[] = [];
    let value: any;
    if (body && typeof body.v0 === 'function') {
      const v0 = body.v0();
      topics = Array.isArray(typeof v0?.topics === 'function' ? v0.topics() : v0?.topics)
        ? typeof v0?.topics === 'function'
          ? v0.topics()
          : v0.topics
        : [];
      value = typeof v0?.data === 'function' ? v0.data() : v0?.data;
    } else if (body && typeof body.arm === 'function') {
      const v0 = body.arm();
      topics = Array.isArray(typeof v0?.topics === 'function' ? v0.topics() : v0?.topics)
        ? typeof v0?.topics === 'function'
          ? v0.topics()
          : v0.topics
        : [];
      value = typeof v0?.data === 'function' ? v0.data() : v0?.data;
    } else if (body && Array.isArray(body.topics)) {
      topics = body.topics;
      value = body.value ?? body.data;
    }
    const contractId =
      normalizeContractId(typeof event.contractId === 'function' ? event.contractId() : event.contractId) ??
      normalizeContractId(typeof event.contractID === 'function' ? event.contractID() : event.contractID);
    return { topics, value, contractId, txHash: fallbackTxHash };
  } catch {
    return undefined;
  }
}

function normalizeRawEvent(raw: any, fallbackTxHash?: string): NormalizedRawEvent | undefined {
  if (!raw) return undefined;
  if (
    typeof raw === 'object' &&
    typeof raw.type === 'string' &&
    ['created', 'funded', 'released', 'refunded'].includes(raw.type) &&
    typeof raw.invoiceKey === 'string' &&
    raw.topic === undefined &&
    raw.topics === undefined
  ) {
    const amount = toBigInt(raw.amount);
    const funded = toBigInt(raw.funded);
    return {
      topics: [],
      value: undefined,
      contractId: normalizeContractId(raw.contractId),
      txHash: raw.txHash ?? fallbackTxHash,
      decoded: {
        type: raw.type as EscrowEvent['type'],
        invoiceKey: raw.invoiceKey.toLowerCase(),
        txHash: raw.txHash ?? fallbackTxHash ?? '',
        ...(raw.contractId ? { contractId: String(raw.contractId) } : {}),
        ...(typeof raw.token === 'string' ? { token: raw.token } : {}),
        ...(typeof raw.payer === 'string' ? { payer: raw.payer } : {}),
        ...(typeof raw.seller === 'string' ? { seller: raw.seller } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(funded !== undefined ? { funded } : {}),
        ...(raw.ledger !== undefined ? { ledger: raw.ledger } : {}),
      },
    };
  }
  // xdr.DiagnosticEvent wraps xdr.ContractEvent in event().
  if (typeof raw.event === 'function' && typeof raw.body !== 'function') {
    return contractEventToRaw(raw.event(), raw.txHash ?? fallbackTxHash);
  }
  // xdr.ContractEvent
  if (typeof raw.body === 'function' || (typeof raw.type === 'function' && typeof raw.contractId === 'function')) {
    return contractEventToRaw(raw, raw.txHash ?? fallbackTxHash);
  }
  // xdr.DiagnosticEvent object with event property
  if (raw.event && typeof raw.event === 'object' && typeof raw.type === 'function') {
    return contractEventToRaw(raw.event, raw.txHash ?? fallbackTxHash);
  }
  const rawTopics = raw.topics !== undefined ? raw.topics : raw.topic;
  const topics = Array.isArray(rawTopics) ? rawTopics : rawTopics !== undefined ? [rawTopics] : [];
  return {
    topics,
    value: raw.value !== undefined ? raw.value : raw.data,
    contractId: normalizeContractId(raw.contractId ?? raw.contractID),
    txHash: raw.txHash ?? raw.transactionHash ?? raw.tx_hash ?? fallbackTxHash,
    ledger: typeof raw.ledger === 'number' ? raw.ledger : undefined,
    closedAt: raw.closedAt ?? raw.ledgerClosedAt,
    token:
      typeof raw.token === 'string'
        ? raw.token
        : typeof raw.tokenContractAddress === 'string'
          ? raw.tokenContractAddress
          : typeof raw.tokenContractId === 'string'
            ? raw.tokenContractId
            : undefined,
  };
}

function metaEvents(meta: any): any[] {
  if (!meta) return [];
  try {
    if (typeof meta === 'string') {
      meta = StellarSdk.xdr.TransactionMeta.fromXDR(meta, 'base64');
    }
    if (typeof meta.switch !== 'function') return [];
    const version = meta.switch();
    let sorobanMeta: any;
    if (version === 3 && typeof meta.v3 === 'function') {
      sorobanMeta = meta.v3()?.sorobanMeta?.();
    } else if (version === 4 && typeof (meta as any).v4 === 'function') {
      sorobanMeta = (meta as any).v4()?.sorobanMeta?.();
    }
    if (!sorobanMeta) return [];
    const events = typeof sorobanMeta.events === 'function' ? sorobanMeta.events() : [];
    return Array.isArray(events) ? events : [];
  } catch {
    // Ignore malformed metadata.
  }
  return [];
}

function diagnosticEventToRaw(value: any, txHash?: string): NormalizedRawEvent | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') {
    try {
      value = StellarSdk.xdr.DiagnosticEvent.fromXDR(value, 'base64');
    } catch {
      return undefined;
    }
  }
  if (typeof value.event === 'function') {
    return contractEventToRaw(value.event(), txHash);
  }
  if (value.event && typeof value.event === 'object') {
    return contractEventToRaw(value.event, txHash);
  }
  return normalizeRawEvent(value, txHash);
}

function collectRawEvents(response: any, txHash?: string): NormalizedRawEvent[] {
  if (!response) return [];
  if (Array.isArray(response)) {
    return response
      .map((event) => normalizeRawEvent(event, txHash))
      .filter((event): event is NormalizedRawEvent => Boolean(event));
  }
  const out: NormalizedRawEvent[] = [];
  const hash = txHash ?? response.hash ?? response.txHash;

  // Already a TransactionMeta object.
  if (typeof response.switch === 'function') {
    for (const event of metaEvents(response)) {
      const normalized = contractEventToRaw(event, hash);
      if (normalized) out.push(normalized);
    }
    return out;
  }

  const events = Array.isArray(response.events) ? response.events : [];
  for (const event of events) {
    const normalized = normalizeRawEvent(event, hash);
    if (normalized) out.push(normalized);
  }

  const meta = response.resultMetaXdr ?? response.meta;
  for (const event of metaEvents(meta)) {
    const normalized = contractEventToRaw(event, hash);
    if (normalized) out.push(normalized);
  }

  const diagnostics = Array.isArray(response.diagnosticEventsXdr)
    ? response.diagnosticEventsXdr
    : Array.isArray(response.diagnosticEvents)
      ? response.diagnosticEvents
      : [];
  for (const diagnostic of diagnostics) {
    const normalized = diagnosticEventToRaw(diagnostic, hash);
    if (normalized) out.push(normalized);
  }
  return out;
}

function extractRecord(value: any): { names: Record<string, any>; list: any[] } {
  const decoded = decodeLoose(value);
  if (Array.isArray(decoded)) return { names: {}, list: decoded };
  if (decoded instanceof Map) {
    const names: Record<string, any> = {};
    for (const [key, entry] of decoded.entries()) {
      if (typeof key === 'string') {
        const lower = key.toLowerCase();
        names[lower] = entry;
        names[lower.replace(/[^a-z0-9]/g, '')] = entry;
      }
    }
    return { names, list: Array.from(decoded.values()) };
  }
  if (
    decoded &&
    typeof decoded === 'object' &&
    !(decoded instanceof Uint8Array) &&
    !Buffer.isBuffer(decoded) &&
    typeof (decoded as any).switch !== 'function'
  ) {
    const names: Record<string, any> = {};
    for (const [key, entry] of Object.entries(decoded)) {
      const lower = key.toLowerCase();
      names[lower] = entry;
      names[lower.replace(/[^a-z0-9]/g, '')] = entry;
    }
    return { names, list: Object.values(decoded) };
  }
  if (decoded === undefined || decoded === null) return { names: {}, list: [] };
  return { names: {}, list: [decoded] };
}

function fieldFrom(names: Record<string, any>, keys: string[]): any {
  for (const key of keys) {
    if (names[key] !== undefined) return names[key];
  }
  return undefined;
}

export interface EscrowEvent {
  type: EscrowTopicType;
  invoiceKey: string;
  txHash: string;
  contractId?: string;
  token?: string;
  payer?: string;
  seller?: string;
  amount?: bigint;
  funded?: bigint;
  expiresAt?: number;
  releaseAfter?: number;
  ledger?: number;
  closedAt?: Date;
}

export interface EscrowTokenTransfer {
  txHash: string;
  contractId?: string;
  token?: string;
  from?: string;
  to?: string;
  amount?: bigint;
}

function parseEscrowEventRecord(raw: NormalizedRawEvent, txHash?: string): EscrowEvent | undefined {
  if (raw.decoded) return raw.decoded;
  const decodedTopics = raw.topics.map(decodeLoose);
  let type: EscrowTopicType | undefined;
  for (const topic of raw.topics) {
    const name = topicEventType(topic);
    if (name && name !== 'transfer') {
      type = name;
      break;
    }
  }
  if (!type) return undefined;
  const invoiceKey = raw.topics.map(topicKeyHex).find((key): key is string => Boolean(key));
  if (!invoiceKey) return undefined;

  const { names, list } = extractRecord(raw.value);
  const amountRaw = fieldFrom(names, ['amount']);
  const fundedRaw = fieldFrom(names, ['funded']);
  let amount = toBigInt(amountRaw);
  let funded = toBigInt(fundedRaw);

  if (amount === undefined) {
    if (type === 'funded') {
      amount = toBigInt(list[0]);
      if (funded === undefined) funded = toBigInt(list[1] ?? list[0]);
    } else if (list.length === 1) {
      amount = toBigInt(list[0]);
    } else if (list.length >= 2) {
      amount = toBigInt(list[1]);
    }
  }
  if (funded === undefined && type === 'funded') funded = amount;

  const addressTopic = decodedTopics.find(
    (topic, index) => index > 0 && stringAddress(topic)?.startsWith('G'),
  );
  const payer =
    stringAddress(fieldFrom(names, ['payer'])) ??
    stringAddress(list.find((entry) => stringAddress(entry)?.startsWith('G'))) ??
    (typeof addressTopic === 'string' ? addressTopic : undefined);
  const seller =
    stringAddress(fieldFrom(names, ['seller'])) ??
    (type === 'released' || type === 'refunded' || type === 'created'
      ? stringAddress(list.find((entry) => stringAddress(entry)))
      : undefined);
  const tokenField = fieldFrom(names, ['token', 'tokencontract', 'tokenaddress']);
  const token = stringAddress(tokenField) ?? raw.token;

  const expiresAt = toNumber(fieldFrom(names, ['expiresat', 'expires_at']));
  const releaseAfter = toNumber(fieldFrom(names, ['releaseafter', 'release_after']));

  return {
    type,
    invoiceKey,
    txHash: raw.txHash ?? txHash ?? '',
    ...(raw.contractId ? { contractId: raw.contractId } : {}),
    ...(token ? { token } : {}),
    ...(payer ? { payer } : {}),
    ...(seller ? { seller } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(funded !== undefined ? { funded } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(releaseAfter !== undefined ? { releaseAfter } : {}),
    ...(raw.ledger !== undefined ? { ledger: raw.ledger } : {}),
    ...(raw.closedAt ? { closedAt: new Date(raw.closedAt) } : {}),
  };
}

export function parseEscrowEvents(response: any, txHash?: string): EscrowEvent[] {
  const events: EscrowEvent[] = [];
  const seen = new Set<string>();
  for (const raw of collectRawEvents(response, txHash)) {
    const parsed = parseEscrowEventRecord(raw, txHash);
    if (!parsed) continue;
    const signature = [
      parsed.type,
      parsed.invoiceKey,
      parsed.txHash,
      parsed.contractId ?? '',
      parsed.payer ?? '',
      parsed.seller ?? '',
      parsed.token ?? '',
      parsed.amount?.toString() ?? '',
      parsed.funded?.toString() ?? '',
    ].join('|');
    if (seen.has(signature)) continue;
    seen.add(signature);
    events.push(parsed);
  }
  return events;
}

export function parseEscrowTokenTransfers(
  response: any,
  txHash?: string,
): EscrowTokenTransfer[] {
  const transfers: EscrowTokenTransfer[] = [];
  for (const raw of collectRawEvents(response, txHash)) {
    const isTransfer = raw.topics.some((topic) => topicEventType(topic) === 'transfer');
    if (!isTransfer) continue;
    const topics = raw.topics.map(decodeLoose);
    const addresses = topics.filter(
      (topic): topic is string => typeof topic === 'string' && /^[GC][A-Z2-7]{55}$/.test(topic),
    );
    const { names, list } = extractRecord(raw.value);
    const amount =
      toBigInt(fieldFrom(names, ['amount'])) ??
      toBigInt(list.length ? list[list.length - 1] : undefined) ??
      toBigInt(raw.value);
    const token = normalizeContractId(raw.contractId) ?? raw.token;
    const transfer: EscrowTokenTransfer = {
      txHash: raw.txHash ?? txHash ?? '',
      ...(token ? { contractId: token, token } : {}),
      ...(addresses[0] ? { from: addresses[0] } : {}),
      ...(addresses[1] ? { to: addresses[1] } : {}),
      ...(amount !== undefined ? { amount } : {}),
    };
    transfers.push(transfer);
  }
  return transfers;
}

export async function getEscrowTransaction(hash: string): Promise<any> {
  return getEscrowRpcServer().getTransaction(hash);
}

function expectedStroops(invoice: Pick<Invoice, 'amount'>): bigint | undefined {
  try {
    return normalizeStroops(invoice.amount);
  } catch {
    return undefined;
  }
}

export interface EscrowFundingCheck {
  ok: boolean;
  error?: string;
}

export interface EscrowInspection extends EscrowFundingCheck {
  action?: 'funded' | 'released' | 'refunded';
  event?: EscrowEvent;
  payer?: string;
  token?: string;
}

export interface EscrowCreateExpectation {
  invoice: Partial<Invoice> & Pick<Invoice, 'id' | 'amount' | 'sellerPublicKey' | 'assetCode'>;
  /** Signed-in seller account. */
  seller: string;
  /** Configured escrow contract. */
  contractId: string;
  /** Configured token contract for the invoice asset. */
  expectedToken: string;
}

export interface EscrowCreateInspection extends EscrowFundingCheck {
  event?: EscrowEvent;
}

function sameId(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

function tokenEvidence(
  event: EscrowEvent,
  transfers: EscrowTokenTransfer[],
): string[] {
  const evidence: string[] = [];
  if (event.token) evidence.push(event.token.toLowerCase());
  for (const transfer of transfers) {
    if (transfer.token) evidence.push(transfer.token.toLowerCase());
    if (transfer.contractId) evidence.push(transfer.contractId.toLowerCase());
  }
  return evidence;
}

export async function inspectEscrowCreateTransaction(
  hash: string,
  expectation: EscrowCreateExpectation,
  rpc: EscrowRpcLike = getEscrowRpcServer(),
): Promise<EscrowCreateInspection> {
  let result: any;
  try {
    result = await rpc.getTransaction(hash);
  } catch (error: any) {
    return { ok: false, error: error?.message || 'Could not load the escrow transaction' };
  }
  if (!result || result.status !== StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) {
    return { ok: false, error: 'Escrow transaction was not successful' };
  }
  const expectedKey = escrowInvoiceKeyFor(expectation.invoice);
  const events = parseEscrowEvents(result, hash);
  const created = events.find(
    (event) =>
      event.type === 'created' &&
      event.invoiceKey === expectedKey &&
      sameId(event.contractId, expectation.contractId),
  );
  if (!created) {
    return { ok: false, error: 'Escrow create event does not match this invoice' };
  }
  if (!sameId(created.seller, expectation.seller) || !sameId(created.seller, expectation.invoice.sellerPublicKey)) {
    return { ok: false, error: 'Escrow create seller does not match the seller session' };
  }
  if (!created.token || !stringAddress(created.token)) {
    return { ok: false, error: 'Escrow create event has no token contract' };
  }
  if (!sameId(created.token, expectation.expectedToken)) {
    return { ok: false, error: 'Escrow create token does not match the invoice asset' };
  }
  const expected = expectedStroops(expectation.invoice);
  if (expected !== undefined && created.amount !== expected) {
    return { ok: false, error: 'Escrow create amount does not match this invoice' };
  }
  return { ok: true, event: created };
}

export async function inspectEscrowTransaction(
  hash: string,
  invoice: Partial<Invoice> & Pick<Invoice, 'amount'>,
  rpc: EscrowRpcLike = getEscrowRpcServer(),
): Promise<EscrowInspection> {
  let result: any;
  try {
    result = await rpc.getTransaction(hash);
  } catch (error: any) {
    return { ok: false, error: error?.message || 'Could not load the escrow transaction' };
  }
  if (!result || result.status !== StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) {
    return { ok: false, error: 'Escrow transaction was not successful' };
  }
  if (!invoice.id) {
    return { ok: false, error: 'Escrow invoice key is not configured' };
  }
  const events = parseEscrowEvents(result, hash);
  const expectedKey = escrowInvoiceKeyFor(invoice as Pick<Invoice, 'id'>);
  const matching = events.filter((event) => event.invoiceKey === expectedKey);
  if (matching.length === 0) {
    return { ok: false, error: 'Escrow event does not match this invoice' };
  }
  const funded = matching.find((event) => event.type === 'funded');
  const released = matching.find((event) => event.type === 'released');
  const refunded = matching.find((event) => event.type === 'refunded');
  const event = funded ?? released ?? refunded;
  if (!event) {
    return { ok: false, error: 'Escrow transaction has no settlement event' };
  }

  const expected = expectedStroops(invoice);
  const expectedContract =
    configuredEscrowContractId() ?? (invoice.escrowContractId || undefined);
  const expectedToken =
    configuredEscrowTokenContract(invoice.assetCode) ??
    (invoice.tokenContractAddress || undefined);
  const transfers = parseEscrowTokenTransfers(result, hash);

  // Both contracts are fixed by server configuration when the invoice is
  // created; without them the transaction cannot be tied to the invoice asset.
  if (!expectedContract || !expectedToken) {
    return { ok: false, error: 'Escrow contract or token is not configured for this invoice' };
  }
  if (!sameId(event.contractId, expectedContract)) {
    return { ok: false, error: 'Escrow contract does not match this invoice' };
  }
  if (event.type === 'funded') {
    if (expectedToken) {
      const matchingTransfers = transfers.filter(
        (transfer) =>
          sameId(transfer.token, expectedToken) &&
          sameId(transfer.to, expectedContract ?? event.contractId) &&
          (!event.payer || !transfer.from || sameId(transfer.from, event.payer)),
      );
      if (matchingTransfers.length === 0) {
        return { ok: false, error: 'Escrow funding token does not match this invoice' };
      }
    } else if (expectedContract) {
      const evidence = tokenEvidence(event, transfers);
      if (evidence.length === 0) {
        return { ok: false, error: 'Escrow funding token could not be verified' };
      }
    }
  } else {
    if (expectedToken) {
      const evidence = tokenEvidence(event, transfers);
      if (evidence.length > 0 && !evidence.includes(expectedToken.toLowerCase())) {
        return { ok: false, error: 'Escrow funding token does not match this invoice' };
      }
    }
    if (event.seller && invoice.sellerPublicKey && !sameId(event.seller, invoice.sellerPublicKey)) {
      return { ok: false, error: 'Escrow seller does not match this invoice' };
    }
    if (!event.seller) {
      return { ok: false, error: 'Escrow event has no seller' };
    }
  }

  if (event.type === 'funded') {
    if (expected !== undefined) {
      const total = event.funded ?? event.amount;
      if (total === undefined) {
        return { ok: false, error: 'Escrow funding event has no amount' };
      }
      if (total > expected) {
        return { ok: false, error: 'Escrow funding amount exceeds this invoice' };
      }
      if (total < expected) {
        return { ok: false, error: 'Escrow funding is not complete yet' };
      }
      if (event.funded === undefined && event.amount !== undefined && event.amount !== expected) {
        return { ok: false, error: 'Escrow funding amount does not match this invoice' };
      }
    }
  } else if (expected !== undefined && event.amount !== undefined && event.amount !== expected) {
    return { ok: false, error: `Escrow ${event.type} amount does not match this invoice` };
  }

  const payer =
    event.payer ??
    transfers.find(
      (transfer) =>
        sameId(transfer.to, expectedContract ?? event.contractId) &&
        transfer.from &&
        /^G[A-Z2-7]{55}$/.test(transfer.from),
    )?.from;

  return {
    ok: true,
    action: event.type === 'funded' ? 'funded' : event.type === 'released' ? 'released' : 'refunded',
    event,
    ...(payer ? { payer } : {}),
    ...(expectedToken ? { token: expectedToken } : event.token ? { token: event.token } : {}),
  };
}

export async function verifyEscrowFunding(
  hash: string,
  invoice: Invoice,
  rpc: EscrowRpcLike = getEscrowRpcServer(),
): Promise<EscrowFundingCheck> {
  const inspection = await inspectEscrowTransaction(hash, invoice, rpc);
  if (!inspection.ok) return { ok: false, error: inspection.error };
  if (inspection.action !== 'funded') {
    return { ok: false, error: 'Escrow funding event does not match this invoice' };
  }
  return { ok: true };
}

function isEscrowEventList(input: any): input is EscrowEvent[] {
  return (
    Array.isArray(input) &&
    input.every(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        typeof entry.type === 'string' &&
        typeof entry.invoiceKey === 'string' &&
        entry.topic === undefined &&
        entry.topics === undefined &&
        entry.value === undefined &&
        entry.data === undefined,
    )
  );
}

export async function processEscrowEvents(
  store: InvoiceStore,
  responseOrEvents: any,
  txHash?: string,
): Promise<number> {
  const events = isEscrowEventList(responseOrEvents)
    ? responseOrEvents
    : parseEscrowEvents(responseOrEvents, txHash);
  let changed = 0;

  for (const event of events) {
    const invoices = await store.getAllInvoices();
    const invoice = invoices.find(
      (candidate: any) =>
        candidate.id &&
        candidate.settlement === 'escrow' &&
        escrowInvoiceKeyFor(candidate) === event.invoiceKey.toLowerCase(),
    ) as Invoice | undefined;
    if (!invoice) continue;
    const expectedContract = configuredEscrowContractId() ?? invoice.escrowContractId;
    if (expectedContract && !sameId(invoice.escrowContractId ?? expectedContract, event.contractId)) {
      continue;
    }
    if (event.contractId && expectedContract && !sameId(event.contractId, expectedContract)) {
      continue;
    }
    const hash = event.txHash || txHash || '';
    const total = expectedStroops(invoice);
    // The token is fixed by server configuration; an event never changes it.
    const expectedToken =
      configuredEscrowTokenContract(invoice.assetCode) ?? invoice.tokenContractAddress;
    if (!expectedToken) continue;
    if (event.token && !sameId(event.token, expectedToken)) continue;

    if (event.type === 'created') {
      if (invoice.escrowCreateTxHash === hash) continue;
      // A create call for another token is not this invoice's escrow.
      if (!event.token) continue;
      const updated = await store.updateInvoice(invoice.id, {
        settlement: 'escrow',
        escrowContractId: event.contractId ?? expectedContract,
        tokenContractAddress: expectedToken,
        escrowInvoiceKey: escrowInvoiceKeyFor(invoice),
        ...(event.releaseAfter !== undefined ? { releaseAfter: event.releaseAfter } : {}),
        escrowCreateTxHash: hash,
      });
      if (updated) changed += 1;
    } else if (event.type === 'funded') {
      if (invoice.status !== 'PENDING' && invoice.status !== 'ESCROWED') continue;
      if (invoice.status === 'ESCROWED' && invoice.fundingTxHash === hash) continue;
      // Funding only counts once the create call was verified against the
      // configured token (confirm route or a matching create event above).
      if (!invoice.escrowCreateTxHash) continue;
      const totalFunded = event.funded ?? event.amount;
      if (total !== undefined) {
        if (totalFunded === undefined || totalFunded < total) continue;
        if (totalFunded > total) continue;
      }
      const updated = await store.updateInvoice(invoice.id, {
        status: 'ESCROWED',
        fundingTxHash: hash,
        ...(event.payer ? { payerPublicKey: event.payer } : {}),
      });
      if (updated) changed += 1;
    } else if (event.type === 'released') {
      if (invoice.status === 'PAID' && invoice.releaseTxHash === hash) continue;
      if (!invoice.escrowCreateTxHash) continue;
      const updated = await store.updateInvoice(invoice.id, {
        status: 'PAID',
        releaseTxHash: hash,
        paymentTxHash: invoice.paymentTxHash ?? hash,
        ...(invoice.payerPublicKey ? {} : event.payer ? { payerPublicKey: event.payer } : {}),
        paidAt: invoice.paidAt ?? new Date(),
      });
      if (updated) changed += 1;
    } else if (event.type === 'refunded') {
      if (invoice.status === 'REFUNDED' && invoice.refundTxHash === hash) continue;
      const updated = await store.updateInvoice(invoice.id, {
        status: 'REFUNDED',
        refundTxHash: hash,
        refundedAt: invoice.refundedAt ?? new Date(),
      });
      if (updated) changed += 1;
    }
  }
  return changed;
}
