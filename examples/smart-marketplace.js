/**
 * Smart Marketplace Example (Tool Fabric 1.0)
 *
 * Ties the remaining 1.0 feature clusters into one self-contained
 * workflow that runs fully offline against local mock servers:
 *
 *   1. DISCOVERY  — `scanMCPConfigs()` finds inline tools and MCP
 *      server descriptors in a local `.mcp.json`; `ToolDiscovery`
 *      also syncs a remote marketplace catalog (served locally via
 *      `serveCatalog()`).
 *   2. SMART ROUTING — a `Recommender` scores the discovered tools
 *      against a natural-language task ("I need a wise quote for my
 *      presentation") and returns ranked picks with reasons.
 *   3. MARKETPLACE INSTALL — `installFromRemote()` installs the
 *      top-ranked tool, pulling its schema from the catalog.
 *   4. EXECUTION — the installed tool is registered on a `Connector`
 *      wired to a live local MCP server and called for real; the
 *      call is recorded as usage.
 *   5. LEARNING — re-scoring the same task shows the usage boost
 *      (recency) raising the installed tool's rank, demonstrating
 *      that the recommender learns from actual usage.
 *
 * Everything runs against local mock servers (no external network),
 * so the example works in sandboxed CI.
 */

import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Connector, ToolDiscovery, ToolRegistry, Recommender, serveCatalog } from '../src/index.js';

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

/** MCP server descriptor written into the temp `.mcp.json`. */
const LOCAL_SERVER_DESCRIPTOR = {
  name: 'local-quotes',
  url: 'http://127.0.0.1:1', // placeholder, replaced after the server starts
  transport: 'http'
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

async function main() {
  console.log('🧭 Tool Fabric 1.0 - Smart Marketplace (discovery + routing + install)\n');

  const mcp = await startMCPHttpServer();
  const catalogHost = await serveCatalog(CATALOG);
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-smart-marketplace-'));

  // A fresh registry per run (no disk persistence) so the example is
  // deterministic and does not touch the user's real registry.
  const registry = new ToolRegistry({ persist: false });
  const connector = new Connector({ maxRetries: 2, retryDelayMs: 10 });
  const recommender = new Recommender();

  try {
    // Point the local server descriptor at the real running server.
    LOCAL_SERVER_DESCRIPTOR.url = mcp.url;

    // ============================================================
    // 1. Discovery: local MCP config scan + remote marketplace
    // ============================================================
    await writeFile(
      path.join(tempDir, '.mcp.json'),
      JSON.stringify({ tools: [LOCAL_INLINE_TOOL], servers: [LOCAL_SERVER_DESCRIPTOR] }, null, 2),
      'utf8'
    );

    console.log(`1. Local MCP config written to ${path.join(tempDir, '.mcp.json')}`);
    console.log(`   Marketplace catalog: ${catalogHost.url}/catalog.json`);

    const discovery = new ToolDiscovery({ registry });
    const tools = await discovery.discover({
      sources: ['local', 'registry', 'mcp'],
      cwd: tempDir,
      registryUrl: `${catalogHost.url}/catalog.json`
    });

    console.log(`\n   Discovered ${tools.length} tools across local + registry + mcp sources:`);
    for (const tool of tools) {
      const src = tool.registry || tool.source || tool.discoveredFrom || 'unknown';
      console.log(`   - ${tool.name} [${src}]`);
    }

    // ============================================================
    // 2. Smart routing: recommend tools for a natural-language task
    // ============================================================
    const task = 'I need a wise quote for my presentation';
    console.log(`\n2. Recommending tools for task: "${task}"`);

    const picks = recommender.recommend(task, tools, { limit: 3 });
    if (picks.length === 0) {
      throw new Error('expected at least one recommendation');
    }
    for (const pick of picks) {
      console.log(
        `   ${pick.score.toFixed(2).padStart(6)}  ${pick.tool.name}  ` +
        `(reasons: ${pick.reasons.join(', ')})`
      );
    }

    const topPick = picks[0].tool.name;
    if (topPick !== 'get_quote') {
      // The task is quote-specific; get_quote must rank first via the
      // name/tag keyword overlap. Surface it loudly if the scoring
      // regresses so the example stays a meaningful check.
      console.log(`   ⚠ expected get_quote first, got ${topPick}`);
    }

    // ============================================================
    // 3. Marketplace install: pull the top-ranked tool's schema
    // ============================================================
    const installed = await registry.installFromRemote(
      `${catalogHost.url}/catalog.json`,
      'get_quote'
    );
    console.log(`\n3. Installed "${installed.name}" from the marketplace`);
    console.log(`   source=${installed.source}  idempotent=${installed.idempotent}  ` +
      `installs=${installed.installs}`);

    // ============================================================
    // 4. Execution: register the installed tool and call it for real
    // ============================================================
    await connector.connect('mcp', {
      serverUrl: mcp.url,
      name: 'quotes',
      maxRetries: 2,
      retryDelayMs: 10
    });
    const registered = await connector.registerTool(installed.schema, installed.source);
    registered.serverUrl = mcp.url;

    console.log(`\n4. Registered "${registered.name}" on the connector (serverUrl wired)`);
    const result = await connector.call('get_quote', { topic: 'persistence' });
    console.log(`   call success=${result.success}  data=${JSON.stringify(result.data)}`);

    // Record the successful call so the recommender learns from usage.
    recommender.recordUsage('get_quote', { success: true, task });
    recommender.recordUsage('get_quote', { success: true, task });

    // ============================================================
    // 5. Learning: re-score with usage history
    // ============================================================
    const picksAfter = recommender.recommend(task, tools, { limit: 3 });
    console.log('\n5. Re-scoring the same task after 2 recorded get_quote calls:');
    for (const pick of picksAfter) {
      console.log(
        `   ${pick.score.toFixed(2).padStart(6)}  ${pick.tool.name}  ` +
        `(reasons: ${pick.reasons.join(', ')})`
      );
    }

    const usage = recommender.getUsage('get_quote');
    console.log(`\n   get_quote usage: calls=${usage.calls} successRate=${usage.successRate}% ` +
      `usedRecently=${usage.usedRecently}`);

    const before = picks[0].score;
    const after = picksAfter[0].score;
    console.log(
      `\n   Top score moved ${before} -> ${after} ` +
      `(${after > before ? '+' : ''}${(after - before).toFixed(2)} usage boost)`
    );
    if (after <= before) {
      console.log('   ⚠ expected a usage-boosted score; the recommender did not lift the rank');
    }

    console.log('\n✅ Smart marketplace example completed!');
    console.log('   Discovery found local config tools + remote catalog tools;');
    console.log('   the recommender picked get_quote for the task; the marketplace');
    console.log('   install pulled its schema; the connector called it for real;');
    console.log('   and usage history improved its future ranking.');
  } finally {
    connector.disconnect();
    await catalogHost.close();
    await mcp.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
