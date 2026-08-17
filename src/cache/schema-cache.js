/**
 * Schema Cache
 *
 * LRU (least-recently-used) cache for parsed/converted tool schemas.
 * Repeated parsing of the same MCP/OpenAPI schema is a common hot path
 * when a connector is re-created or tools are re-registered; caching
 * avoids redundant JSON traversal and conversion work.
 *
 * Tracks hit/miss/eviction statistics for performance monitoring.
 */

/**
 * Compute a stable cache key for a schema object
 *
 * Uses a simple hash of the JSON representation so equal schemas
 * (regardless of key order) map to the same key.
 *
 * @param {any} schema - Schema object
 * @returns {string} - Cache key
 */
export function computeSchemaKey(schema) {
  if (schema === null || schema === undefined) {
    return 'null';
  }
  if (typeof schema !== 'object') {
    return `prim:${String(schema)}`;
  }

  // Stable stringify: sort object keys so key order does not matter
  const stable = JSON.stringify(schema, (key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.keys(value).sort().reduce((acc, k) => {
        acc[k] = value[k];
        return acc;
      }, {});
    }
    return value;
  });

  return hashString(stable);
}

/**
 * FNV-1a 32-bit hash (fast, deterministic, collision-safe enough for cache keys)
 *
 * @param {string} str - Input string
 * @returns {string} - Hex hash
 */
export function hashString(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export class SchemaCache {
  /**
   * @param {object} options - Cache options
   * @param {number} [options.maxSize=100] - Maximum number of cached entries
   * @param {number} [options.ttlMs=0] - Entry time-to-live (0 = no expiry)
   */
  constructor(options = {}) {
    this.maxSize = options.maxSize || 100;
    this.ttlMs = options.ttlMs || 0;
    /** @type {Map<string, { value: any, expiresAt: number }>} */
    this._store = new Map();
    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      expirations: 0
    };
  }

  /**
   * Get a cached value
   *
   * @param {string} key - Cache key
   * @returns {any|undefined} - Cached value or undefined
   */
  get(key) {
    const entry = this._store.get(key);

    if (entry === undefined) {
      this.stats.misses += 1;
      return undefined;
    }

    // TTL expiry check
    if (this.ttlMs > 0 && Date.now() > entry.expiresAt) {
      this._store.delete(key);
      this.stats.expirations += 1;
      this.stats.misses += 1;
      return undefined;
    }

    // Refresh recency (move to end = most recently used)
    this._store.delete(key);
    this._store.set(key, entry);
    this.stats.hits += 1;
    return entry.value;
  }

  /**
   * Store a value in the cache
   *
   * @param {string} key - Cache key
   * @param {any} value - Value to cache
   */
  set(key, value) {
    // Refresh existing entry
    if (this._store.has(key)) {
      this._store.delete(key);
    }

    const expiresAt = this.ttlMs > 0 ? Date.now() + this.ttlMs : 0;
    this._store.set(key, { value, expiresAt });

    // Evict least-recently-used entries beyond maxSize
    while (this._store.size > this.maxSize) {
      const oldestKey = this._store.keys().next().value;
      this._store.delete(oldestKey);
      this.stats.evictions += 1;
    }
  }

  /**
   * Get a value or compute + cache it
   *
   * @param {string} key - Cache key
   * @param {Function} computeFn - Function returning the value
   * @returns {any} - Cached or freshly computed value
   */
  getOrCompute(key, computeFn) {
    const cached = this.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const value = computeFn();
    this.set(key, value);
    return value;
  }

  /**
   * Check whether a key exists in the cache
   *
   * @param {string} key - Cache key
   * @returns {boolean} - True if cached and not expired
   */
  has(key) {
    return this.get(key) !== undefined;
  }

  /**
   * Delete a cached entry
   *
   * @param {string} key - Cache key
   * @returns {boolean} - True when removed
   */
  delete(key) {
    return this._store.delete(key);
  }

  /**
   * Clear the cache
   */
  clear() {
    this._store.clear();
    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      expirations: 0
    };
  }

  /**
   * Get the current number of cached entries
   *
   * @returns {number} - Cache size
   */
  get size() {
    return this._store.size;
  }

  /**
   * Get cache statistics
   *
   * @returns {object} - Cache statistics
   */
  getStats() {
    const { hits, misses, evictions, expirations } = this.stats;
    const total = hits + misses;

    return {
      size: this._store.size,
      maxSize: this.maxSize,
      hits,
      misses,
      evictions,
      expirations,
      hitRate: total > 0 ? Math.round((hits / total) * 10000) / 100 : 0,
      missRate: total > 0 ? Math.round((misses / total) * 10000) / 100 : 0
    };
  }
}

export default SchemaCache;
