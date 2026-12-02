/**
 * Ultra-Fast High-Performance In-Memory Cache with TTL & Shop-Scoped Invalidation
 * Provides < 2ms response times for frequent read operations
 */

class MemoryCache {
  constructor(sweepIntervalMs = 60 * 1000) {
    this.cache = new Map();
    // Periodically drop expired entries so keys that are never read again don't leak memory
    this.sweepTimer = setInterval(() => this.sweep(), sweepIntervalMs);
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();
  }

  /**
   * Remove all expired entries
   * @returns {number} number of removed keys
   */
  sweep() {
    const now = Date.now();
    let removed = 0;
    for (const [key, item] of this.cache) {
      if (now > item.expiry) {
        this.cache.delete(key);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Delete a single key
   * @param {string} key
   */
  del(key) {
    this.cache.delete(key);
  }

  /**
   * Get cached item if not expired
   * @param {string} key 
   * @returns {any|null}
   */
  get(key) {
    const item = this.cache.get(key);
    if (!item) return null;

    if (Date.now() > item.expiry) {
      this.cache.delete(key);
      return null;
    }

    return item.data;
  }

  /**
   * Set item in cache with TTL in seconds
   * @param {string} key 
   * @param {any} data 
   * @param {number} ttlSeconds Default: 30 seconds
   */
  set(key, data, ttlSeconds = 30) {
    this.cache.set(key, {
      data,
      expiry: Date.now() + ttlSeconds * 1000,
    });
  }

  /**
   * Invalidate cache by key or prefix (e.g. invalidate all keys for a shop)
   * @param {string} prefix 
   */
  invalidatePattern(prefix) {
    for (const key of this.cache.keys()) {
      if (key.includes(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Clear all cache
   */
  flush() {
    this.cache.clear();
  }
}

const memoryCache = new MemoryCache();

/**
 * Drop all cached dashboard widgets for a shop. Call from any write path that changes
 * sales, payments, stock, returns or credit figures.
 */
function invalidateDashboardCache(shopId) {
  if (!shopId) return;
  for (const key of memoryCache.cache.keys()) {
    if (key.startsWith('dashboard:') && key.includes(shopId)) {
      memoryCache.cache.delete(key);
    }
  }
}

module.exports = {
  memoryCache,
  invalidateDashboardCache,
};
