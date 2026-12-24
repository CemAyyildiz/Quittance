import { StrKey } from '@stellar/stellar-sdk';
import { getStorage } from '../storage/storage-factory';
import { normalizeAssetCode } from '../utils/asset-helpers';
import { normalizeStroops } from '../utils/amount-compare';
import {
  SorobanRpcClient,
  decodeScVal,
  type SorobanEventRecord,
} from './soroban-rpc-client';

/** A decoded `charge` event from the recurring invoice contract. */
export interface ChargeEvent {
  subscriptionId: string;
  period: number;
  sellerPublicKey: string;
  payerPublicKey: string;
  /** Amount in token units (already scaled out of stroops). */
  amount: number;
  assetCode?: string;
  assetIssuer?: string;
  txHash: string;
  ledger: number;
  chargedAt?: Date;
  contractId?: string;
  proof?: string;
}

export interface SubscriptionCharge {
  invoiceId: string;
  period: number;
  amount: number;
  assetCode: string;
  payerPublicKey: string;
  txHash: string;
  ledger: number;
  chargedAt?: Date;
  proof: string;
}

export interface SellerSubscriptionSummary {
  subscriptionId: string;
  sellerPublicKey: string;
  chargeCount: number;
  totalCharged: number;
  charges: SubscriptionCharge[];
}

export function recurringInvoiceId(subscriptionId: string, period: number): string {
  return `recurring-${subscriptionId}-${period}`;
}

function recurringMemo(subscriptionId: string, period: number): string {
  const memo = `RC-${subscriptionId}-${period}`;
  return memo.length <= 28 ? memo : memo.slice(0, 28);
}

/**
 * Indexes recurring contract events into the invoice store.
 *
 * Indexing is idempotent: a charge is identified by its subscription and
 * period (deterministic invoice id) and by its transaction hash, so replaying
 * the same event never creates a second invoice.
 */
export class RecurringIndexingService {
  constructor(private readonly rpc: SorobanRpcClient = new SorobanRpcClient()) {}

  async indexChargeEvent(event: ChargeEvent): Promise<{ invoice: any; created: boolean }> {
    const storage = await getStorage();
    const id = recurringInvoiceId(event.subscriptionId, event.period);

    const existingById = await storage.getInvoiceById(id);
    if (existingById) {
      return { invoice: existingById, created: false };
    }
    if (event.txHash) {
      const existingByHash = await storage.getInvoiceByTxHash(event.txHash);
      if (existingByHash) {
        return { invoice: existingByHash, created: false };
      }
    }

    const assetCode = normalizeAssetCode(event.assetCode);
    const createdAt = event.chargedAt ? new Date(event.chargedAt) : new Date();
    const proof = event.proof ?? event.txHash;

    const invoice = await storage.createInvoice({
      id,
      sellerPublicKey: event.sellerPublicKey,
      amount: normalizeStroops(event.amount as any),
      assetCode,
      assetIssuer: event.assetIssuer,
      memo: recurringMemo(event.subscriptionId, event.period),
      description: `Recurring charge ${event.period} for subscription ${event.subscriptionId}`,
      recurringSubscriptionId: event.subscriptionId,
      recurringPeriod: event.period,
      recurringProof: proof,
      createdAt,
    });

    const paid = await storage.markAsPaid(id, event.txHash, event.payerPublicKey, {
      ledger: event.ledger,
      paidAt: createdAt,
    });

    return { invoice: paid ?? invoice, created: true };
  }

  async indexChargeEvents(events: ChargeEvent[]): Promise<{ created: number; skipped: number }> {
    let created = 0;
    let skipped = 0;
    for (const event of events) {
      const result = await this.indexChargeEvent(event);
      if (result.created) created += 1;
      else skipped += 1;
    }
    return { created, skipped };
  }

  /** Decode one raw Soroban `charge` event into a ChargeEvent, or null. */
  parseChargeEvent(raw: SorobanEventRecord): ChargeEvent | null {
    const topicNames = raw.topics.map((topic) => String(decodeScVal(topic)));
    if (topicNames[0] !== 'charge') return null;

    const subscriptionId = topicNames[1];
    if (!subscriptionId) return null;

    const value = decodeScVal(raw.value);
    const tuple = Array.isArray(value) ? value : [];
    const period = Number(tuple[0] ?? 0);
    const amountStroops = BigInt(String(tuple[1] ?? '0'));
    const amount = Number(amountStroops) / 10_000_000;

    // The contract publishes (period, amount, charges_made, seller, payer, token).
    const sellerPublicKey = String(tuple[3] ?? '');
    const payerPublicKey = String(tuple[4] ?? '');
    if (
      !StrKey.isValidEd25519PublicKey(sellerPublicKey) ||
      !StrKey.isValidEd25519PublicKey(payerPublicKey)
    ) {
      return null;
    }

    return {
      subscriptionId,
      period,
      sellerPublicKey,
      payerPublicKey,
      amount,
      txHash: raw.txHash,
      ledger: raw.ledger,
      chargedAt: raw.closedAt ? new Date(raw.closedAt) : undefined,
      contractId: raw.contractId,
      proof: raw.txHash,
    };
  }

  /** Fetch charge events for a contract through Soroban RPC and index them. */
  async syncFromRpc(params: {
    contractId: string;
    startLedger: number;
    limit?: number;
    resolveParties?: (event: {
      subscriptionId: string;
      period: number;
    }) => { sellerPublicKey: string; payerPublicKey: string } | null;
  }): Promise<{ created: number; skipped: number; fetched: number }> {
    const response = await this.rpc.getEvents({
      startLedger: params.startLedger,
      contractIds: [params.contractId],
      limit: params.limit,
    });

    const events: ChargeEvent[] = [];
    for (const raw of response.events) {
      // Only events emitted by the configured contract are trusted.
      if (raw.contractId !== params.contractId) continue;
      const parsed = this.parseChargeEvent(raw);
      if (!parsed) continue;
      if (!parsed.sellerPublicKey || !parsed.payerPublicKey) {
        const parties = params.resolveParties?.({
          subscriptionId: parsed.subscriptionId,
          period: parsed.period,
        });
        if (!parties) continue;
        parsed.sellerPublicKey = parties.sellerPublicKey;
        parsed.payerPublicKey = parties.payerPublicKey;
      }
      events.push(parsed);
    }

    const result = await this.indexChargeEvents(events);
    return { ...result, fetched: response.events.length };
  }

  /** List subscriptions and their charge history for one seller. */
  async listSellerSubscriptions(sellerPublicKey: string): Promise<SellerSubscriptionSummary[]> {
    const storage = await getStorage();
    const invoices = await storage.getAllInvoices();
    const bySubscription = new Map<string, SellerSubscriptionSummary>();

    for (const invoice of invoices) {
      if (!invoice.recurringSubscriptionId) continue;
      if (invoice.sellerPublicKey !== sellerPublicKey) continue;

      let summary = bySubscription.get(invoice.recurringSubscriptionId);
      if (!summary) {
        summary = {
          subscriptionId: invoice.recurringSubscriptionId,
          sellerPublicKey,
          chargeCount: 0,
          totalCharged: 0,
          charges: [],
        };
        bySubscription.set(invoice.recurringSubscriptionId, summary);
      }

      const period = Number(invoice.recurringPeriod ?? 0);
      const rawAmount = invoice.amount ?? 0;
      const amount =
        typeof rawAmount === 'bigint'
          ? Number(rawAmount) / 10_000_000
          : Number(rawAmount);
      summary.charges.push({
        invoiceId: invoice.id,
        period,
        amount,
        assetCode: invoice.assetCode,
        payerPublicKey: invoice.payerPublicKey ?? '',
        txHash: invoice.paymentTxHash ?? '',
        ledger: Number(invoice.ledger ?? 0),
        chargedAt: invoice.paidAt ?? invoice.createdAt,
        proof: invoice.recurringProof ?? invoice.paymentTxHash ?? '',
      });
      summary.chargeCount = summary.charges.length;
      summary.totalCharged = summary.charges.reduce((sum, charge) => sum + charge.amount, 0);
    }

    return Array.from(bySubscription.values()).map((summary) => ({
      ...summary,
      charges: [...summary.charges].sort((a, b) => a.period - b.period),
    }));
  }
}

export default new RecurringIndexingService();
