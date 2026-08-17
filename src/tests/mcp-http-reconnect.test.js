/**
 * MCP HTTP Auto-Reconnect Tests
 *
 * Verifies that the Streamable HTTP transport recovers from transient
 * failures (HTTP 5xx, connection drops) with the same policy as the
 * stdio transport:
 *   - read-only requests (initialize, tools/list) are always re-issued;
 *   - `tools/call` is re-issued only when the call is marked idempotent
 *     or the client has `retryCalls: true` (prevents double-execution
 *     of side-effecting tools);
 *   - reconnect telemetry is exposed via getReconnectStats() and
 *     aggregated by Connector.getUsageStats().
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';

import { MCPClient } from '../mcp/mcp-client.js';
import { Connector } from '../connectors/connector.js';

const TOOL_SCHEMA = {
  name: 'flaky_tool',
  description: 'A tool behind a flaky endpoint',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' } }
  }
};

/**
 * Start an MCP server that fails selected methods with HTTP 5xx a
 * configured number of times before succeeding.
 *
 * @param {object} options - Server options
 * @param {object} [options.failures={}] - { 'tools/list': N, 'tools/call': N }
 *   number of 500s to emit for each method before success
 * @param {boolean} [options.streamCalls=false] - Answer tools/call as SSE
 * @param {boolean} [options.idempotentTool=false] - Mark the tool idempotent
 * @returns {Promise<{ url: string, close: Function, requests: Array }>}
 */
function startFlakyMCPServer(options = {}) {
  const { failures = {}, streamCalls = false, idempotentTool = false } = options;
  return new Promise(resolve => {
    const requests = [];
    const remaining = { ...failures };
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let payload;
        try {
          payload = JSON.parse(body);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'parse error' } }));
          return;
        }
        requests.push({ method: payload.method, id: payload.id, accept: req.headers.accept || '' });

        const failWith500 = () => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code: -32000, message: 'server hiccup' } }));
        };

        if (payload.method === 'initialize') {
          if ((remaining['initialize'] || 0) > 0) {
            remaining['initialize'] -= 1;
            return failWith500();
          }
          return jsonResponse(res, payload.id, {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'flaky-mcp', version: '1.0.0' }
          });
        }

        if (payload.method === 'tools/list') {
          if ((remaining['tools/list'] || 0) > 0) {
            remaining['tools/list'] -= 1;
            return failWith500();
          }
          return jsonResponse(res, payload.id, {
            tools: [idempotentTool ? { ...TOOL_SCHEMA, idempotent: true } : TOOL_SCHEMA]
          });
        }

        if (payload.method === 'tools/call') {
          if ((remaining['tools/call'] || 0) > 0) {
            remaining['tools/call'] -= 1;
            return failWith500();
          }
          if (streamCalls && (req.headers.accept || '').includes('text/event-stream')) {
            return streamCallResponse(res, payload);
          }
          return jsonResponse(res, payload.id, {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, id: payload.params.arguments.id }) }]
          });
        }

        return jsonResponse(res, payload.id, {}, -32601, 'method not found');
      });
    });

    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise(r => {
          server.closeAllConnections?.();
          server.close(r);
        })
      });
    });
  });
}

/**
 * Write a plain JSON-RPC response.
 *
 * @param {object} res - ServerResponse
 * @param {number|string} id - Request id
 * @param {object} result - Result payload
 */
function jsonResponse(res, id, result) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

/**
 * Stream a tools/call response as SSE (progress + final result).
 *
 * @param {object} res - ServerResponse
 * @param {object} payload - JSON-RPC request payload
 */
function streamCallResponse(res, payload) {
  const token = payload.params._meta?.progressToken || 'tok';
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  res.write(`event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: token, progress: 50, total: 100 }
  })}\n\n`);
  res.write(`event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0',
    id: payload.id,
    result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, id: payload.params.arguments.id }) }] }
  })}\n\n`);
  res.end();
}

describe('MCPClient HTTP auto-reconnect', () => {
  let host;
  let client;

  after(async () => {
    if (client) await client.close();
    if (host) await host.close();
  });

  it('should retry a transient 5xx on tools/list (read-only always retried)', async () => {
    host = await startFlakyMCPServer({ failures: { 'tools/list': 1 } });
    client = new MCPClient(host.url, { timeoutMs: 5000, maxRetries: 2, retryDelayMs: 5 });

    const tools = await client.listTools();
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].name, 'flaky_tool');

    // One failed tools/list + one success; the retry re-ran the handshake
    const listCalls = host.requests.filter(r => r.method === 'tools/list');
    const initCalls = host.requests.filter(r => r.method === 'initialize');
    assert.strictEqual(listCalls.length, 2);
    assert.strictEqual(initCalls.length, 2);

    const stats = client.getReconnectStats();
    assert.strictEqual(stats.reconnectAttempts, 1);
    assert.strictEqual(stats.reconnects, 1);
    assert.strictEqual(stats.maxRetries, 2);
  });

  it('should retry a transient 5xx on initialize', async () => {
    await host.close();
    host = await startFlakyMCPServer({ failures: { initialize: 1 } });
    client = new MCPClient(host.url, { timeoutMs: 5000, maxRetries: 2, retryDelayMs: 5 });

    await client.initialize();
    const stats = client.getReconnectStats();
    assert.strictEqual(stats.reconnectAttempts, 1);
    assert.strictEqual(stats.reconnects, 1);
  });

  it('should NOT retry a non-idempotent tools/call', async () => {
    await host.close();
    host = await startFlakyMCPServer({ failures: { 'tools/call': 1 } });
    client = new MCPClient(host.url, { timeoutMs: 5000, maxRetries: 2, retryDelayMs: 5 });

    await assert.rejects(
      client.callTool('flaky_tool', { id: 'x' }),
      /HTTP 500/
    );

    const callCalls = host.requests.filter(r => r.method === 'tools/call');
    assert.strictEqual(callCalls.length, 1);
    const stats = client.getReconnectStats();
    assert.strictEqual(stats.reconnectAttempts, 0);
    assert.strictEqual(stats.reconnects, 0);
  });

  it('should retry an idempotent tools/call', async () => {
    await host.close();
    host = await startFlakyMCPServer({ failures: { 'tools/call': 1 } });
    client = new MCPClient(host.url, { timeoutMs: 5000, maxRetries: 2, retryDelayMs: 5 });

    const result = await client.callTool('flaky_tool', { id: 'x' }, { idempotent: true });
    assert.strictEqual(result.isError, false);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { ok: true, id: 'x' });

    const callCalls = host.requests.filter(r => r.method === 'tools/call');
    assert.strictEqual(callCalls.length, 2);
    const stats = client.getReconnectStats();
    assert.strictEqual(stats.reconnectAttempts, 1);
    assert.strictEqual(stats.reconnects, 1);
  });

  it('should retry non-idempotent calls when retryCalls is enabled', async () => {
    await host.close();
    host = await startFlakyMCPServer({ failures: { 'tools/call': 1 } });
    client = new MCPClient(host.url, {
      timeoutMs: 5000,
      maxRetries: 2,
      retryDelayMs: 5,
      retryCalls: true
    });

    const result = await client.callTool('flaky_tool', { id: 'legacy' });
    assert.strictEqual(result.isError, false);

    const callCalls = host.requests.filter(r => r.method === 'tools/call');
    assert.strictEqual(callCalls.length, 2);
    assert.strictEqual(client.getReconnectStats().reconnects, 1);
  });

  it('should retry a 5xx before an SSE streaming call starts', async () => {
    await host.close();
    host = await startFlakyMCPServer({ failures: { 'tools/call': 1 }, streamCalls: true });
    client = new MCPClient(host.url, { timeoutMs: 5000, maxRetries: 2, retryDelayMs: 5 });

    const progress = [];
    const result = await client.callToolStreaming('flaky_tool', { id: 's1' }, {
      onProgress: p => progress.push(p)
    }, { idempotent: true });

    assert.strictEqual(result.isError, false);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { ok: true, id: 's1' });
    assert.strictEqual(progress.length, 1);
    assert.strictEqual(client.getReconnectStats().reconnects, 1);
  });

  it('should treat a network-level failure (TypeError) as retryable', async () => {
    await host.close();
    host = await startFlakyMCPServer();
    client = new MCPClient(host.url, { timeoutMs: 5000, maxRetries: 2, retryDelayMs: 5 });

    // Wrap fetch: throw a network-style TypeError on the first tools/list
    const realFetch = globalThis.fetch;
    let dropped = false;
    client.fetchImpl = async (...args) => {
      if (!dropped) {
        dropped = true;
        throw new TypeError('fetch failed: connection refused');
      }
      return realFetch(...args);
    };

    const tools = await client.listTools();
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(client.getReconnectStats().reconnects, 1);
  });
});

describe('Connector HTTP MCP reconnect', () => {
  let host;
  let connector;

  after(async () => {
    if (connector) connector.disconnect();
    if (host) await host.close();
  });

  it('should recover a remote call when the tool is idempotent and report telemetry', async () => {
    host = await startFlakyMCPServer({ failures: { 'tools/call': 1 }, idempotentTool: true });
    connector = new Connector({ maxRetries: 2, retryDelayMs: 5, cliTimeoutMs: 5000 });
    await connector.connect('mcp', { serverUrl: host.url, name: 'remote' });

    const tool = connector.getTool('remote_flaky_tool');
    assert.ok(tool);
    assert.strictEqual(tool.idempotent, true);

    const result = await connector.call('remote_flaky_tool', { id: 'r1' });
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.data, { ok: true, id: 'r1' });

    const stats = connector.getUsageStats();
    assert.strictEqual(stats.reconnects, 1);
    assert.strictEqual(stats.reconnectAttempts, 1);
    // Streamed counter stays 0 for a plain (non-streaming) call
    assert.strictEqual(stats.byTool.remote_flaky_tool.streamedCalls, 0);
    assert.strictEqual(stats.byTool.remote_flaky_tool.calls, 1);
  });

  it('should surface streamedCalls for streaming calls', async () => {
    await host.close();
    host = await startFlakyMCPServer({ streamCalls: true, idempotentTool: true });
    connector = new Connector({ maxRetries: 2, retryDelayMs: 5, cliTimeoutMs: 5000 });
    await connector.connect('mcp', { serverUrl: host.url, name: 'remote' });

    const progress = [];
    const result = await connector.callStreaming('remote_flaky_tool', { id: 'r2' }, {
      onProgress: p => progress.push(p)
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.streamed, true);
    assert.strictEqual(progress.length, 1);

    const stats = connector.getUsageStats();
    assert.strictEqual(stats.byTool.remote_flaky_tool.streamedCalls, 1);
    // Progress notifications were recorded as partial token events
    const tokenReport = connector.getTokenUsageReport();
    assert.strictEqual(tokenReport.streamedCalls, 1);
    assert.ok(tokenReport.progressEvents >= 1);
    assert.ok(tokenReport.byTool.remote_flaky_tool.progressEvents >= 1);
  });

  it('should retry a marketplace-installed tool wired to a flaky remote server (lazy client)', async () => {
    // Marketplace flow: the tool is registered at runtime from a raw
    // schema carrying the idempotent hint (as installFromRemote returns)
    // and wired to its hosting endpoint afterwards. No connect()-time
    // HTTP client exists, so the first call creates the MCP client
    // lazily from the connector's execOptions (maxRetries etc.).
    await host.close();
    host = await startFlakyMCPServer({ failures: { 'tools/call': 1 } });
    connector = new Connector({ maxRetries: 2, retryDelayMs: 5, cliTimeoutMs: 5000 });
    await connector.connect('mcp', { tools: [] });

    const registered = await connector.registerTool({ ...TOOL_SCHEMA, idempotent: true }, 'mcp');
    assert.strictEqual(registered.idempotent, true);
    registered.serverUrl = host.url;

    const result = await connector.call('flaky_tool', { id: 'mkt' });
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.data, { ok: true, id: 'mkt' });

    const stats = connector.getUsageStats();
    assert.strictEqual(stats.reconnects, 1);
    assert.strictEqual(stats.reconnectAttempts, 1);
  });
});
