/**
 * Real External MCP Server Example (Tool Fabric 1.0)
 *
 * Connects to a REAL MCP server through BOTH transports:
 *   1. Streamable HTTP (remote endpoint)
 *   2. stdio (local spawned command)
 *
 * The endpoint / command are read from environment variables so the
 * example works against any real server:
 *
 *   TOOLFABRIC_MCP_HTTP_URL   - remote HTTP MCP endpoint (e.g. https://...)
 *   TOOLFABRIC_MCP_STDIO_CMD  - local stdio command (e.g. "npx -y @modelcontextprotocol/server-everything")
 *
 * When the variables are not set, the example spins up local reference
 * MCP servers (HTTP + stdio) so the full flow can be exercised
 * offline; the same code path runs either way.
 */

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { Connector } from '../src/index.js';

/**
 * Start a minimal real HTTP MCP server exposing `echo`.
 */
async function startHTTPMCPServer() {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      let result;
      if (payload.method === 'initialize') {
        result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'local-http-mcp' } };
      } else if (payload.method === 'tools/list') {
        result = {
          tools: [{
            name: 'echo',
            description: 'Echo a message',
            inputSchema: {
              type: 'object',
              properties: { message: { type: 'string' } },
              required: ['message']
            }
          }]
        };
      } else if (payload.method === 'tools/call') {
        result = {
          content: [{ type: 'text', text: JSON.stringify({ via: 'local-http-mcp', ...payload.params.arguments }) }]
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

/**
 * Real stdio MCP server script (spawned via `node -e`).
 */
const STDIO_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  let result;
  if (msg.method === 'initialize') {
    result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'local-stdio-mcp' } };
  } else if (msg.method === 'tools/list') {
    result = { tools: [{ name: 'echo', description: 'Echo a message', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } }] };
  } else if (msg.method === 'tools/call') {
    result = { content: [{ type: 'text', text: JSON.stringify({ via: 'local-stdio-mcp', ...msg.params.arguments }) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`;

/**
 * Detect whether this environment allows spawning with piped stdio
 * (some sandboxes deny it with EPERM; the example degrades gracefully).
 */
function canSpawnWithPipes() {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch {
      resolve(false);
      return;
    }
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
    setTimeout(() => resolve(false), 3000).unref?.();
  });
}

async function main() {
  console.log('🚀 Tool Fabric 1.0 - Real External MCP Server Example\n');

  const httpUrl = process.env.TOOLFABRIC_MCP_HTTP_URL;
  const stdioCmd = process.env.TOOLFABRIC_MCP_STDIO_CMD;
  const spawnOk = await canSpawnWithPipes();
  let httpHost = null;

  const connector = new Connector({ cliTimeoutMs: 15000 });
  try {
    // ============================================================
    // 1. HTTP transport
    // ============================================================
    if (httpUrl) {
      console.log(`1. Connecting to EXTERNAL HTTP MCP server: ${httpUrl}`);
    } else {
      httpHost = await startHTTPMCPServer();
      console.log(`1. No TOOLFABRIC_MCP_HTTP_URL set — using local HTTP MCP reference server: ${httpHost.url}`);
    }
    await connector.connect('mcp', {
      serverUrl: httpUrl || httpHost.url,
      name: 'http'
    });
    console.log(`   Tools: ${connector.getToolNames().join(', ')}`);
    const httpResult = await connector.call('http_echo', { message: 'hello over HTTP' });
    console.log(`   Call: ${JSON.stringify(httpResult.data)}\n`);

    // ============================================================
    // 2. stdio transport
    // ============================================================
    if (!spawnOk) {
      console.log('2. Skipping stdio transport: this environment blocks child-process pipes (EPERM).');
    } else {
      let stdioConfig;
      if (stdioCmd) {
        const tokens = stdioCmd.trim().split(/\s+/);
        stdioConfig = { command: tokens[0], args: tokens.slice(1) };
        console.log(`2. Connecting to EXTERNAL stdio MCP server: ${stdioCmd}`);
      } else {
        stdioConfig = { command: process.execPath, args: ['-e', STDIO_SERVER_SCRIPT] };
        console.log('2. No TOOLFABRIC_MCP_STDIO_CMD set — using local stdio MCP reference server (node -e)');
      }
      await connector.connect('mcp', {
        command: stdioConfig.command,
        args: stdioConfig.args,
        name: 'stdio'
      });
      console.log(`   Tools: ${connector.getToolNames().join(', ')}`);
      const stdioResult = await connector.call('stdio_echo', { message: 'hello over stdio' });
      console.log(`   Call: ${JSON.stringify(stdioResult.data)}\n`);
    }

    // ============================================================
    // 3. Streaming demo (HTTP + stdio transports)
    // ============================================================
    // callStreaming() now works for BOTH transports: HTTP tools stream
    // over SSE (text/event-stream), stdio tools over notifications.
    const progress = [];

    const streamHTTP = await connector.callStreaming('http_echo', { message: 'stream over http' }, {
      onProgress: p => progress.push(p)
    });
    console.log('3. callStreaming() over HTTP:');
    console.log(`   streamed = ${streamHTTP.streamed}`);
    console.log(`   result   = ${JSON.stringify(streamHTTP.data)}\n`);

    if (spawnOk) {
      const stdioProgress = [];
      const result = await connector.callStreaming('stdio_echo', { message: 'stream me' }, {
        onProgress: p => stdioProgress.push(p),
        onNotification: n => {
          if (n.method === 'notifications/message') progress.push(n.params);
        }
      });
      console.log('4. callStreaming() over stdio:');
      console.log(`   result: ${JSON.stringify(result.data)}`);
      console.log(`   notifications observed: ${progress.length}\n`);
    }

    console.log(`✅ Real MCP connection example completed!`);
    console.log(`   Tip: export TOOLFABRIC_MCP_HTTP_URL=https://your-server/mcp TOOLFABRIC_MCP_STDIO_CMD="npx -y your-server"`);
  } finally {
    connector.disconnect();
    if (httpHost) await httpHost.close();
  }
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
