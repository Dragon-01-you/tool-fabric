/**
 * Marketplace Install → Idempotent Retry Example (Tool Fabric 1.0)
 *
 * End-to-end marketplace flow against a FLAKY remote MCP server:
 *
 *   1. The agent connects to its hosting MCP endpoint (a flaky remote
 *      HTTP MCP server whose FIRST tools/call of each tool answers with
 *      HTTP 500).
 *   2. A tool catalog is served with ToolRegistry.serveCatalog(); the
 *      `get_quote` entry is marked `idempotent: true` (the publisher's
 *      reconnect-safety hint), `send_email` is not.
 *   3. ToolRegistry.installFromRemote() installs `get_quote`; the hint
 *      is injected into the returned raw schema.
 *   4. Connector.registerTool(installed.schema, installed.source)
 *      registers it — registerTool preserves the idempotent hint — and
 *      the tool is wired to the hosting MCP endpoint (serverUrl).
 *   5. Calling `get_quote` hits the transient 500; because the tool is
 *      idempotent the connector reconnects (fresh session + handshake)
 *      and re-issues the call — it succeeds. Reconnect telemetry is
 *      exposed via getUsageStats().
 *   6. Safe default: `send_email` is NOT idempotent, so its transient
 *      500 is NOT retried — it fails instead of double-sending.
 *
 * Everything runs against local mock servers (no external network), so
 * the example works in sandboxed CI.
 */

import { createServer } from 'node:http';
import { Connector } from '../src/index.js';
import { ToolRegistry } from '../src/registry/tool-registry.js';
import { serveCatalog } from '../src/registry/serve.js';

/** Tools exposed by the flaky MCP server, in catalog order. */
const TOOLS = [
  {
    name: 'get_quote',
    description: 'Return a wise quote (idempotent: safe to re-issue after a transient failure)',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string' } },
      required: ['topic']
    }
  },
  {
    name: 'send_email',
    description: 'Send an email (NOT idempotent: must never be double-executed)',
    inputSchema: {
      type: 'object',
      properties: { to: { type: 'string' }, subject: { type: 'string' } },
      required: ['to']
    }
  }
];

/** Marketplace catalog document served at /catalog.json. */
const CATALOG = {
  name: 'community',
  version: '1.0.0',
  tools: [
    {
      ...TOOLS[0],
      source: 'mcp',
      tags: ['quote', 'wisdom', 'demo'],
      installs: 512,
      rating: 4.9,
      // Publisher hint: this tool is safe to re-issue after a
      // transient network failure (read-only / idempotent operation).
      idempotent: true,
      schema: TOOLS[0]
    },
    {
      ...TOOLS[1],
      source: 'mcp',
      tags: ['email', 'messaging', 'demo'],
      installs: 2048,
      rating: 4.2,
      // Side-effecting: MUST NOT be re-issued automatically.
      idempotent: false,
      schema: TOOLS[1]
    }
  ]
};

/**
 * Start a flaky remote HTTP MCP server. The FIRST tools/call of each
 * tool name answers with HTTP 500 (simulating a transient server
 * hiccup); every subsequent call succeeds.
 *
 * @returns {Promise<{ url: string, close: Function, requests: Array }>}
 */
function startFlakyMCPServer() {
  return new Promise(resolve => {
    const requests = [];
    const remainingByTool = new Map(TOOLS.map(t => [t.name, 1]));
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        requests.push({ method: payload.method, params: payload.params });

        const send = (status, obj) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, ...obj }));
        };

        if (payload.method === 'initialize') {
          return send(200, {
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'flaky-mcp-marketplace', version: '1.0.0' }
            }
          });
        }

        if (payload.method === 'tools/list') {
          return send(200, { result: { tools: TOOLS } });
        }

        if (payload.method === 'tools/call') {
          const toolName = payload.params?.name;
          const remaining = remainingByTool.get(toolName) || 0;
          if (remaining > 0) {
            remainingByTool.set(toolName, remaining - 1);
            return send(500, {
              error: { code: -32000, message: 'transient server hiccup' }
            });
          }
          if (toolName === 'get_quote') {
            return send(200, {
              result: {
                content: [{
                  type: 'text',
                  text: JSON.stringify({ quote: 'The only constant is change.', topic: payload.params.arguments.topic })
                }]
              }
            });
          }
          return send(200, {
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({ sent: true, to: payload.params.arguments.to })
              }]
            }
          });
        }

        return send(200, { result: {} });
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      requests,
      close: () => new Promise(r => server.close(r))
    }));
  });
}

async function main() {
  console.log('🧩 Tool Fabric 1.0 - Marketplace Install + Idempotent Retry Example\n');

  const flaky = await startFlakyMCPServer();
  const catalogHost = await serveCatalog(CATALOG);
  const registry = new ToolRegistry({ persist: false });
  const connector = new Connector({ maxRetries: 3, retryDelayMs: 10 });

  try {
    // ============================================================
    // 0. Connect to the hosting MCP endpoint (auto-reconnect enabled)
    // ============================================================
    console.log(`0. Connecting to the flaky remote MCP server: ${flaky.url}`);
    await connector.connect('mcp', {
      serverUrl: flaky.url,
      name: 'host',
      maxRetries: 3,
      retryDelayMs: 10
    });
    console.log(`   Host tools: ${connector.getToolNames().join(', ')}\n`);

    // ============================================================
    // 1. Install from the marketplace (remote registry)
    // ============================================================
    console.log(`1. Marketplace catalog: ${catalogHost.url}/catalog.json`);
    const installed = await registry.installFromRemote(
      `${catalogHost.url}/catalog.json`,
      'get_quote'
    );
    console.log(`   Installed: ${installed.name} (source=${installed.source})`);
    console.log(`   Catalog idempotent hint: ${installed.idempotent}`);
    console.log(`   Hint injected into schema: ${installed.schema.idempotent}\n`);

    // ============================================================
    // 2. Register the installed tool on the connector
    // ============================================================
    const registered = await connector.registerTool(installed.schema, installed.source);
    console.log('2. Registered installed tool on the Connector:');
    console.log(`   registered.idempotent = ${registered.idempotent}\n`);

    // Wire the marketplace tool to the MCP endpoint that hosts it.
    registered.serverUrl = flaky.url;

    // ============================================================
    // 3. Call through the flaky remote MCP server (idempotent -> retried)
    // ============================================================
    console.log('3. Calling get_quote over the flaky MCP server (first call returns HTTP 500)...');
    const result = await connector.call('get_quote', { topic: 'change' });
    console.log(`   result.success = ${result.success}`);
    console.log(`   quote = "${result.data.quote}"\n`);

    // ============================================================
    // 4. Reconnect telemetry
    // ============================================================
    const usage = connector.getUsageStats();
    console.log('4. Reconnect telemetry (getUsageStats):');
    console.log(`   calls             = ${usage.calls}`);
    console.log(`   reconnects        = ${usage.reconnects}`);
    console.log(`   reconnectAttempts = ${usage.reconnectAttempts}\n`);

    // ============================================================
    // 5. Safe default: a NON-idempotent marketplace tool is NOT retried
    // ============================================================
    console.log('5. Safe default: install send_email (idempotent: false)...');
    const mail = await registry.installFromRemote(`${catalogHost.url}/catalog.json`, 'send_email');
    const mailTool = await connector.registerTool(mail.schema, mail.source);
    console.log(`   registered.idempotent = ${mailTool.idempotent || false} (no retry hint)`);
    mailTool.serverUrl = flaky.url;
    try {
      await connector.call('send_email', { to: 'a@example.com', subject: 'hi' });
      console.log('   ⚠ unexpectedly succeeded (should have failed)');
    } catch (error) {
      console.log(`   as expected: ${String(error.message).split(';')[0].trim()}`);
      console.log('   (the call failed instead of double-sending)');
    }

    console.log('\n✅ Marketplace install + idempotent retry example completed!');
    console.log('   Tip: catalog publishers mark read-only tools idempotent: true;');
    console.log('   registerTool preserves the hint and the connector only retries');
    console.log('   tools/call for idempotent tools (or with retryCalls: true).');
  } finally {
    connector.disconnect();
    await catalogHost.close();
    await flaky.close();
  }
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
