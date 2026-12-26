import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../src/storage/memory-storage';
import type { WebhookOutboxInsert } from '../src/services/webhook-types';

const SELLER = 'GSELLER';

function outboxRow(id: string, createdAt = new Date()): WebhookOutboxInsert {
  return {
    id,
    eventId: id,
    type: 'invoice.paid',
    payload: '{}',
    sellerPublicKey: SELLER,
    createdAt,
  };
}

describe('memory webhook outbox retention', () => {
  it('prunes expired rows and caps retained entries', () => {
    const storage = new MemoryStorage();
    const expiredAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    storage.enqueueWebhookDeliveries([
      outboxRow('expired', expiredAt),
      outboxRow('retained'),
    ]);

    expect(storage.listWebhookDeliveries(SELLER).map(({ id }) => id)).toEqual(['retained']);

    const batch = Array.from({ length: 10_001 }, (_, index) =>
      outboxRow(`bounded-${index}`),
    );
    storage.enqueueWebhookDeliveries(batch);

    const retained = storage.listWebhookDeliveries(SELLER, { limit: 20_000 });
    expect(retained).toHaveLength(10_000);
    expect(retained.some(({ id }) => id === 'bounded-0')).toBe(false);
    expect(retained.some(({ id }) => id === 'bounded-10000')).toBe(true);
  });
});
