/**
 * MCP Client Tests
 *
 * Spins up a real local HTTP server implementing the MCP Streamable
 * HTTP (JSON-RPC) protocol and verifies the client handshake, tool
 * listing, tool calling, session headers and error handling end-to-end
 * over the network.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';

import { MCPClient, parseSSE, extractRPCResponse } from '../mcp/mcp-client.js';

/**
 * Create a mock MCP server.
 *
 * Supports JSON responses; when `sse: true` the same payloads are
 * wrapped in text/event-stream format.
 *
 * @param {object} options - Server options
 * @param {boolean} [options.sse=false] - Respond with SSE framing
 * @param {Array} [options.tools] - Tool list for tools/list
 * @param {boolean} [options.requireSession=false] - Reject requests without session header
 * @returns {Promise<{ url: string, close: Function, requests: Array }>}
 */
async function startMockMCPServer(options = {}) {
  const {
    sse = false,
    tools = [
      {
        name: 'get_weather',
        description: 'Get weather for a city',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city']
        }
      },
      {
        name: 'get_time',
        description: 'Get current time in a timezone',
        inputSchema: {
          type: 'object',
          properties: { timezone: { type: 'string' } }
        }
      }
    ],
    requireSession = false
  } = options;

  const requests = [];
  let sessionIssued = false;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'parse error' } }));
        return;
      }

      requests.push({ method: payload.method, id: payload.id, sessionId: req.headers['mcp-session-id'] || null });

      if (requireSession && payload.method !== 'initialize' && !req.headers['mcp-session-id']) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code: -32000, message: 'missing session' } }));
        return;
      }

      let result;
      if (payload.method === 'initialize') {
        result = {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-mcp', version: '1.0.0' }
        };
      } else if (payload.method === 'tools/list') {
        result = { tools };
      } else if (payload.method === 'tools/call') {
        const tool = tools.find(t => t.name === payload.params.name);
        if (!tool) {
          result = { content: [{ type: 'text', text: `unknown tool: ${payload.params.name}` }], isError: true };
        } else if (payload.params.name === 'get_weather') {
          result = {
            content: [{ type: 'text', text: JSON.stringify({ city: payload.params.arguments.city, temp: 21 }) }]
          };
        } else {
          result = {
            content: [{ type: 'text', text: JSON.stringify({ timezone: payload.params.arguments.timezone }) }]
          };
        }
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code: -32601, message: 'method not found' } }));
        return;
      }

      const message = { jsonrpc: '2.0', id: payload.id, result };
      const headers = { 'Content-Type': 'application/json' };
      let outBody = JSON.stringify(message);

      // Issue session id on initialize
      if (payload.method === 'initialize' && !sessionIssued) {
        headers['Mcp-Session-Id'] = 'mock-session-123';
        sessionIssued = true;
      }

      if (sse) {
        headers['Content-Type'] = 'text/event-stream';
        outBody = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
      }

      res.writeHead(200, headers);
      res.end(outBody);
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

describe('MCPClient', () => {
  let mock;
  let client;

  beforeEach(async () => {
    mock = await startMockMCPServer();
    client = new MCPClient(mock.url);
  });

  afterEach(async () => {
    await mock.close();
    await client.close();
  });

  it('should initialize and capture session id', async () => {
    const info = await client.initialize();
    assert.strictEqual(info.serverInfo.name, 'mock-mcp');
    assert.strictEqual(info.protocolVersion, '2025-06-18');
    assert.strictEqual(client.sessionId, 'mock-session-123');
    assert.strictEqual(client.initialized, true);
  });

  it('should list tools from the server', async () => {
    const tools = await client.listTools();
    assert.strictEqual(tools.length, 2);
    assert.strictEqual(tools[0].name, 'get_weather');
    assert.ok(tools[0].inputSchema.properties.city);
  });

  it('should call a tool and return structured content', async () => {
    const result = await client.callTool('get_weather', { city: 'Berlin' });
    assert.strictEqual(result.isError, false);
    assert.strictEqual(result.content.length, 1);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { city: 'Berlin', temp: 21 });

    // extractText convenience
    const text = client.extractText(result);
    assert.ok(text.includes('Berlin'));
  });

  it('should mark unknown tools as errors', async () => {
    const result = await client.callTool('nope', {});
    assert.strictEqual(result.isError, true);
  });

  it('should handle SSE (text/event-stream) responses', async () => {
    await mock.close();
    mock = await startMockMCPServer({ sse: true });
    client = new MCPClient(mock.url);

    const tools = await client.listTools();
    assert.strictEqual(tools.length, 2);
    assert.strictEqual(tools[1].name, 'get_time');
  });

  it('should send the session id header on subsequent requests', async () => {
    await mock.close();
    mock = await startMockMCPServer({ requireSession: true });
    client = new MCPClient(mock.url);

    const tools = await client.listTools();
    assert.strictEqual(tools.length, 2);

    // Verify the second request carried the session header
    const listRequest = mock.requests.find(r => r.method === 'tools/list');
    assert.strictEqual(listRequest.sessionId, 'mock-session-123');
  });

  it('should throw a descriptive error for HTTP failures', async () => {
    await mock.close();
    const server = http.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));

    const badClient = new MCPClient(`http://127.0.0.1:${port}`, { timeoutMs: 1000 });
    await assert.rejects(badClient.initialize(), /ECONNREFUSED|timed out|fetch failed/i);
  });

  it('should throw on invalid serverUrl', () => {
    assert.throws(() => new MCPClient(''), /serverUrl is required/);
  });

  it('should throw on HTTP error status codes', async () => {
    await mock.close();
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const errClient = new MCPClient(`http://127.0.0.1:${port}`);
    await assert.rejects(errClient.initialize(), /HTTP 500/);
    await new Promise(resolve => server.close(resolve));
  });

  it('should throw on non-string serverUrl', () => {
    assert.throws(() => new MCPClient(42), /serverUrl is required/);
  });

  it('should throw a descriptive error for JSON-RPC error responses', async () => {
    await mock.close();
    // Server that answers with a JSON-RPC error object
    mock = await startMockMCPServerWithError();
    client = new MCPClient(mock.url);

    await assert.rejects(client.listTools(), /MCP error -32601.*method not found/);
  });

  it('should time out when the server never responds', async () => {
    await mock.close();
    const server = http.createServer(() => { /* never respond */ });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const slowClient = new MCPClient(`http://127.0.0.1:${port}`, { timeoutMs: 200 });
    await assert.rejects(slowClient.initialize(), /timed out/);
    await new Promise(resolve => server.close(resolve));
  });

  it('close() should reset session state', async () => {
    await client.initialize();
    assert.strictEqual(client.sessionId, 'mock-session-123');
    await client.close();
    assert.strictEqual(client.sessionId, null);
    assert.strictEqual(client.initialized, false);
  });
});

/**
 * Start a mock MCP server that always responds with a JSON-RPC error.
 *
 * @returns {Promise<{ url: string, close: Function }>}
 */
async function startMockMCPServerWithError() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        error: { code: -32601, message: 'method not found' }
      }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

describe('MCP client helpers', () => {
  it('parseSSE should extract data payloads', () => {
    const sse = 'event: message\ndata: {"a":1}\n\nevent: message\ndata: {"b":2}\n\n';
    const payloads = parseSSE(sse);
    assert.strictEqual(payloads.length, 2);
    assert.deepStrictEqual(JSON.parse(payloads[0]), { a: 1 });
    assert.deepStrictEqual(JSON.parse(payloads[1]), { b: 2 });
  });

  it('extractRPCResponse should handle plain JSON', () => {
    const msg = { jsonrpc: '2.0', id: 3, result: { ok: true } };
    assert.deepStrictEqual(extractRPCResponse(JSON.stringify(msg), 3), msg);
  });

  it('extractRPCResponse should pass through object bodies', () => {
    const msg = { jsonrpc: '2.0', id: 3, result: { ok: true } };
    assert.deepStrictEqual(extractRPCResponse(msg, 3), msg);
    assert.strictEqual(extractRPCResponse(null, 3), null);
  });

  it('extractRPCResponse should pick the matching SSE payload', () => {
    const sse = [
      'event: message',
      'data: {"jsonrpc":"2.0","id":1,"result":{"a":1}}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","id":2,"result":{"b":2}}',
      '',
      ''
    ].join('\n');
    const found = extractRPCResponse(sse, 2);
    assert.deepStrictEqual(found.result, { b: 2 });
  });

  it('extractRPCResponse should return null for garbage', () => {
    assert.strictEqual(extractRPCResponse('not json at all', 1), null);
    assert.strictEqual(extractRPCResponse('', 1), null);
  });
});
