/**
 * BoundedMap: a Map with a maximum size and per-entry expiry.
 *
 * Entries expire at the time given to `set` (or after the default TTL). When
 * the map is full, expired entries are dropped first and then the entry that
 * was written longest ago, so memory stays bounded however many distinct keys
 * arrive. Insertion order doubles as age order (a `set` re-inserts the key),
 * which keeps eviction O(1).
 */
export class BoundedMap<K, V> {
  private readonly store = new Map<K, { value: V; expiresAt: number }>();
  /** Entries dropped to stay under `maxSize` (not counting expiry). */
  evictions = 0;

  constructor(
    private readonly maxSize: number,
    private readonly defaultTtlMs: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(maxSize) || maxSize < 1) throw new Error('maxSize must be a positive integer');
  }

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  /** Stores `value` until `expiresAt` (epoch ms), or for the default TTL. */
  set(key: K, value: V, expiresAt: number = this.now() + this.defaultTtlMs): void {
    this.store.delete(key);
    if (this.store.size >= this.maxSize) this.makeRoom();
    this.store.set(key, { value, expiresAt });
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

  /** Drops every expired entry. */
  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.store) {
      if (entry.expiresAt <= now) this.store.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
  }

  private makeRoom(): void {
    this.sweep();
    while (this.store.size >= this.maxSize) {
      const oldest = this.store.keys().next();
      if (oldest.done) return;
      this.store.delete(oldest.value);
      this.evictions += 1;
    }
  }
}
