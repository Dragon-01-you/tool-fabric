/**
 * Smart Marketplace Pinned Test
 *
 * Pins the Tool Fabric 1.0 "discovery + routing + marketplace install
 * + execution + learning" loop from examples/smart-marketplace.js as an
 * automated test so CI verifies the whole flow beyond the example's
 * exit code:
 *
 *   1. DISCOVERY  — `ToolDiscovery.discover()` scans a temp `.mcp.json`
 *      (inline tool + MCP server descriptor) and syncs a locally-served
 *      marketplace catalog via `serveCatalog()`.
 *   2. SMART ROUTING — a `Recommender` scores the discovered tools for
 *      a natural-language task ("I need a wise quote for my
 *      presentation") and ranks `get_quote` first via keyword overlap.
 *   3. MARKETPLACE INSTALL — `installFromRemote()` installs the
 *      top-ranked tool, pulling its schema (and reconnect-safety hint)
 *      from the catalog.
 *   4. EXECUTION — the installed tool is registered on a `Connector`
 *      wired to a live local MCP HTTP server and called for real.
 *   5. LEARNING — recorded usage lifts the tool's re-score (recency
 *      boost), proving the recommender learns from actual usage.
 *
 * Everything runs against local mock servers — no external network —
 * so the test is deterministic and CI-safe.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Connector } from '../connectors/connector.js';
import { ToolDiscovery } from '../discovery/discovery.js';
import { ToolRegistry } from '../registry/tool-registry.js';
import { Recommender } from '../router/recommender.js';
import { serveCatalog } from '../registry/serve.js';

/** Tools exposed by the local MCP server (catalog order). */
const MCP_TOOLS = [
  {
    name: 'get_quote',
    description: 'Return a wise quote on a topic',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string' } },
      required: ['topic']
    }
  }
];

/** Marketplace catalog served at /catalog.json. */
const CATALOG = {
  name: 'community',
  version: '1.0.0',
  tools: [
    {
      ...MCP_TOOLS[0],
      source: 'mcp',
      tags: ['quote', 'wisdom', 'demo'],
      installs: 512,
      rating: 4.9,
      // Read-only: safe to re-issue after a transient failure.
      idempotent: true,
      schema: MCP_TOOLS[0]
    },
    {
      name: 'send_email',
      description: 'Send an email to a recipient',
      source: 'mcp',
      tags: ['email', 'messaging', 'demo'],
      installs: 2048,
      rating: 4.2,
      idempotent: false,
      schema: {
        name: 'send_email',
        description: 'Send an email to a recipient',
        inputSchema: {
          type: 'object',
          properties: { to: { type: 'string' }, subject: { type: 'string' } },
          required: ['to']
        }
      }
    },
    {
      name: 'weather_get_current',
      description: 'Get current weather for a city',
      source: 'openapi',
      tags: ['weather', 'public'],
      installs: 1284,
      rating: 4.7,
      schema: {
        name: 'weather_get_current',
        description: 'Get current weather for a city',
        endpoint: { path: '/v1/current.json', method: 'GET' }
      }
    }
  ]
};

/** Inline tool definition written into the temp `.mcp.json`. */
const LOCAL_INLINE_TOOL = {
  name: 'local_echo',
  description: 'Echo back the text you pass in (local inline tool)',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text']
  }
};

/**
 * Start a local MCP HTTP server exposing MCP_TOOLS.
 *
 * @returns {Promise<{ url: string, close: Function }>}
 */
function startMCPHttpServer() {
  return new Promise(resolve => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        const send = (status, obj) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, ...obj }));
        };

        if (payload.method === 'initialize') {
          return send(200, {
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'local-quotes-mcp', version: '1.0.0' }
            }
          });
        }
        if (payload.method === 'tools/list') {
          return send(200, { result: { tools: MCP_TOOLS } });
        }
        if (payload.method === 'tools/call') {
          const topic = payload.params?.arguments?.topic || 'change';
          return send(200, {
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({ quote: 'The only constant is change.', topic })
              }]
            }
          });
        }
        return send(200, { result: {} });
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise(r => server.close(r))
    }));
  });
}

describe('Smart Marketplace (discovery + routing + install + learning)', () => {
  const hosts = [];
  let tempDir;

  afterEach(async () => {
    while (hosts.length) {
      await hosts.pop().close();
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('should discover local + catalog tools and rank get_quote first for a quote task', async () => {
    const mcp = await startMCPHttpServer();
    hosts.push(mcp);
    const catalogHost = await serveCatalog(CATALOG);
    hosts.push(catalogHost);

    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-smart-mp-'));
    await writeFile(
      path.join(tempDir, '.mcp.json'),
      JSON.stringify({
        tools: [LOCAL_INLINE_TOOL],
        servers: [{ name: 'local-quotes', url: mcp.url, transport: 'http' }]
      }, null, 2),
      'utf8'
    );

    const registry = new ToolRegistry({ persist: false });
    const discovery = new ToolDiscovery({ registry });
    const tools = await discovery.discover({
      sources: ['local', 'registry', 'mcp'],
      cwd: tempDir,
      registryUrl: `${catalogHost.url}/catalog.json`
    });

    const names = tools.map(t => t.name);
    // Inline tool from the temp .mcp.json
    assert.ok(names.includes('local_echo'), 'local inline tool should be discovered');
    // Remote catalog tools synced through the registry source
    assert.ok(names.includes('get_quote'), 'catalog tool should be discovered via registry sync');
    assert.ok(names.includes('send_email'), 'second catalog tool should be discovered');
    assert.ok(names.includes('weather_get_current'), 'openapi catalog tool should be discovered');

    // MCP server descriptor from the temp config is tracked as an mcp source
    const mcpServers = discovery.getToolsBySource('mcp');
    assert.ok(
      mcpServers.some(s => s.name === 'local-quotes' && s.server && s.server.url === mcp.url),
      'local MCP server descriptor should be discovered with its url'
    );

    // Discovery statistics reflect both inline tools and MCP servers
    const stats = discovery.getStatistics();
    assert.ok(stats.total >= 4, 'at least the controlled tools are counted');
    assert.ok(stats.mcpServers >= 1, 'at least the local server descriptor is counted');

    // ---- Smart routing: get_quote ranks first for the quote task ----
    // Restrict candidates to the controlled tools so the assertion is
    // deterministic regardless of home-dir configs / CLI tools on the
    // machine (the discovery assertions above already cover the full set).
    const controlled = tools.filter(t =>
      ['local_echo', 'get_quote', 'send_email', 'weather_get_current'].includes(t.name)
    );
    const recommender = new Recommender();
    const picks = recommender.recommend('I need a wise quote for my presentation', controlled, { limit: 3 });

    assert.ok(picks.length >= 1, 'at least one recommendation expected');
    assert.strictEqual(picks[0].tool.name, 'get_quote', 'get_quote must rank first via keyword overlap');
    assert.ok(picks[0].score > 0, 'top pick has a positive score');
    assert.ok(picks[0].reasons.includes('keyword'), 'keyword overlap is a scoring reason');
  });

  it('should install the top-ranked tool from the marketplace and execute it for real', async () => {
    const mcp = await startMCPHttpServer();
    hosts.push(mcp);
    const catalogHost = await serveCatalog(CATALOG);
    hosts.push(catalogHost);

    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-smart-mp-'));
    await writeFile(
      path.join(tempDir, '.mcp.json'),
      JSON.stringify({
        tools: [LOCAL_INLINE_TOOL],
        servers: [{ name: 'local-quotes', url: mcp.url, transport: 'http' }]
      }, null, 2),
      'utf8'
    );

    const registry = new ToolRegistry({ persist: false });
    const discovery = new ToolDiscovery({ registry });
    const tools = await discovery.discover({
      sources: ['local', 'registry', 'mcp'],
      cwd: tempDir,
      registryUrl: `${catalogHost.url}/catalog.json`
    });

    // ---- Marketplace install ----
    const installed = await registry.installFromRemote(
      `${catalogHost.url}/catalog.json`,
      'get_quote'
    );
    assert.strictEqual(installed.name, 'get_quote');
    assert.strictEqual(installed.source, 'mcp');
    assert.strictEqual(installed.idempotent, true, 'reconnect-safety hint preserved');
    assert.strictEqual(installed.schema.idempotent, true, 'hint carried into the raw schema');
    assert.strictEqual(installed.installs, 513, 'install bumps the counter (512 + 1)');

    // ---- Execution: register the installed tool on a live connector ----
    const connector = new Connector({ maxRetries: 2, retryDelayMs: 10 });
    try {
      await connector.connect('mcp', {
        serverUrl: mcp.url,
        name: 'quotes',
        maxRetries: 2,
        retryDelayMs: 10
      });
      const registered = await connector.registerTool(installed.schema, installed.source);
      assert.strictEqual(registered.name, 'get_quote');
      assert.strictEqual(registered.idempotent, true, 'registerTool preserves idempotency');

      // Wire the serverUrl (as the example does for a discovered server)
      registered.serverUrl = mcp.url;

      const result = await connector.call('get_quote', { topic: 'persistence' });
      assert.strictEqual(result.success, true, 'real call to the local MCP server succeeds');
      assert.strictEqual(result.data.quote, 'The only constant is change.');
      assert.strictEqual(result.data.topic, 'persistence');
    } finally {
      connector.disconnect();
    }

    // Install-from-marketplace is idempotent across runs: a second
    // install finds the tool already registered and still returns it.
    const again = await registry.installFromRemote(`${catalogHost.url}/catalog.json`, 'get_quote');
    assert.strictEqual(again.name, 'get_quote');
    assert.strictEqual(again.installs, 514, 'second install bumps the counter again');
  });

  it('should learn from usage: recorded calls lift the re-scored recommendation', async () => {
    const mcp = await startMCPHttpServer();
    hosts.push(mcp);
    const catalogHost = await serveCatalog(CATALOG);
    hosts.push(catalogHost);

    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-smart-mp-'));
    await writeFile(
      path.join(tempDir, '.mcp.json'),
      JSON.stringify({
        tools: [LOCAL_INLINE_TOOL],
        servers: [{ name: 'local-quotes', url: mcp.url, transport: 'http' }]
      }, null, 2),
      'utf8'
    );

    const registry = new ToolRegistry({ persist: false });
    const discovery = new ToolDiscovery({ registry });
    const tools = await discovery.discover({
      sources: ['local', 'registry', 'mcp'],
      cwd: tempDir,
      registryUrl: `${catalogHost.url}/catalog.json`
    });

    const controlled = tools.filter(t =>
      ['local_echo', 'get_quote', 'send_email', 'weather_get_current'].includes(t.name)
    );
    const recommender = new Recommender();
    const task = 'I need a wise quote for my presentation';

    const before = recommender.recommend(task, controlled, { limit: 1 })[0];
    assert.strictEqual(before.tool.name, 'get_quote');

    // Record two successful calls for the installed tool
    recommender.recordUsage('get_quote', { success: true, task });
    recommender.recordUsage('get_quote', { success: true, task });

    const usage = recommender.getUsage('get_quote');
    assert.strictEqual(usage.calls, 2);
    assert.strictEqual(usage.successRate, 100);
    assert.strictEqual(usage.usedRecently, true, 'recent usage is within the recency window');

    const after = recommender.recommend(task, controlled, { limit: 1 })[0];
    assert.strictEqual(after.tool.name, 'get_quote');
    assert.ok(after.score > before.score, 'usage boost lifts the score');
    assert.ok(after.reasons.includes('usage'), 'usage is a scoring reason after recording');
    assert.ok(after.reasons.includes('keyword'), 'keyword overlap remains a reason');

    // Aggregate stats reflect the recorded history
    const stats = recommender.getUsageStats();
    assert.strictEqual(stats.totalCalls, 2);
    assert.strictEqual(stats.toolsTracked, 1);
    assert.strictEqual(stats.historyLength, 2);
  });

  it('should reject installing a tool missing from the remote catalog', async () => {
    const catalogHost = await serveCatalog(CATALOG);
    hosts.push(catalogHost);

    const registry = new ToolRegistry({ persist: false });

    // Installing a tool that is NOT in the catalog must fail loudly with
    // a descriptive error (the invalid-catalog path of installFromRemote).
    await assert.rejects(
      () => registry.installFromRemote(`${catalogHost.url}/catalog.json`, 'no_such_tool'),
      (err) => {
        assert.match(err.message, /not found in registry/);
        assert.match(err.message, /no_such_tool/);
        return true;
      }
    );

    // The missing tool must never be registered/installed...
    const missing = await registry.get('no_such_tool');
    assert.strictEqual(missing, null, 'missing tool is not registered');

    // ...but the catalog itself was synced first (the marketplace flow
    // syncs the remote catalog before locating the requested tool), so
    // the well-formed catalog entries are available for later installs.
    const names = (await registry.list()).map(t => t.name);
    assert.ok(names.includes('get_quote'), 'catalog synced before the lookup');
    assert.ok(names.includes('send_email'), 'second catalog tool synced');

    // A follow-up install of a real catalog tool still works after the
    // rejected lookup (the failed lookup left no corrupt state).
    const installed = await registry.installFromRemote(
      `${catalogHost.url}/catalog.json`,
      'get_quote'
    );
    assert.strictEqual(installed.name, 'get_quote');
    assert.strictEqual(installed.installs, 513, 'install counter bumps after recovery');
  });
});
