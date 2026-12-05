export function pruneExpiredEntries<K, V>(
  cache: Map<K, V>,
  isExpired: (value: V) => boolean,
): void {
  for (const [key, value] of cache) {
    if (isExpired(value)) {
      cache.delete(key);
    }
  }
}

export function pruneAndEvictCache<K, V>(
  cache: Map<K, V>,
  maxEntries: number,
  isExpired: (value: V) => boolean,
): void {
  const limit = Math.max(1, maxEntries);
  if (cache.size < limit) return;

  pruneExpiredEntries(cache, isExpired);

  while (cache.size >= limit) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

export function setBoundedTtlEntry<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  isExpired: (value: V) => boolean,
): void {
  cache.delete(key);
  pruneAndEvictCache(cache, maxEntries, isExpired);
  cache.set(key, value);
}
