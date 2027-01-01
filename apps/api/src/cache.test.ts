import { describe, expect, it } from 'vitest';
import { clearCatalogCache, getCatalogCache, setCatalogCache } from './cache.js';

describe('catalog cache', () => {
  it('returns a cached value until its TTL expires', () => {
    clearCatalogCache();
    setCatalogCache('menu:R001', { dishes: ['dosa'] }, 100);
    expect(getCatalogCache<{ dishes: string[] }>('menu:R001')).toEqual({ dishes: ['dosa'] });
  });

  it('expires stale cache entries', async () => {
    clearCatalogCache();
    setCatalogCache('menu:R001', { dishes: ['dosa'] }, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(getCatalogCache('menu:R001')).toBeUndefined();
  });
});
