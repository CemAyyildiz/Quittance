import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import sharedBus, {
  InvoiceEventBus,
  deriveInvoiceEventTypes,
  type InvoiceLike,
} from '../invoice-event-bus';
import {
  decodeFanoutMessage,
  encodeFanoutMessage,
  startPgInvoiceEventFanout,
} from '../pg-invoice-event-fanout';
import memoryStorage from '../../storage/memory-storage';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';

function invoice(overrides: Partial<InvoiceLike> = {}): InvoiceLike {
  return {
    id: 'inv-1',
    sellerPublicKey: SELLER,
    status: 'PENDING',
    expiresAt: new Date('2030-01-01T00:00:00Z'),
    payments: [],
    ...overrides,
  };
}

describe('deriveInvoiceEventTypes', () => {
  it('maps each transition to one typed event', () => {
    const base = invoice();
    expect(deriveInvoiceEventTypes(undefined, base)).toEqual(['created']);
    expect(deriveInvoiceEventTypes(base, { ...base, status: 'CANCELLED' })).toEqual(['voided']);
    expect(deriveInvoiceEventTypes(base, { ...base, status: 'EXPIRED' })).toEqual(['expired']);
    expect(deriveInvoiceEventTypes(base, { ...base, status: 'UNCOLLECTIBLE' })).toEqual(['uncollectible']);
    expect(
      deriveInvoiceEventTypes({ ...base, status: 'PAID' }, { ...base, status: 'REFUNDED' }),
    ).toEqual(['refunded']);
    expect(
      deriveInvoiceEventTypes(base, { ...base, anchoringTxHash: 'a'.repeat(64) }),
    ).toEqual(['anchored']);
  });

  it('reports a partial payment as payment_recorded and a completing one as paid only', () => {
    const base = invoice();
    expect(deriveInvoiceEventTypes(base, { ...base, payments: [{}] })).toEqual(['payment_recorded']);
    expect(
      deriveInvoiceEventTypes(base, { ...base, payments: [{}], status: 'PAID' }),
    ).toEqual(['paid']);
  });

  it('reports a revived expired invoice as extended', () => {
    const before = invoice({ status: 'EXPIRED' });
    const after = invoice({ status: 'PENDING', expiresAt: new Date('2030-02-01T00:00:00Z') });
    expect(deriveInvoiceEventTypes(before, after)).toEqual(['extended']);
  });

  it('publishes nothing for a write that changes nothing observable', () => {
    const base = invoice();
    expect(deriveInvoiceEventTypes(base, { ...base, expiresAt: new Date(base.expiresAt as Date) })).toEqual([]);
  });
});

describe('InvoiceEventBus', () => {
  it('assigns increasing ids and keeps a private copy of the invoice', () => {
    const bus = new InvoiceEventBus();
    const listener = vi.fn();
    bus.subscribe(listener);
    const subject = invoice();
    const first = bus.publish('created', subject);
    subject.status = 'PAID';
    const second = bus.publish('paid', subject);

    expect(second.seq).toBe(first.seq + 1);
    expect(first.id).toBe(`${bus.epoch}-${first.seq}`);
    expect(first.invoice.status).toBe('PENDING');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('isolates a throwing listener', () => {
    const bus = new InvoiceEventBus();
    const good = vi.fn();
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe(good);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    bus.publish('created', invoice());
    spy.mockRestore();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('replays per invoice and per seller, and refuses gaps', () => {
    const bus = new InvoiceEventBus({ perInvoiceBuffer: 2, globalBuffer: 3, maxBufferedInvoices: 10 });
    const start = bus.formatId(bus.headSeq);
    bus.publish('created', invoice({ id: 'a' }));
    bus.publish('created', invoice({ id: 'b', sellerPublicKey: 'OTHER' }));
    const mark = bus.formatId(bus.headSeq);
    bus.publish('extended', invoice({ id: 'a' }));

    const sinceStart = bus.replay(start, { invoiceId: 'a' });
    expect(sinceStart.ok && sinceStart.events.map((e) => e.type)).toEqual(['created', 'extended']);
    const sinceMark = bus.replay(mark, { sellerPublicKey: SELLER });
    expect(sinceMark.ok && sinceMark.events.map((e) => e.invoiceId)).toEqual(['a']);

    // A third event for `a` drops its first from the two-slot buffer.
    bus.publish('anchored', invoice({ id: 'a' }));
    expect(bus.replay(start, { invoiceId: 'a' })).toEqual({ ok: false, reason: 'buffer-exceeded' });
    // The global buffer (3) has dropped the first event too.
    expect(bus.replay(start, { sellerPublicKey: SELLER })).toEqual({ ok: false, reason: 'buffer-exceeded' });

    expect(bus.replay('nonsense', { invoiceId: 'a' })).toEqual({ ok: false, reason: 'invalid-id' });
    expect(bus.replay(`${bus.epoch}-999`, { invoiceId: 'a' })).toEqual({ ok: false, reason: 'unknown-epoch' });
    expect(bus.replay('other-1', { invoiceId: 'a' })).toEqual({ ok: false, reason: 'unknown-epoch' });
  });

  it('bounds the number of invoices with a buffer', () => {
    const bus = new InvoiceEventBus({ perInvoiceBuffer: 5, globalBuffer: 100, maxBufferedInvoices: 2 });
    const start = bus.formatId(0);
    bus.publish('created', invoice({ id: 'a' }));
    bus.publish('created', invoice({ id: 'b' }));
    const mark = bus.formatId(bus.headSeq);
    bus.publish('created', invoice({ id: 'c' }));

    // `a` was evicted: a client that may have missed its event must refetch,
    // one that already saw everything up to `mark` simply gets nothing.
    expect(bus.replay(start, { invoiceId: 'a' })).toEqual({ ok: false, reason: 'buffer-exceeded' });
    expect(bus.replay(mark, { invoiceId: 'a' })).toEqual({ ok: true, events: [] });
  });

  it('forwards only locally made events to the remote publisher', () => {
    const bus = new InvoiceEventBus();
    const remote = vi.fn();
    bus.setRemotePublisher(remote);
    bus.publish('created', invoice());
    bus.publish('paid', invoice(), { origin: 'another-instance' });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(remote.mock.calls[0][0].type).toBe('created');
  });
});

describe('memory storage emits events', () => {
  it('for create, payment, refund, expiry and anchoring', async () => {
    const bus = sharedBus;
    memoryStorage.clear();
    const types: string[] = [];
    const unsubscribe = bus.subscribe((event) => types.push(event.type));

    const created = memoryStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 20_000_000n,
      assetCode: 'XLM',
      memo: 'BUS-1',
    });
    const payment = { txHash: 'c'.repeat(64), amount: 10_000_000n, payerPublicKey: 'P', ledger: 1, paidAt: new Date() };
    memoryStorage.recordPayment(created.id, payment, 10_000_000n, false);
    memoryStorage.recordPayment(created.id, { ...payment, txHash: 'd'.repeat(64) }, 20_000_000n, true);
    memoryStorage.updateInvoice(created.id, { anchoringTxHash: 'e'.repeat(64) });
    memoryStorage.markAsRefunded(created.id, 'f'.repeat(64));

    const stale = memoryStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 10_000_000n,
      assetCode: 'XLM',
      memo: 'BUS-2',
      expiresAt: new Date(Date.now() - 1000),
    });
    memoryStorage.markExpiredInvoices();
    expect(memoryStorage.expireInvoice(stale.id)!.status).toBe('EXPIRED');

    unsubscribe();
    expect(types).toEqual([
      'created',
      'payment_recorded',
      'paid',
      'anchored',
      'refunded',
      'created',
      'expired',
    ]);
  });
});

describe('Postgres fan-out', () => {
  class FakeClient extends EventEmitter {
    queries: string[] = [];
    connect = vi.fn(async () => undefined);
    end = vi.fn(async () => undefined);
    async query(sql: string) {
      this.queries.push(sql);
      return { rows: [] };
    }
  }

  it('round-trips the NOTIFY payload and rejects foreign ones', () => {
    const bus = new InvoiceEventBus();
    const event = bus.publish('paid', invoice());
    expect(decodeFanoutMessage(encodeFanoutMessage(event))).toEqual({
      origin: bus.instanceId,
      type: 'paid',
      invoiceId: 'inv-1',
      at: event.at.toISOString(),
    });
    expect(decodeFanoutMessage('{"type":"drop-table"}')).toBeNull();
    expect(decodeFanoutMessage('not json')).toBeNull();
  });

  it('notifies on local events and republishes remote ones from the database', async () => {
    const bus = new InvoiceEventBus();
    const client = new FakeClient();
    const notify = vi.fn(async () => undefined);
    const stored = invoice({ status: 'PAID' });
    const stop = startPgInvoiceEventFanout({
      bus,
      connectionString: 'postgres://unused',
      notify,
      loadInvoice: async () => stored,
      createClient: () => client as any,
    });
    await vi.waitFor(() => expect(client.queries).toContain('LISTEN quittance_invoice_events'));

    bus.publish('created', invoice());
    expect(notify).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', [
      'quittance_invoice_events',
      expect.stringContaining('"type":"created"'),
    ]);

    const received: string[] = [];
    bus.subscribe((event) => received.push(`${event.type}:${event.origin}`));
    // Our own echo is ignored; another instance's change is republished.
    client.emit('notification', {
      channel: 'quittance_invoice_events',
      payload: JSON.stringify({ origin: bus.instanceId, type: 'created', invoiceId: 'inv-1', at: new Date().toISOString() }),
    });
    client.emit('notification', {
      channel: 'quittance_invoice_events',
      payload: JSON.stringify({ origin: 'instance-b', type: 'paid', invoiceId: 'inv-1', at: new Date().toISOString() }),
    });
    await vi.waitFor(() => expect(received).toEqual(['paid:instance-b']));
    // A republished remote event is not sent back out.
    expect(notify).toHaveBeenCalledTimes(1);

    await stop();
    expect(client.end).toHaveBeenCalled();
  });
});
