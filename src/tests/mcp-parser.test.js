/**
 * MCP Parser Tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { MCPParser } from '../parsers/mcp.js';

describe('MCPParser', () => {
  const parser = new MCPParser();

  describe('parse()', () => {
    it('should parse valid MCP schema', () => {
      const mcpSchema = {
        name: 'github_create_pr',
        description: 'Create a pull request',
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

      const result = parser.parse(mcpSchema);

      assert.strictEqual(result.name, 'github_create_pr');
      assert.strictEqual(result.description, 'Create a pull request');
      assert.strictEqual(result.source, 'mcp');
      assert.strictEqual(result.parameters.length, 3);
      assert.strictEqual(result.parameters[0].name, 'repo');
      assert.strictEqual(result.parameters[0].type, 'string');
      assert.strictEqual(result.parameters[0].required, true);
      assert.strictEqual(result.parameters[2].required, false);
    });

    it('should parse MCP schema without inputSchema', () => {
      const mcpSchema = {
        name: 'simple_tool',
        description: 'A simple tool'
      };

      const result = parser.parse(mcpSchema);

      assert.strictEqual(result.name, 'simple_tool');
      assert.strictEqual(result.parameters.length, 0);
    });

    it('should throw error for invalid schema', () => {
      assert.throws(() => parser.parse(null), /Invalid MCP schema/);
      assert.throws(() => parser.parse({}), /missing or invalid name/);
      assert.throws(() => parser.parse({ name: 123 }), /missing or invalid name/);
    });
  });

  describe('parseMultiple()', () => {
    it('should parse multiple MCP schemas', () => {
      const tools = [
        { name: 'tool1', description: 'Tool 1' },
        { name: 'tool2', description: 'Tool 2' }
      ];

      const result = parser.parseMultiple(tools);

      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].name, 'tool1');
      assert.strictEqual(result[1].name, 'tool2');
    });

    it('should throw error for non-array input', () => {
      assert.throws(() => parser.parseMultiple('invalid'), /must be an array/);
    });
  });

  describe('isMCPFormat()', () => {
    it('should identify MCP format', () => {
      assert.strictEqual(parser.isMCPFormat({ name: 'test', inputSchema: {} }), true);
      assert.strictEqual(parser.isMCPFormat({ name: 'test', description: 'test' }), true);
      assert.strictEqual(parser.isMCPFormat({}), false);
      assert.strictEqual(parser.isMCPFormat(null), false);
    });
  });

  describe('getToolName()', () => {
    it('should get tool name', () => {
      assert.strictEqual(parser.getToolName({ name: 'test' }), 'test');
      assert.throws(() => parser.getToolName({}), /missing name/);
    });
  });
});