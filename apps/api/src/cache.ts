type CacheEntry<T> = {
  expiresAt: number;
  value: T;
};

const catalogCache = new Map<string, CacheEntry<unknown>>();

export function getCatalogCache<T>(key: string): T | undefined {
  const entry = catalogCache.get(key) as CacheEntry<T> | undefined;
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    catalogCache.delete(key);
    return undefined;
  }
  return entry.value;
}

export function setCatalogCache<T>(key: string, value: T, ttlMs = 60_000): T {
  catalogCache.set(key, { expiresAt: Date.now() + ttlMs, value });
  return value;
}

export function clearCatalogCache() {
  catalogCache.clear();
}
