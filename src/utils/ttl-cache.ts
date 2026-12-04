const FIVE_MINUTES_MS = 5 * 60 * 1000;

type CacheEntry<V> = {
  value: V;
  expiresAt: number;
};

export type CachedAccountName = {
  name: string | null;
};

export type CachedLocationsResponse = {
  countries: string[];
  states: string[];
  cities: string[];
};

/**
 * In-memory TTL cache bounded by entry count.
 * Evicts expired entries first, then the oldest inserted/refreshed entry (Map insertion order).
 */
export class BoundedTtlCache<V> {
  private readonly entries = new Map<string, CacheEntry<V>>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number
  ) {}

  get(key: string, nowMs = Date.now()): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;

    if (entry.expiresAt <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }

    return entry.value;
  }

  set(key: string, value: V, nowMs = Date.now(), customTtlMs?: number): void {
    const effectiveTtlMs = customTtlMs ?? this.ttlMs;
    if (this.maxEntries <= 0 || effectiveTtlMs <= 0) {
      this.entries.delete(key);
      return;
    }

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      this.prune(nowMs);
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      value,
      expiresAt: nowMs + effectiveTtlMs,
    });
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  prune(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export class PresscartResponseCache {
  readonly accountName = new BoundedTtlCache<CachedAccountName>(2000, FIVE_MINUTES_MS);
  readonly locations = new BoundedTtlCache<CachedLocationsResponse>(500, FIVE_MINUTES_MS);
  readonly productTypes = new BoundedTtlCache<unknown>(200, FIVE_MINUTES_MS);

  prune(nowMs = Date.now()): void {
    this.accountName.prune(nowMs);
    this.locations.prune(nowMs);
    this.productTypes.prune(nowMs);
  }

  clear(): void {
    this.accountName.clear();
    this.locations.clear();
    this.productTypes.clear();
  }
}

export function createPresscartResponseCache(): PresscartResponseCache {
  return new PresscartResponseCache();
}
