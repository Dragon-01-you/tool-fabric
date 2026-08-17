/**
 * Registry Catalog Validation Tests
 *
 * Covers validateCatalogEntry / validateCatalog / compareVersions —
 * the full branch surface of src/registry/validate.js.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import {
  validateCatalogEntry,
  validateCatalog,
  compareVersions
} from '../registry/validate.js';

describe('validateCatalogEntry', () => {
  it('should accept a fully valid entry', () => {
    const result = validateCatalogEntry({
      name: 'github_get_pr',
      description: 'Get a pull request',
      source: 'openapi',
      schema: { type: 'object' },
      tags: ['github', 'dev'],
      installs: 1284,
      rating: 4.7
    });
    assert.strictEqual(result.valid, true);
    assert.deepStrictEqual(result.errors, []);
  });

  it('should reject non-object entries', () => {
    assert.strictEqual(validateCatalogEntry(null).valid, false);
    assert.strictEqual(validateCatalogEntry(undefined).valid, false);
    assert.strictEqual(validateCatalogEntry('tool').valid, false);
    const result = validateCatalogEntry([], 3);
    assert.ok(result.errors[0].includes('tool[3]'));
  });

  it('should reject empty or missing names', () => {
    assert.strictEqual(validateCatalogEntry({}).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: '' }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: '   ' }).valid, false);
    const result = validateCatalogEntry({ name: 42 });
    assert.ok(result.errors[0].includes('name'));
  });

  it('should reject non-string description', () => {
    const result = validateCatalogEntry({ name: 't', description: 5 });
    assert.strictEqual(result.valid, false);
    assert.ok(result.errors[0].includes('description'));
  });

  it('should accept a missing description', () => {
    const result = validateCatalogEntry({ name: 't' });
    assert.strictEqual(result.valid, true);
  });

  it('should reject unknown or non-string sources', () => {
    const bad = validateCatalogEntry({ name: 't', source: 'wat' });
    assert.strictEqual(bad.valid, false);
    assert.ok(bad.errors[0].includes('source "wat"'));
    const num = validateCatalogEntry({ name: 't', source: 7 });
    assert.strictEqual(num.valid, false);
  });

  it('should accept every allowed source', () => {
    for (const source of ['mcp', 'openapi', 'cli', 'generic', 'grpc', 'graphql']) {
      const result = validateCatalogEntry({ name: 't', source });
      assert.strictEqual(result.valid, true, source);
    }
  });

  it('should reject non-object schemas', () => {
    assert.strictEqual(validateCatalogEntry({ name: 't', schema: 'x' }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', schema: [] }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', schema: null }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', schema: {} }).valid, true);
  });

  it('should reject malformed tags', () => {
    assert.strictEqual(validateCatalogEntry({ name: 't', tags: 'github' }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', tags: [1] }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', tags: ['ok', 2] }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', tags: ['ok'] }).valid, true);
  });

  it('should reject negative or non-finite installs', () => {
    assert.strictEqual(validateCatalogEntry({ name: 't', installs: -1 }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', installs: '5' }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', installs: Infinity }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', installs: 5 }).valid, true);
  });

  it('should reject non-number ratings', () => {
    assert.strictEqual(validateCatalogEntry({ name: 't', rating: 'high' }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', rating: NaN }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't', rating: 4.5 }).valid, true);
  });

  it('should validate the idempotent hint', () => {
    assert.strictEqual(validateCatalogEntry({ name: 't', idempotent: true }).valid, true);
    assert.strictEqual(validateCatalogEntry({ name: 't', idempotent: false }).valid, true);
    const bad = validateCatalogEntry({ name: 't', idempotent: 'yes' });
    assert.strictEqual(bad.valid, false);
    assert.ok(bad.errors[0].includes('idempotent'));
    assert.strictEqual(validateCatalogEntry({ name: 't', idempotent: 1 }).valid, false);
    assert.strictEqual(validateCatalogEntry({ name: 't' }).valid, true);
  });
});

describe('validateCatalog', () => {
  it('should reject non-object catalogs', () => {
    assert.strictEqual(validateCatalog(null).valid, false);
    assert.strictEqual(validateCatalog([]).valid, false);
    assert.strictEqual(validateCatalog('cat').valid, false);
  });

  it('should reject catalogs without a name', () => {
    const result = validateCatalog({ version: '1.0.0', tools: [] });
    assert.strictEqual(result.valid, false);
    assert.ok(result.errors.some(e => e.includes('name')));
  });

  it('should reject non-string version', () => {
    const result = validateCatalog({ name: 'c', version: 1, tools: [] });
    assert.strictEqual(result.valid, false);
    assert.ok(result.errors.some(e => e.includes('version')));
  });

  it('should accept a missing version', () => {
    const result = validateCatalog({ name: 'c', tools: [] });
    assert.strictEqual(result.valid, true);
  });

  it('should reject a missing tools array', () => {
    const result = validateCatalog({ name: 'c' });
    assert.strictEqual(result.valid, false);
    assert.ok(result.errors.some(e => e.includes('tools')));
  });

  it('should collect per-entry errors with indexes', () => {
    const result = validateCatalog({
      name: 'c',
      version: '1.0.0',
      tools: [{ name: 'ok' }, { bad: true }]
    });
    assert.strictEqual(result.valid, true); // catalog-level shape is fine
    assert.strictEqual(result.entryErrors.length, 1);
    assert.ok(result.entryErrors[0].includes('tool[1]'));
  });
});

describe('compareVersions', () => {
  it('should compare plain dotted versions numerically', () => {
    assert.strictEqual(compareVersions('1.0.0', '1.0.0'), 0);
    assert.strictEqual(compareVersions('1.2.0', '1.10.0'), -1);
    assert.strictEqual(compareVersions('2.0.0', '1.9.9'), 1);
    assert.strictEqual(compareVersions('0.9', '1.0'), -1);
  });

  it('should handle v prefixes and missing segments', () => {
    assert.strictEqual(compareVersions('v1.0', '1.0.0'), 0);
    assert.strictEqual(compareVersions('v2.0', '1.9'), 1);
  });

  it('should compare prerelease-style string segments lexically', () => {
    assert.strictEqual(compareVersions('1.0.0-beta', '1.0.0'), -1);
    assert.strictEqual(compareVersions('1.0.0-rc', '1.0.0-beta'), 1);
  });

  it('should handle empty and undefined inputs', () => {
    assert.strictEqual(compareVersions('', ''), 0);
    assert.strictEqual(compareVersions(undefined, '1.0.0'), -1);
    assert.strictEqual(compareVersions('1.0.0', undefined), 1);
  });
});
