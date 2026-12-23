/**
 * BoundedMap - A TTL-based map with maximum entry capacity and eviction counters.
 *
 * When the maximum number of entries is reached, the oldest entries are evicted
 * based on their timestamp rather than rejecting new clients. This prevents
 * memory leaks from unbounded key growth (e.g., per-IP+path rate limiter keys).
 */
export class BoundedMap<K, V> {
  private readonly maxSize: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private store: Map<K, { value: V; timestamp: number }> = new Map();

  constructor(maxSize: number, ttlMs: number, now: () => number) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.timestamp > this.ttlMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V): void {
    // Evict oldest entries if at capacity
    if (this.store.size >= this.maxSize) {
      let oldestKey: K | null = null;
      let oldestTime = Infinity;

      for (const [k, e] of this.store.entries()) {
        if (e.timestamp < oldestTime) {
          oldestTime = e.timestamp;
          oldestKey = k;
        }
      }

      if (oldestKey !== null) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, { value, timestamp: this.now() });
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  get size(): number {
    return this.store.size;
  }

  // Clear all entries (for tests)
  clear(): void {
    this.store.clear();
  }
}