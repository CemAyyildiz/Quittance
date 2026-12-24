import { describe, expect, it } from 'vitest';
import { BoundedMap } from '../bounded-map';

describe('BoundedMap', () => {
  it('expires each entry at its own time', () => {
    let now = 1_000;
    const map = new BoundedMap<string, number>(10, 100, () => now);
    map.set('short', 1);
    map.set('long', 2, now + 10_000);
    now += 101;
    expect(map.get('short')).toBeUndefined();
    expect(map.get('long')).toBe(2);
  });

  it('never grows past its cap and evicts the oldest write first', () => {
    let now = 0;
    const map = new BoundedMap<string, number>(3, 1_000, () => now);
    for (const key of ['a', 'b', 'c']) {
      map.set(key, 1);
      now += 1;
    }
    map.set('a', 2); // rewriting makes "a" the newest
    map.set('d', 1);
    expect(map.size).toBe(3);
    expect(map.has('b')).toBe(false);
    expect(map.get('a')).toBe(2);
    expect(map.evictions).toBe(1);
  });

  it('drops expired entries before evicting live ones', () => {
    let now = 0;
    const map = new BoundedMap<string, number>(2, 1_000, () => now);
    map.set('stale', 1, 10);
    map.set('live', 1);
    now = 20;
    map.set('new', 1);
    expect(map.has('live')).toBe(true);
    expect(map.has('new')).toBe(true);
    expect(map.evictions).toBe(0);
  });
});
