/**
 * Remote MCP Server Example (Tool Fabric 1.0)
 *
 * Demonstrates real MCP execution over the Streamable HTTP transport:
 *   1. A minimal MCP server is started on localhost (JSON-RPC 2.0)
 *   2. The Connector connects via `serverUrl`, performs the initialize
 *      handshake and discovers the server's tools
 *   3. Tool calls are routed to the real server via `tools/call`
 *   4. Session-level token usage is reported automatically
 *
 * Note: the example embeds its own mock MCP server so it runs offline.
 * Point `serverUrl` at any real MCP Streamable HTTP endpoint to use a
 * live server instead.
 */

import http from 'node:http';
import { connect } from '../src/index.js';

/**
 * Start a tiny MCP Streamable HTTP server on an ephemeral port.
 *
 * @returns {Promise<{ url: string, close: Function }>}
 */
async function startMockMCPServer() {
  const tools = [
    {
      name: 'add_numbers',
      description: 'Add two numbers together',
      inputSchema: {
        type: 'object',
        properties: {
          a: { type: 'number', description: 'First number' },
          b: { type: 'number', description: 'Second number' }
        },
        required: ['a', 'b']
      }
    },
    {
      name: 'reverse_text',
      description: 'Reverse a string',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text']
      }
    }
  ];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      let result;

      if (payload.method === 'initialize') {
        result = {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'demo-mcp', version: '1.0.0' }
        };
      } else if (payload.method === 'tools/list') {
        result = { tools };
      } else if (payload.method === 'tools/call') {
        const args = payload.params.arguments || {};
        if (payload.params.name === 'add_numbers') {
          result = { content: [{ type: 'text', text: String(args.a + args.b) }] };
        } else if (payload.params.name === 'reverse_text') {
          result = { content: [{ type: 'text', text: args.text.split('').reverse().join('') }] };
        } else {
          result = { content: [{ type: 'text', text: `unknown tool: ${payload.params.name}` }], isError: true };
        }
      } else {
        res.writeHead(400);
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

async function main() {
  console.log('🚀 Tool Fabric 1.0 - Remote MCP Server Example\n');

  // ============================================================
  // 1. Start the MCP server and connect over HTTP
  // ============================================================
  const mock = await startMockMCPServer();
  console.log(`1. Mock MCP server listening at ${mock.url}\n`);

  const connector = await connect('mcp', {
    serverUrl: mock.url,
    name: 'demo'
  });

  console.log(`2. Connected. Tool count: ${connector.getToolCount()}`);
  console.log(`   Tools: ${connector.getToolNames().join(', ')}\n`);

  // ============================================================
  // 2. Call the remote tools (real JSON-RPC round-trips)
  // ============================================================
  const sum = await connector.call('demo_add_numbers', { a: 40, b: 2 });
  console.log('3. Remote call demo_add_numbers(40, 2)');
  console.log(`   → data: ${JSON.stringify(sum.data)} (success: ${sum.success})\n`);

  const reversed = await connector.call('demo_reverse_text', { text: 'tool-fabric' });
  console.log('4. Remote call demo_reverse_text("tool-fabric")');
  console.log(`   → data: ${JSON.stringify(reversed.data)} (success: ${reversed.success})\n`);

  // ============================================================
  // 3. Required-argument validation still applies remotely
  // ============================================================
  console.log('5. Remote validation: call demo_add_numbers() without args');
  try {
    await connector.call('demo_add_numbers', {});
    console.log('   → unexpectedly succeeded');
  } catch (error) {
    console.log(`   → rejected: ${error.message}`);
  }

  // ============================================================
  // 4. Session-level token usage report
  // ============================================================
  console.log('\n6. Token usage report:');
  console.log(`   ${JSON.stringify(connector.getTokenUsageReport(), null, 2)}`);

  connector.disconnect();
  await mock.close();

  console.log('\n✅ Remote MCP example completed!');
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
