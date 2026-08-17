/**
 * Smart Connectivity Integration Tests
 *
 * Covers Tool Fabric 1.0 features end-to-end:
 *   - local MCP config scanning + auto registration
 *   - dynamic tool loading
 *   - batch tool calls
 *   - schema caching
 *   - usage statistics
 *   - task-tool recommendations
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';

import { Connector } from '../connectors/connector.js';
import { ToolDiscovery } from '../discovery/discovery.js';
import { ToolRegistry } from '../registry/tool-registry.js';
import { Recommender } from '../router/recommender.js';

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

const MCP_TOOLS = [
  {
    name: 'github_create_pr',
    description: 'Create a pull request in a repository',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' }
      },
      required: ['repo', 'title']
    }
  },
  {
    name: 'github_get_pr',
    description: 'Get a pull request by number',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        pr_number: { type: 'integer' }
      },
      required: ['repo', 'pr_number']
    }
  }
];

describe('Smart Connectivity', () => {
  describe('Discovery + Auto Registration', () => {
    it('should discover tools from local MCP config files', async () => {
      const discovery = new ToolDiscovery();
      const tools = await discovery.discover({ sources: ['local', 'mcp'], cwd: FIXTURES_DIR });

      const names = tools.map(t => t.name);
      assert.ok(names.includes('github_get_pr'));
      assert.ok(names.includes('github_list_issues'));

      // MCP servers discovered from configs
      const mcpServers = discovery.getToolsBySource('mcp');
      const serverNames = mcpServers.map(s => s.name);
      assert.ok(serverNames.includes('github'));
      assert.ok(serverNames.includes('slack'));
    });

    it('should dynamically load tools into a connector', async () => {
      const connector = new Connector();
      await connector.connect('mcp', { tools: MCP_TOOLS });
      assert.strictEqual(connector.getToolCount(), 2);

      // Dynamic registration from discovery results (inline tools only)
      const discovery = new ToolDiscovery();
      await discovery.discover({ sources: ['local'], cwd: FIXTURES_DIR });
      const inlineTools = discovery
        .getToolsBySource('mcp')
        .filter(t => !t.server); // exclude MCP server descriptors
      await connector.addTools(inlineTools, 'mcp');

      // 2 initial + 1 new (github_list_issues); github_get_pr already existed
      assert.strictEqual(connector.getToolCount(), 3);
      assert.ok(connector.getToolNames().includes('github_list_issues'));
    });
  });

  describe('Registry + Dynamic Loading', () => {
    let tempDir;
    let registry;

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-smart-'));
      registry = new ToolRegistry({
        filePath: path.join(tempDir, 'registry.json'),
        persist: true
      });
    });

    it('should register, search and load tools from registry', async () => {
      await registry.register({
        name: 'slack_send_message',
        description: 'Send a message to slack',
        source: 'mcp',
        tags: ['slack'],
        schema: MCP_TOOLS[0]
      });

      const results = await registry.search('slack');
      assert.strictEqual(results.length, 1);

      const discovery = new ToolDiscovery({ registry });
      const tool = await discovery.loadToolFromRegistry('slack_send_message');
      assert.strictEqual(tool.name, 'slack_send_message');
      assert.strictEqual(tool.source, 'mcp');
    });

    it('should return null for unknown registry tool', async () => {
      const discovery = new ToolDiscovery({ registry });
      assert.strictEqual(await discovery.loadToolFromRegistry('missing'), null);
    });
  });

  describe('Batch Calls + Usage Stats + Cache', () => {
    let connector;

    beforeEach(async () => {
      connector = new Connector({ caching: true, cache: { maxSize: 50 } });
      await connector.connect('mcp', { tools: MCP_TOOLS });
    });

    it('should perform batch calls concurrently', async () => {
      const results = await connector.callMany([
        { tool: 'github_create_pr', args: { repo: 'a', title: 'PR 1' } },
        { tool: 'github_create_pr', args: { repo: 'a', title: 'PR 2' } },
        { tool: 'github_get_pr', args: { repo: 'a', pr_number: 1 } }
      ]);

      assert.strictEqual(results.length, 3);
      assert.ok(results.every(r => r.success === true));
      assert.strictEqual(results[0].result.tool, 'github_create_pr');
    });

    it('should track usage statistics per tool', async () => {
      await connector.call('github_create_pr', { repo: 'a', title: 'T' });
      await connector.call('github_create_pr', { repo: 'a', title: 'T2' });
      await connector.call('github_get_pr', { repo: 'a', pr_number: 1 });

      const stats = connector.getUsageStats();
      assert.strictEqual(stats.calls, 3);
      assert.strictEqual(stats.errors, 0);
      assert.strictEqual(stats.byTool['github_create_pr'].calls, 2);
      assert.strictEqual(stats.byTool['github_get_pr'].calls, 1);
    });

    it('should populate schema cache during connect', async () => {
      const cacheStats = connector.getCacheStats();
      // Each unique MCP tool schema parsed via cache
      assert.strictEqual(cacheStats.hits + cacheStats.misses, 2);
      assert.ok(cacheStats.size >= 1);
    });
  });

  describe('Recommendations', () => {
    it('should recommend tools for a task', async () => {
      const connector = new Connector();
      await connector.connect('mcp', { tools: MCP_TOOLS });

      const recommender = new Recommender();
      recommender.recordUsage('github_get_pr', { success: true });
      const matches = recommender.recommend(
        'get pull request details from github',
        connector.getAllTools(),
        { limit: 2 }
      );

      assert.ok(matches.length >= 1);
      assert.strictEqual(matches[0].tool.name, 'github_get_pr');
      assert.ok(matches[0].score > 0);
    });
  });

  describe('Tool Discovery Statistics', () => {
    it('should report discovery statistics', async () => {
      const discovery = new ToolDiscovery();
      await discovery.discover({ sources: ['local', 'mcp'], cwd: FIXTURES_DIR });

      const stats = discovery.getStatistics();
      assert.ok(stats.total >= 2);
      assert.ok(stats.bySource.mcp >= 2); // servers discovered as mcp source
      assert.ok(stats.mcpServers >= 2);
    });
  });

  describe('Discovery query helpers', () => {
    it('should search and filter discovered tools', async () => {
      const discovery = new ToolDiscovery();
      await discovery.discover({ sources: ['local'], cwd: FIXTURES_DIR });

      const hits = discovery.searchTools('issue');
      assert.ok(hits.some(t => t.name === 'github_list_issues'));

      const bySource = discovery.getToolsBySource('mcp');
      assert.ok(bySource.length >= 2);

      // Unknown tool lookup returns null
      assert.strictEqual(discovery.getTool('missing_tool'), null);
    });

    it('should load tools from an explicit config file', async () => {
      const discovery = new ToolDiscovery();
      const configPath = path.join(FIXTURES_DIR, '.mcp.json');
      const loaded = await discovery.loadToolsFromConfig(configPath);
      assert.strictEqual(loaded.length, 2);
      assert.strictEqual(discovery.getTool('github_get_pr').source, 'mcp');
    });

    it('should find the config file and clear state', async () => {
      const discovery = new ToolDiscovery();
      await discovery.discover({ sources: ['local', 'mcp'], cwd: FIXTURES_DIR });
      assert.ok(await discovery.findConfigFile({ cwd: FIXTURES_DIR }));

      discovery.clear();
      assert.deepStrictEqual(discovery.getAllTools(), []);
      assert.strictEqual(discovery.getStatistics().total, 0);
    });

    it('should warn on unknown sources and tolerate source errors', async () => {
      const discovery = new ToolDiscovery();
      const originalWarn = console.warn;
      const originalError = console.error;
      const warnings = [];
      const errors = [];
      console.warn = msg => warnings.push(msg);
      console.error = msg => errors.push(msg);

      try {
        await discovery.discover({ sources: ['bogus-source'], cwd: FIXTURES_DIR });
        // Trigger an error path via a bad registry URL
        await discovery.discover({ sources: ['registry'], registryUrl: 'http://127.0.0.1:1/catalog.json' });
      } finally {
        console.warn = originalWarn;
        console.error = originalError;
      }

      assert.ok(warnings.some(w => String(w).includes('Unknown discovery source')));
      assert.ok(errors.some(e => String(e).includes('Error syncing remote registry')));
    });
  });
});
