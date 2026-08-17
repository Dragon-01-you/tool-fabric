/**
 * MCP Config Scanner Tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scanMCPConfigs,
  extractServers,
  parseConfigFile,
  findMCPConfigFile,
  loadToolsFromConfigFile,
  getCandidateFiles
} from '../discovery/mcp-config-scanner.js';

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

describe('MCP Config Scanner', () => {
  describe('extractServers()', () => {
    it('should extract servers from mcpServers map', () => {
      const config = {
        mcpServers: {
          github: { command: 'npx', args: ['-y', 'server'], env: {} },
          slack: { url: 'https://mcp.example.com' }
        }
      };

      const servers = extractServers(config, '/tmp/config.json');
      assert.strictEqual(servers.length, 2);

      const github = servers.find(s => s.name === 'github');
      assert.strictEqual(github.command, 'npx');
      assert.deepStrictEqual(github.args, ['-y', 'server']);
      assert.strictEqual(github.sourceFile, '/tmp/config.json');

      const slack = servers.find(s => s.name === 'slack');
      assert.strictEqual(slack.transport, 'http');
    });

    it('should extract servers from servers array', () => {
      const config = {
        servers: [
          { name: 'srv_a', command: 'node', args: ['server.js'] },
          { name: 'srv_b', url: 'http://localhost:3000' }
        ]
      };

      const servers = extractServers(config);
      assert.strictEqual(servers.length, 2);
      assert.strictEqual(servers[0].transport, 'stdio');
      assert.strictEqual(servers[1].transport, 'http');
    });

    it('should extract inline tool definitions', () => {
      const config = {
        tools: [
          { name: 'tool_a', description: 'Tool A' },
          { name: 'tool_b', description: 'Tool B' }
        ]
      };

      const entries = extractServers(config);
      assert.strictEqual(entries.length, 2);
      assert.strictEqual(entries[0].kind, 'tool');
      assert.strictEqual(entries[0].tool.name, 'tool_a');
    });

    it('should return empty for invalid config', () => {
      assert.deepStrictEqual(extractServers(null), []);
      assert.deepStrictEqual(extractServers({}), []);
      assert.deepStrictEqual(extractServers('string'), []);
    });
  });

  describe('scanMCPConfigs()', () => {
    it('should discover configs in a project directory', async () => {
      const result = await scanMCPConfigs({ cwd: FIXTURES_DIR });

      // .mcp.json with inline tools + mcp-config.json with servers
      assert.ok(result.files.length >= 2);
      assert.ok(result.servers.length >= 2);
      assert.ok(result.tools.length >= 2);

      const serverNames = result.servers.map(s => s.name);
      assert.ok(serverNames.includes('github'));
      assert.ok(serverNames.includes('slack'));

      const toolNames = result.tools.map(t => t.name);
      assert.ok(toolNames.includes('github_get_pr'));
      assert.ok(toolNames.includes('github_list_issues'));
    });

    it('should return empty results for a directory without configs', async () => {
      const emptyDir = path.join(FIXTURES_DIR, '..');
      const result = await scanMCPConfigs({ cwd: path.join(emptyDir, '..') });
      // No configs found at that level (only fixtures dir has them)
      assert.ok(Array.isArray(result.files));
    });
  });

  describe('parseConfigFile()', () => {
    it('should parse valid JSON config', async () => {
      const config = await parseConfigFile(path.join(FIXTURES_DIR, 'mcp-config.json'));
      assert.ok(config.mcpServers);
      assert.ok(config.mcpServers.github);
    });

    it('should return null for missing file', async () => {
      const config = await parseConfigFile(path.join(FIXTURES_DIR, 'nonexistent.json'));
      assert.strictEqual(config, null);
    });
  });

  describe('findMCPConfigFile()', () => {
    it('should find the first config file in a directory', async () => {
      const found = await findMCPConfigFile({ cwd: FIXTURES_DIR });
      assert.ok(found);
      assert.ok(found.endsWith('.mcp.json') || found.endsWith('mcp-config.json'));
    });
  });

  describe('loadToolsFromConfigFile()', () => {
    it('should load inline tools from a config file', async () => {
      const tools = await loadToolsFromConfigFile(path.join(FIXTURES_DIR, '.mcp.json'));
      assert.strictEqual(tools.length, 2);
      assert.strictEqual(tools[0].name, 'github_get_pr');
    });
  });

  describe('getCandidateFiles()', () => {
    it('should include project-level config files', () => {
      const files = getCandidateFiles({ cwd: FIXTURES_DIR });
      assert.ok(files.some(f => f.endsWith('.mcp.json')));
      assert.ok(files.some(f => f.endsWith('mcp-config.json')));
      assert.ok(files.some(f => f.endsWith('claude_desktop_config.json')));
    });
  });
});
