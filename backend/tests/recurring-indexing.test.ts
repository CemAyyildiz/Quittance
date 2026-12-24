import { beforeEach, describe, expect, it } from 'vitest';
import memoryStorage from '../src/storage/memory-storage';
import {
  RecurringIndexingService,
  recurringInvoiceId,
  type ChargeEvent,
} from '../src/services/recurring-indexing.service';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

const service = new RecurringIndexingService();

function event(overrides: Partial<ChargeEvent> = {}): ChargeEvent {
  return {
    subscriptionId: '7',
    period: 0,
    sellerPublicKey: SELLER,
    payerPublicKey: PAYER,
    amount: 25,
    assetCode: 'XLM',
    txHash: 'a'.repeat(64),
    ledger: 100,
    chargedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

beforeEach(() => {
  memoryStorage.clear();
});

describe('recurring charge event indexing', () => {
  it('creates a paid invoice linked to the subscription with a proof', async () => {
    const result = await service.indexChargeEvents([event()]);
    expect(result).toEqual({ created: 1, skipped: 0 });

    const invoice = memoryStorage.getInvoiceById(recurringInvoiceId('7', 0));
    expect(invoice).toBeDefined();
    expect(invoice!.status).toBe('PAID');
    expect(invoice!.sellerPublicKey).toBe(SELLER);
    expect(invoice!.payerPublicKey).toBe(PAYER);
    expect(invoice!.amount).toBe(250_000_000n);
    expect(invoice!.recurringSubscriptionId).toBe('7');
    expect(invoice!.recurringPeriod).toBe(0);
    expect(invoice!.recurringProof).toBe('a'.repeat(64));
    expect(invoice!.paymentTxHash).toBe('a'.repeat(64));
    expect(invoice!.ledger).toBe(100);
  });

  it('is idempotent when the same events are replayed', async () => {
    const events = [
      event({ period: 0, txHash: 'a'.repeat(64) }),
      event({ period: 1, txHash: 'b'.repeat(64), ledger: 101 }),
    ];

    const first = await service.indexChargeEvents(events);
    const second = await service.indexChargeEvents(events);

    expect(first).toEqual({ created: 2, skipped: 0 });
    expect(second).toEqual({ created: 0, skipped: 2 });
    expect(memoryStorage.getAllInvoices()).toHaveLength(2);
  });

  it('skips a reused tx hash even if the period differs', async () => {
    await service.indexChargeEvents([event({ period: 0, txHash: 'c'.repeat(64) })]);
    const result = await service.indexChargeEvents([
      event({ period: 1, txHash: 'c'.repeat(64) }),
    ]);
    expect(result).toEqual({ created: 0, skipped: 1 });
    expect(memoryStorage.getAllInvoices()).toHaveLength(1);
  });

  it('lists subscriptions and ordered charge history for a seller', async () => {
    await service.indexChargeEvents([
      event({ subscriptionId: '9', period: 1, txHash: 'd'.repeat(64) }),
      event({ subscriptionId: '9', period: 0, txHash: 'e'.repeat(64) }),
      event({ subscriptionId: '10', period: 0, txHash: 'f'.repeat(64), amount: 10 }),
    ]);

    const summaries = await service.listSellerSubscriptions(SELLER);
    expect(summaries).toHaveLength(2);

    const sub9 = summaries.find((item) => item.subscriptionId === '9')!;
    expect(sub9.chargeCount).toBe(2);
    expect(sub9.totalCharged).toBe(50);
    expect(sub9.charges.map((charge) => charge.period)).toEqual([0, 1]);
    expect(sub9.charges[0].proof).toBe('e'.repeat(64));

    expect(await service.listSellerSubscriptions(PAYER)).toEqual([]);
  });
});
