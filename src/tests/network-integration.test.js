/**
 * Network Integration Tests
 *
 * Real-network (localhost) verification of:
 *   - remote registry discovery via a live HTTP catalog server
 *   - malformed registry catalog handling
 *   - malformed MCP config edge cases
 *   - MCP remote server connection end-to-end through the Connector
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';

import { ToolRegistry } from '../registry/tool-registry.js';
import { ToolDiscovery } from '../discovery/discovery.js';
import { Connector } from '../connectors/connector.js';
import { scanMCPConfigs, extractServers, parseConfigFile } from '../discovery/mcp-config-scanner.js';

const CATALOG = {
  name: 'community',
  version: '1.2.0',
  tools: [
    { name: 'weather_get', description: 'Get weather', source: 'mcp', tags: ['weather'] },
    { name: 'news_top', description: 'Top news', source: 'openapi', tags: ['news'], installs: 99 }
  ]
};

describe('Network Integration', () => {
  let server;
  let baseUrl;
  let tempDir;

  before(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-net-'));

    server = http.createServer((req, res) => {
      if (req.url === '/catalog.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(CATALOG));
      } else if (req.url === '/bad-catalog.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ unexpected: true }));
      } else if (req.url === '/not-json') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('this is not json');
      } else if (req.url === '/empty-tools.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'empty', version: '1', tools: [] }));
      } else if (req.url === '/error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await server.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('Remote registry discovery (live HTTP)', () => {
    it('should sync a remote catalog into the registry', async () => {
      const registry = new ToolRegistry({
        filePath: path.join(tempDir, 'registry-net.json'),
        persist: true
      });

      const result = await registry.syncRemote(`${baseUrl}/catalog.json`);
      assert.strictEqual(result.added, 2);
      assert.strictEqual(result.total, 2);
      assert.strictEqual(result.registryUrl, `${baseUrl}/catalog.json`);

      const weather = await registry.get('weather_get');
      assert.strictEqual(weather.registry, 'community');
      assert.strictEqual(weather.registryVersion, '1.2.0');
    });

    it('should discover remote registry tools through ToolDiscovery', async () => {
      const registry = new ToolRegistry({
        filePath: path.join(tempDir, 'registry-disc.json'),
        persist: true
      });
      const discovery = new ToolDiscovery({ registry });

      const tools = await discovery.discover({
        sources: ['registry'],
        registryUrl: `${baseUrl}/catalog.json`
      });

      const names = tools.map(t => t.name);
      assert.ok(names.includes('weather_get'));
      assert.ok(names.includes('news_top'));
      assert.ok(discovery.lastSync);
      assert.strictEqual(discovery.lastSync.added, 2);
    });

    it('should handle an empty remote catalog', async () => {
      const registry = new ToolRegistry({ filePath: path.join(tempDir, 'empty.json'), persist: true });
      const result = await registry.syncRemote(`${baseUrl}/empty-tools.json`);
      assert.strictEqual(result.added, 0);
    });
  });

  describe('Malformed remote registry', () => {
    it('should throw on invalid catalog shape', async () => {
      const registry = new ToolRegistry({ filePath: path.join(tempDir, 'bad.json'), persist: true });
      await assert.rejects(
        registry.syncRemote(`${baseUrl}/bad-catalog.json`),
        /invalid catalog/
      );
    });

    it('should throw on HTTP error responses', async () => {
      const registry = new ToolRegistry({ filePath: path.join(tempDir, 'err.json'), persist: true });
      await assert.rejects(
        registry.syncRemote(`${baseUrl}/error`),
        /HTTP 500/
      );
    });

    it('should not crash discovery when remote sync fails', async () => {
      const registry = new ToolRegistry({ filePath: path.join(tempDir, 'fail.json'), persist: true });
      const discovery = new ToolDiscovery({ registry });

      // Silence console.error noise for this test
      const originalError = console.error;
      console.error = () => {};
      try {
        const tools = await discovery.discover({
          sources: ['registry'],
          registryUrl: `${baseUrl}/error`
        });
        assert.deepStrictEqual(tools, []);
      } finally {
        console.error = originalError;
      }
    });
  });

  describe('Malformed MCP config edge cases', () => {
    it('should skip malformed JSON files without crashing', async () => {
      const badDir = path.join(tempDir, 'bad-configs');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(badDir, { recursive: true });
      await writeFile(path.join(badDir, '.mcp.json'), '{ not valid json !!!');

      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        const result = await scanMCPConfigs({ cwd: badDir, includeHome: false });
        assert.deepStrictEqual(result.servers, []);
        assert.deepStrictEqual(result.tools, []);
        assert.deepStrictEqual(result.files, []);
      } finally {
        console.warn = originalWarn;
      }
    });

    it('should extract servers from malformed server entries gracefully', () => {
      const config = {
        mcpServers: {
          good: { command: 'npx', args: ['-y', 'x'] },
          nullServer: null,
          strServer: 'just a string',
          numServer: 42
        }
      };

      const entries = extractServers(config, '/tmp/x.json');
      assert.strictEqual(entries.length, 1);
      assert.strictEqual(entries[0].name, 'good');
    });

    it('should handle tools arrays with invalid entries', () => {
      const config = {
        tools: [
          { name: 'valid_tool', description: 'OK' },
          null,
          'string',
          { noName: true }
        ]
      };

      const entries = extractServers(config);
      const tools = entries.filter(e => e.kind === 'tool');
      assert.strictEqual(tools.length, 1);
      assert.strictEqual(tools[0].tool.name, 'valid_tool');
    });

    it('should return null for corrupt JSON via parseConfigFile', async () => {
      const corrupt = path.join(tempDir, 'corrupt.json');
      await writeFile(corrupt, '{"broken": ');

      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        const config = await parseConfigFile(corrupt);
        assert.strictEqual(config, null);
      } finally {
        console.warn = originalWarn;
      }
    });
  });

  describe('MCP remote server through Connector', () => {
    it('should connect to a remote MCP server and call a tool end-to-end', async () => {
      // Local mock MCP server
      const mcpServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
          const payload = JSON.parse(body);
          let result;
          if (payload.method === 'initialize') {
            result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'remote-tools' } };
          } else if (payload.method === 'tools/list') {
            result = {
              tools: [
                {
                  name: 'echo',
                  description: 'Echo a message',
                  inputSchema: {
                    type: 'object',
                    properties: { message: { type: 'string' } },
                    required: ['message']
                  }
                }
              ]
            };
          } else if (payload.method === 'tools/call') {
            result = {
              content: [{ type: 'text', text: JSON.stringify({ echoed: payload.params.arguments.message }) }]
            };
          } else {
            res.writeHead(400);
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
        });
      });
      await new Promise(resolve => mcpServer.listen(0, '127.0.0.1', resolve));
      const mcpUrl = `http://127.0.0.1:${mcpServer.address().port}`;

      try {
        const connector = new Connector();
        await connector.connect('mcp', { serverUrl: mcpUrl, name: 'remote' });

        assert.strictEqual(connector.isConnected(), true);
        assert.ok(connector.getToolNames().includes('remote_echo'));
        assert.strictEqual(connector.getToolCount(), 1);

        const tool = connector.getTool('remote_echo');
        assert.strictEqual(tool.serverUrl, mcpUrl);
        assert.strictEqual(tool.remoteName, 'echo');

        // Required-arg validation still works for remote tools
        await assert.rejects(
          connector.call('remote_echo', {}),
          /Missing required argument/
        );

        const result = await connector.call('remote_echo', { message: 'hi' });
        assert.strictEqual(result.success, true);
        assert.deepStrictEqual(result.data, { echoed: 'hi' });

        // Token usage tracked automatically
        const tokenReport = connector.getTokenUsageReport();
        assert.strictEqual(tokenReport.calls, 1);
        assert.ok(tokenReport.totalTokens > 0);
      } finally {
        await new Promise(resolve => mcpServer.close(resolve));
      }
    });

    it('should fail with a clear error when the remote server is unreachable', async () => {
      const connector = new Connector();
      const closed = http.createServer();
      await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${closed.address().port}`;
      await new Promise(resolve => closed.close(resolve));

      await assert.rejects(
        connector.connect('mcp', { serverUrl: url }),
        /ECONNREFUSED|fetch failed|timed out/i
      );
    });
  });
});
