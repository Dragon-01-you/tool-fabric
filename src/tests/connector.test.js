/**
 * Connector Tests
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { Connector } from '../connectors/connector.js';

describe('Connector', () => {
  let connector;

  beforeEach(() => {
    connector = new Connector();
  });

  describe('connect()', () => {
    it('should connect to MCP tools', async () => {
      const config = {
        tools: [
          {
            name: 'github_create_pr',
            description: 'Create a pull request',
            inputSchema: {
              type: 'object',
              properties: {
                repo: { type: 'string', description: 'Repository name' },
                title: { type: 'string', description: 'PR title' }
              },
              required: ['repo', 'title']
            }
          }
        ]
      };

      await connector.connect('mcp', config);

      assert.strictEqual(connector.isConnected(), true);
      assert.strictEqual(connector.getToolCount(), 1);
      assert.deepStrictEqual(connector.getToolNames(), ['github_create_pr']);
    });

    it('should connect to OpenAPI tools', async () => {
      const config = {
        spec: {
          openapi: '3.0.0',
          paths: {
            '/users': {
              post: {
                operationId: 'createUser',
                summary: 'Create a new user',
                requestBody: {
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        baseUrl: 'https://api.example.com'
      };

      await connector.connect('openapi', config);

      assert.strictEqual(connector.isConnected(), true);
      assert.strictEqual(connector.getToolCount(), 1);
    });

    it('should connect to CLI tools', async () => {
      const config = {
        tools: [
          {
            name: 'git_commit',
            description: 'Create a git commit',
            command: 'git commit',
            args: 'message:str'
          }
        ]
      };

      await connector.connect('cli', config);

      assert.strictEqual(connector.isConnected(), true);
      assert.strictEqual(connector.getToolCount(), 1);
    });

    it('should throw error for invalid config', async () => {
      await assert.rejects(
        connector.connect('mcp', {}),
        /MCP config must include tools array/
      );
    });

    it('should connect to generic tools with default source', async () => {
      await connector.connect('custom', {
        tools: [{ name: 'custom_tool', description: 'Custom', parameters: [] }]
      });

      assert.strictEqual(connector.isConnected(), true);
      assert.strictEqual(connector.getToolCount(), 1);
      assert.strictEqual(connector.getTool('custom_tool').source, 'generic');

      const result = await connector.call('custom_tool', {});
      assert.strictEqual(result.success, true);
    });

    it('should wrap connection errors with context', async () => {
      await assert.rejects(
        connector.connect('mcp', { serverUrl: 'http://127.0.0.1:1' }),
        /Failed to connect to mcp/
      );
    });

    it('should throw for CLI config without tools array', async () => {
      await assert.rejects(
        connector.connect('cli', {}),
        /CLI config must include tools array/
      );
    });

    it('should throw for generic config without tools array', async () => {
      await assert.rejects(
        connector.connect('custom', {}),
        /Generic config must include tools array/
      );
    });
  });

  describe('call()', () => {
    it('should call MCP tool', async () => {
      const config = {
        tools: [
          {
            name: 'test_tool',
            description: 'A test tool',
            inputSchema: {
              type: 'object',
              properties: {
                param: { type: 'string' }
              },
              required: ['param']
            }
          }
        ]
      };

      await connector.connect('mcp', config);

      const result = await connector.call('test_tool', { param: 'value' });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.tool, 'test_tool');
      assert.strictEqual(result.args.param, 'value');
    });

    it('should throw error for missing tool', async () => {
      const config = {
        tools: [{ name: 'test_tool', description: 'Test' }]
      };

      await connector.connect('mcp', config);

      await assert.rejects(
        connector.call('nonexistent_tool', {}),
        /Tool not found/
      );
    });

    it('should validate required arguments', async () => {
      const config = {
        tools: [
          {
            name: 'test_tool',
            description: 'Test',
            inputSchema: {
              type: 'object',
              properties: {
                required_param: { type: 'string' }
              },
              required: ['required_param']
            }
          }
        ]
      };

      await connector.connect('mcp', config);

      await assert.rejects(
        connector.call('test_tool', {}),
        /Missing required argument/
      );
    });
  });

  describe('getTool()', () => {
    it('should get tool definition', async () => {
      const config = {
        tools: [
          { name: 'test_tool', description: 'Test tool' }
        ]
      };

      await connector.connect('mcp', config);

      const tool = connector.getTool('test_tool');
      assert.strictEqual(tool.name, 'test_tool');
      assert.strictEqual(tool.desc, 'Test tool');
    });

    it('should return null for non-existent tool', async () => {
      const config = {
        tools: [{ name: 'test_tool', description: 'Test' }]
      };

      await connector.connect('mcp', config);

      const tool = connector.getTool('nonexistent');
      assert.strictEqual(tool, null);
    });
  });

  describe('getAllTools()', () => {
    it('should get all tools', async () => {
      const config = {
        tools: [
          { name: 'tool1', description: 'Tool 1' },
          { name: 'tool2', description: 'Tool 2' }
        ]
      };

      await connector.connect('mcp', config);

      const tools = connector.getAllTools();
      assert.strictEqual(tools.length, 2);
      assert.strictEqual(tools[0].name, 'tool1');
      assert.strictEqual(tools[1].name, 'tool2');
    });
  });

  describe('getConnectionInfo()', () => {
    it('should get connection info', async () => {
      const config = {
        tools: [
          { name: 'test_tool', description: 'Test' }
        ]
      };

      await connector.connect('mcp', config);

      const info = connector.getConnectionInfo();
      assert.strictEqual(info.connected, true);
      assert.strictEqual(info.toolType, 'mcp');
      assert.strictEqual(info.toolCount, 1);
      assert.deepStrictEqual(info.tools, ['test_tool']);
    });
  });

  describe('disconnect()', () => {
    it('should disconnect from tools', async () => {
      const config = {
        tools: [{ name: 'test_tool', description: 'Test' }]
      };

      await connector.connect('mcp', config);
      connector.disconnect();

      assert.strictEqual(connector.isConnected(), false);
      assert.strictEqual(connector.getToolCount(), 0);
    });
  });
});