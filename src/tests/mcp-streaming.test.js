/**
 * MCP HTTP Streaming Tests
 *
 * Verifies SSE (text/event-stream) streaming over the Streamable HTTP
 * transport: server notifications (progress) are dispatched in real time
 * while `callToolStreaming()` resolves with the final result, and
 * `Connector.callStreaming()` works for remote `serverUrl` MCP tools.
 *
 * The mock server writes SSE events with real inter-event delays so the
 * incremental stream parser is exercised (not just a fully-buffered body).
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';

import { MCPClient, createSSEParser } from '../mcp/mcp-client.js';
import { Connector } from '../connectors/connector.js';

/**
 * Start a real HTTP MCP server that streams tools/call responses as SSE.
 *
 * The server:
 *   - answers initialize / tools/list / tools/call via plain JSON;
 *   - for tools/call, when the request includes `Accept: text/event-stream`,
 *     writes the response as an SSE stream: two progress notifications
 *     (matching the _meta.progressToken) followed by the final result,
 *     with real delays between events.
 *
 * @param {object} options - Server options
 * @param {boolean} [options.streamCalls=true] - Stream tools/call as SSE
 * @returns {Promise<{ url: string, close: Function, requests: Array }>}
 */
function startStreamingMCPServer(options = {}) {
  const { streamCalls = true } = options;
  return new Promise(resolve => {
    const requests = [];
    const server = createHTTPHandlerServer((payload, req, res) => {
      requests.push({ method: payload.method, id: payload.id });

      if (payload.method === 'initialize') {
        return jsonResponse(res, payload.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'stream-mcp', version: '1.0.0' }
        });
      }

      if (payload.method === 'tools/list') {
        return jsonResponse(res, payload.id, {
          tools: [{
            name: 'long_task',
            description: 'A task that streams progress',
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'string' } },
              required: ['id']
            }
          }]
        });
      }

      if (payload.method === 'tools/call') {
        if (streamCalls && (req.headers.accept || '').includes('text/event-stream')) {
          return streamCallResponse(res, payload);
        }
        return jsonResponse(res, payload.id, {
          content: [{ type: 'text', text: JSON.stringify({ done: true, id: payload.params.arguments.id }) }]
        });
      }

      return jsonResponse(res, payload.id, {}, -32601, 'method not found');
    });

    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise(r => {
          // Destroy any lingering keep-alive sockets so close() is fast
          server.closeAllConnections?.();
          server.close(r);
        })
      });
    });
  });
}

/**
 * Shared HTTP server plumbing (request body collection + routing).
 *
 * @param {Function} handler - (payload, req, res) => void
 * @returns {import('node:http').Server}
 */
function createHTTPHandlerServer(handler) {
  return http.createServer((req, res) => {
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
      handler(payload, req, res);
    });
  });
}

/**
 * Write a plain JSON-RPC response.
 *
 * @param {object} res - ServerResponse
 * @param {number|string} id - Request id
 * @param {object} result - Result payload
 * @param {number} [code] - Optional JSON-RPC error code
 * @param {string} [message] - Optional JSON-RPC error message
 */
function jsonResponse(res, id, result, code, message) {
  const body = code !== undefined
    ? { jsonrpc: '2.0', id, error: { code, message } }
    : { jsonrpc: '2.0', id, result };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Stream a tools/call response as SSE with inter-event delays.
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

  const events = [
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: token, progress: 50, total: 100, message: 'halfway' }
    },
    {
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', data: 'working on it' }
    },
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: token, progress: 100, total: 100 }
    },
    {
      jsonrpc: '2.0',
      id: payload.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ done: true, id: payload.params.arguments.id }) }]
      }
    }
  ];

  let i = 0;
  const writeNext = () => {
    if (i >= events.length) {
      res.end();
      return;
    }
    const event = events[i++];
    res.write(`event: message\ndata: ${JSON.stringify(event)}\n\n`);
    setTimeout(writeNext, 5); // real inter-event delay
  };
  setTimeout(writeNext, 5);
}

describe('createSSEParser', () => {
  it('should emit events incrementally across chunk boundaries', () => {
    const events = [];
    const parser = createSSEParser(data => events.push(data));

    parser.push('event: message\ndata: {"a":1}\n');
    parser.push('\nevent: message\ndata: {"b":2}\n\n');
    parser.flush();

    assert.strictEqual(events.length, 2);
    assert.deepStrictEqual(JSON.parse(events[0]), { a: 1 });
    assert.deepStrictEqual(JSON.parse(events[1]), { b: 2 });
  });

  it('should join multi-line data payloads', () => {
    const events = [];
    const parser = createSSEParser(data => events.push(data));
    parser.push('data: line1\ndata: line2\n\n');
    parser.flush();
    assert.deepStrictEqual(events, ['line1\nline2']);
  });

  it('should emit a trailing unterminated event on flush', () => {
    const events = [];
    const parser = createSSEParser(data => events.push(data));
    parser.push('data: {"x":1}');
    parser.flush();
    assert.strictEqual(events.length, 1);
    assert.deepStrictEqual(JSON.parse(events[0]), { x: 1 });
  });
});

describe('MCPClient.callToolStreaming (SSE)', () => {
  let host;
  let client;

  after(async () => {
    if (client) await client.close();
    if (host) await host.close();
  });

  it('should stream progress notifications then resolve with the final result', async () => {
    host = await startStreamingMCPServer();
    client = new MCPClient(host.url, { timeoutMs: 5000 });

    const progress = [];
    const notifications = [];

    const result = await client.callToolStreaming('long_task', { id: 'abc' }, {
      onProgress: p => progress.push(p),
      onNotification: n => notifications.push(n)
    });

    // Final result identical to a regular call
    assert.strictEqual(result.isError, false);
    assert.strictEqual(result.content.length, 1);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { done: true, id: 'abc' });

    // Both progress notifications arrived (matching _meta.progressToken)
    assert.strictEqual(progress.length, 2);
    assert.strictEqual(progress[0].progress, 50);
    assert.strictEqual(progress[0].total, 100);
    assert.strictEqual(progress[1].progress, 100);

    // notifications/message forwarded to per-call listener
    assert.ok(notifications.some(n => n.method === 'notifications/message'));
  });

  it('should fall back to buffered JSON when the server does not stream', async () => {
    await host.close();
    host = await startStreamingMCPServer({ streamCalls: false });
    client = new MCPClient(host.url, { timeoutMs: 5000 });

    const result = await client.callToolStreaming('long_task', { id: 'buffered' });
    assert.strictEqual(result.isError, false);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { done: true, id: 'buffered' });
  });
});

describe('Connector.callStreaming over HTTP MCP', () => {
  let host;
  let connector;

  after(async () => {
    if (connector) connector.disconnect();
    if (host) await host.close();
  });

  it('should stream a remote serverUrl tool and mark it streamed', async () => {
    host = await startStreamingMCPServer();
    connector = new Connector({ cliTimeoutMs: 5000 });
    await connector.connect('mcp', { serverUrl: host.url, name: 'remote' });

    const progress = [];
    const result = await connector.callStreaming('remote_long_task', { id: 'x1' }, {
      onProgress: p => progress.push(p)
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.streamed, true);
    assert.strictEqual(result.serverUrl, host.url);
    assert.deepStrictEqual(result.data, { done: true, id: 'x1' });
    assert.strictEqual(progress.length, 2);
  });

  it('should fall back to plain call for non-MCP tools', async () => {
    connector = new Connector();
    await connector.connect('mcp', {
      tools: [{ name: 'inline_tool', description: 'Inline', inputSchema: { type: 'object', properties: {} } }]
    });
    const result = await connector.callStreaming('inline_tool', {}, { onProgress: () => {} });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.streamed, undefined);
  });
});

describe('MCPClient.callToolStreaming error paths', () => {
  let servers = [];

  after(async () => {
    for (const s of servers) {
      if (s) await s.close();
    }
    servers = [];
  });

  it('should reject when the stream contains a JSON-RPC error', async () => {
    const server = await startErrorStreamingServer();
    servers.push(server);
    const client = new MCPClient(server.url, { timeoutMs: 5000 });
    await assert.rejects(client.callToolStreaming('long_task', { id: 'e1' }), /MCP error -32000/);
    await client.close();
  });

  it('should reject when the stream closes without a response', async () => {
    const server = await startEmptyStreamServer();
    servers.push(server);
    const client = new MCPClient(server.url, { timeoutMs: 5000 });
    await assert.rejects(
      client.callToolStreaming('long_task', { id: 'e2' }),
      /closed the stream without a response/
    );
    await client.close();
  });

  it('should dispatch to the client-level onNotification callback', async () => {
    const server = await startStreamingMCPServer();
    servers.push(server);
    const notifications = [];
    const client = new MCPClient(server.url, {
      timeoutMs: 5000,
      onNotification: n => notifications.push(n)
    });
    await client.callToolStreaming('long_task', { id: 'n1' });
    assert.ok(notifications.some(n => n.method === 'notifications/progress'));
    await client.close();
  });
});

/**
 * Start a server that streams an SSE error as the final message.
 *
 * @returns {Promise<{ url: string, close: Function }>}
 */
function startErrorStreamingServer() {
  return new Promise(resolve => {
    const server = createHTTPHandlerServer((payload, req, res) => {
      if (payload.method === 'initialize') {
        return jsonResponse(res, payload.id, {
          protocolVersion: '2025-06-18',
          capabilities: {},
          serverInfo: { name: 'err-mcp' }
        });
      }
      if (payload.method === 'tools/list') {
        return jsonResponse(res, payload.id, {
          tools: [{ name: 'long_task', description: 'T', inputSchema: { type: 'object', properties: {} } }]
        });
      }
      if (payload.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          error: { code: -32000, message: 'tool exploded' }
        })}\n\n`);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => {
        server.closeAllConnections?.();
        server.close(r);
      }) });
    });
  });
}

/**
 * Start a server that streams SSE but never sends a final response.
 *
 * @returns {Promise<{ url: string, close: Function }>}
 */
function startEmptyStreamServer() {
  return new Promise(resolve => {
    const server = createHTTPHandlerServer((payload, req, res) => {
      if (payload.method === 'initialize') {
        return jsonResponse(res, payload.id, {
          protocolVersion: '2025-06-18',
          capabilities: {},
          serverInfo: { name: 'empty-mcp' }
        });
      }
      if (payload.method === 'tools/list') {
        return jsonResponse(res, payload.id, {
          tools: [{ name: 'long_task', description: 'T', inputSchema: { type: 'object', properties: {} } }]
        });
      }
      if (payload.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"still working"}}\n\n');
        // Stream stays open then closes without a final result
        setTimeout(() => res.end(), 20);
      }
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => {
        server.closeAllConnections?.();
        server.close(r);
      }) });
    });
  });
}
