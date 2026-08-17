/**
 * Schema Cache Tests
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { SchemaCache, computeSchemaKey, hashString } from '../cache/schema-cache.js';

describe('SchemaCache', () => {
  let cache;

  beforeEach(() => {
    cache = new SchemaCache({ maxSize: 3 });
  });

  describe('set() / get()', () => {
    it('should store and retrieve values', () => {
      cache.set('key1', { name: 'tool1' });
      assert.deepStrictEqual(cache.get('key1'), { name: 'tool1' });
      assert.strictEqual(cache.get('missing'), undefined);
    });

    it('should report cache size', () => {
      assert.strictEqual(cache.size, 0);
      cache.set('a', 1);
      cache.set('b', 2);
      assert.strictEqual(cache.size, 2);
    });

    it('should evict least-recently-used entries beyond maxSize', () => {
      cache.set('a', 1);
      cache.set('b', 2);
      cache.set('c', 3);
      cache.get('a'); // refresh 'a'
      cache.set('d', 4); // evicts 'b' (LRU)

      assert.strictEqual(cache.get('b'), undefined);
      assert.strictEqual(cache.get('a'), 1);
      assert.strictEqual(cache.get('d'), 4);
      assert.strictEqual(cache.stats.evictions, 1);
    });
  });

  describe('getOrCompute()', () => {
    it('should compute and cache on miss', () => {
      let computes = 0;
      const result = cache.getOrCompute('k', () => { computes += 1; return 'value'; });
      const again = cache.getOrCompute('k', () => { computes += 1; return 'value'; });

      assert.strictEqual(result, 'value');
      assert.strictEqual(again, 'value');
      assert.strictEqual(computes, 1);
    });
  });

  describe('TTL', () => {
    it('should expire entries after ttlMs', async () => {
      const ttlCache = new SchemaCache({ maxSize: 5, ttlMs: 20 });
      ttlCache.set('k', 'v');
      assert.strictEqual(ttlCache.get('k'), 'v');

      await new Promise(resolve => setTimeout(resolve, 40));
      assert.strictEqual(ttlCache.get('k'), undefined);
      assert.ok(ttlCache.stats.expirations >= 1);
    });
  });

  describe('getStats()', () => {
    it('should track hits and misses with hit rate', () => {
      cache.set('k', 'v');
      cache.get('k'); // hit
      cache.get('k'); // hit
      cache.get('missing'); // miss

      const stats = cache.getStats();
      assert.strictEqual(stats.hits, 2);
      assert.strictEqual(stats.misses, 1);
      assert.strictEqual(stats.hitRate, 66.67);
    });
  });

  describe('delete() / clear()', () => {
    it('should delete single entries', () => {
      cache.set('k', 'v');
      assert.strictEqual(cache.delete('k'), true);
      assert.strictEqual(cache.delete('k'), false);
      assert.strictEqual(cache.get('k'), undefined);
    });

    it('should clear all entries and reset stats', () => {
      cache.set('k', 'v');
      cache.get('k');
      cache.clear();
      assert.strictEqual(cache.size, 0);
      assert.strictEqual(cache.getStats().hits, 0);
    });
  });
});

describe('computeSchemaKey()', () => {
  it('should produce stable keys regardless of key order', () => {
    const a = { name: 'tool', parameters: { a: 1, b: 2 } };
    const b = { parameters: { b: 2, a: 1 }, name: 'tool' };
    assert.strictEqual(computeSchemaKey(a), computeSchemaKey(b));
  });

  it('should produce different keys for different schemas', () => {
    assert.notStrictEqual(
      computeSchemaKey({ name: 'a' }),
      computeSchemaKey({ name: 'b' })
    );
  });

  it('should handle primitives', () => {
    assert.strictEqual(computeSchemaKey(null), 'null');
    assert.strictEqual(computeSchemaKey('str'), 'prim:str');
  });
});

describe('hashString()', () => {
  it('should return deterministic hex hashes', () => {
    const h1 = hashString('hello world');
    const h2 = hashString('hello world');
    assert.strictEqual(h1, h2);
    assert.match(h1, /^[0-9a-f]{8}$/);
  });
});
