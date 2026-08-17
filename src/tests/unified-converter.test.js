/**
 * Unified Converter Tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { UnifiedConverter } from '../converters/unified.js';

describe('UnifiedConverter', () => {
  const converter = new UnifiedConverter();

  describe('convert()', () => {
    it('should convert MCP schema to unified format', () => {
      const mcpSchema = {
        name: 'github_create_pr',
        description: 'Create a pull request in a GitHub repository',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Repository name' },
            title: { type: 'string', description: 'PR title' },
            body: { type: 'string', description: 'PR body' }
          },
          required: ['repo', 'title']
        }
      };

      const result = converter.convert('mcp', mcpSchema);

      assert.strictEqual(result.name, 'github_create_pr');
      assert.strictEqual(result.source, 'mcp');
      assert.strictEqual(typeof result.args, 'string');
      assert.strictEqual(result.args, 'repo:str, title:str, body?:str');
    });

    it('should convert OpenAPI schema to unified format', () => {
      const openapiSchema = {
        name: 'createUser',
        description: 'Create a new user',
        parameters: [
          { name: 'name', type: 'string', required: true, description: 'User name' },
          { name: 'email', type: 'string', required: true, description: 'User email' }
        ],
        endpoint: {
          path: '/users',
          method: 'POST',
          baseUrl: 'https://api.example.com'
        }
      };

      const result = converter.convert('openapi', openapiSchema);

      assert.strictEqual(result.name, 'createUser');
      assert.strictEqual(result.source, 'openapi');
      assert.strictEqual(result.args, 'name:str, email:str');
      assert.deepStrictEqual(result.endpoint, openapiSchema.endpoint);
    });

    it('should convert CLI schema to unified format', () => {
      const cliSchema = {
        name: 'git_commit',
        description: 'Create a git commit',
        command: 'git commit',
        args: 'message:str, files?:arr'
      };

      const result = converter.convert('cli', cliSchema);

      assert.strictEqual(result.name, 'git_commit');
      assert.strictEqual(result.source, 'cli');
      assert.strictEqual(result.command, 'git commit');
    });

    it('should truncate long descriptions', () => {
      const longDescription = 'A'.repeat(200);
      const schema = {
        name: 'test_tool',
        description: longDescription
      };

      const result = converter.convert('mcp', schema);

      assert.ok(result.desc.length <= 50);
      assert.ok(result.desc.endsWith('...'));
    });

    it('should throw error for invalid schema', () => {
      assert.throws(() => converter.convert('mcp', null), /Invalid schema/);
      assert.throws(() => converter.convert('mcp', {}), /missing name/);
    });
  });

  describe('calculateTokenSavings()', () => {
    it('should calculate token savings', () => {
      const original = {
        name: 'test_tool',
        description: 'A test tool',
        inputSchema: {
          type: 'object',
          properties: {
            param1: { type: 'string', description: 'Parameter 1 description' },
            param2: { type: 'number', description: 'Parameter 2 description' },
            param3: { type: 'boolean', description: 'Parameter 3 description' }
          },
          required: ['param1', 'param2']
        }
      };

      const unified = converter.convert('mcp', original);
      const savings = converter.calculateTokenSavings(original, unified);

      assert.ok(savings.originalTokens > 0);
      assert.ok(savings.unifiedTokens > 0);
      assert.ok(savings.savings > 0);
      assert.ok(savings.savingsPercent > 0);
      assert.ok(savings.savingsPercent < 100);
    });
  });

  describe('isUnifiedFormat()', () => {
    it('should identify unified format', () => {
      const unified = {
        name: 'test',
        desc: 'test',
        args: 'test:str',
        source: 'mcp'
      };

      assert.strictEqual(converter.isUnifiedFormat(unified), true);
      assert.strictEqual(converter.isUnifiedFormat({}), false);
      assert.strictEqual(converter.isUnifiedFormat(null), false);
    });
  });

  describe('convertMultiple()', () => {
    it('should convert multiple schemas', () => {
      const schemas = [
        { name: 'tool1', description: 'Tool 1' },
        { name: 'tool2', description: 'Tool 2' }
      ];

      const result = converter.convertMultiple('mcp', schemas);

      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].name, 'tool1');
      assert.strictEqual(result[1].name, 'tool2');
    });

    it('should throw error for non-array input', () => {
      assert.throws(() => converter.convertMultiple('mcp', 'invalid'), /must be an array/);
    });
  });

  describe('getFormatStatistics()', () => {
    it('should get format statistics', () => {
      const schemas = [
        { name: 'tool1', source: 'mcp' },
        { name: 'tool2', source: 'mcp' },
        { name: 'tool3', source: 'openapi' }
      ];

      const stats = converter.getFormatStatistics(schemas);

      assert.strictEqual(stats.total, 3);
      assert.strictEqual(stats.bySource.mcp, 2);
      assert.strictEqual(stats.bySource.openapi, 1);
      assert.ok(stats.totalTokens > 0);
      assert.ok(stats.averageTokens > 0);
    });
  });
});