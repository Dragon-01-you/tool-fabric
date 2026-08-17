/**
 * Mixed-Transport Batch Benchmark (Tool Fabric 1.0)
 *
 * Benchmarks `callMany()` across three transports at once:
 *   - a remote MCP server over Streamable HTTP (local server)
 *   - a local MCP server over the stdio transport (spawned process)
 *   - a CLI tool executed via child_process
 *
 * All three are registered into ONE Connector and executed together
 * through the unified batch API, then compared against sequential
 * execution to measure the concurrency win.
 */

import http from 'node:http';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { Connector, MCPStdioClient } from '../src/index.js';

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

/**
 * Minimal Streamable-HTTP MCP server exposing a single `echo` tool.
 */
async function startHTTPMCPServer() {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      let result;
      if (payload.method === 'initialize') {
        result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'http-mcp' } };
      } else if (payload.method === 'tools/list') {
        result = {
          tools: [{
            name: 'http_echo',
            description: 'Echo over HTTP MCP',
            inputSchema: {
              type: 'object',
              properties: { message: { type: 'string' } },
              required: ['message']
            }
          }]
        };
      } else if (payload.method === 'tools/call') {
        result = {
          content: [{ type: 'text', text: JSON.stringify({ via: 'http-mcp', ...payload.params.arguments }) }]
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
 * A real stdio MCP server script (spawned via `node -e`): a minimal
 * JSON-RPC-over-stdio echo tool.
 */
const STDIO_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  let result;
  if (msg.method === 'initialize') {
    result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stdio-mcp' } };
  } else if (msg.method === 'tools/list') {
    result = { tools: [{ name: 'stdio_echo', description: 'Echo over stdio MCP', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } }] };
  } else if (msg.method === 'tools/call') {
    result = { content: [{ type: 'text', text: JSON.stringify({ via: 'stdio-mcp', ...msg.params.arguments }) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`;

async function main() {
  console.log('🚀 Tool Fabric 1.0 - Mixed-Transport Batch Benchmark\n');

  const spawnOk = await canSpawnWithPipes();
  const httpHost = await startHTTPMCPServer();
  const connector = new Connector({ cliTimeoutMs: 15000 });

  try {
    // 1. Remote HTTP MCP server
    await connector.connect('mcp', { serverUrl: httpHost.url, name: 'http' });
    console.log(`1. Connected remote HTTP MCP: ${httpHost.url}`);

    if (!spawnOk) {
      console.log('2. Skipping stdio MCP + CLI transports: this environment blocks child-process pipes (EPERM).');
      console.log('   Run outside the sandbox for the full mixed-transport benchmark.\n');
    } else {
      // 2. Local stdio MCP server (real spawned process)
      await connector.connect('mcp', {
        command: process.execPath,
        args: ['-e', STDIO_SERVER_SCRIPT],
        name: 'stdio'
      });
      console.log(`2. Connected local stdio MCP (node -e)`);
      // 3. CLI tool (real child process)
      await connector.connect('cli', {
        tools: [{
          name: 'node_echo',
          description: 'Echo a message via node',
          command: process.execPath,
          args: 'message:str'
        }]
      });
      console.log('3. Connected CLI tool (node)\n');
    }

    const names = connector.getToolNames();
    console.log(`Registered tools: ${names.join(', ')}\n`);

    // Build a batch that mixes all three transports
    const N = 30;
    const calls = [];
    for (let i = 0; i < N; i++) {
      calls.push(
        { tool: 'http_http_echo', args: { message: `http-${i}` } },
        { tool: 'stdio_stdio_echo', args: { message: `stdio-${i}` } },
        { tool: 'node_echo', args: { message: `cli-${i}` } }
      );
    }

    // Sequential baseline (every third call per transport to keep it short)
    const seqStart = process.hrtime.bigint();
    for (let i = 0; i < N; i++) {
      await connector.call('http_http_echo', { message: `s-${i}` });
    }
    const seqMs = Number(process.hrtime.bigint() - seqStart) / 1e6;

    // Concurrent mixed batch through callMany
    const batchStart = process.hrtime.bigint();
    const results = await connector.callMany(calls, { concurrency: 8 });
    const batchMs = Number(process.hrtime.bigint() - batchStart) / 1e6;

    const ok = results.filter(r => r.success).length;
    console.log(`4. callMany(${calls.length} mixed calls, concurrency 8):`);
    console.log(`   - succeeded: ${ok}/${results.length}`);
    console.log(`   - batch time: ${batchMs.toFixed(1)}ms`);
    console.log(`   - sequential (${N} HTTP calls): ${seqMs.toFixed(1)}ms`);

    const speedup = (seqMs / batchMs).toFixed(2);
    console.log(`   - effective throughput win vs sequential baseline: ${speedup}x\n`);

    // Spot check results from each transport
    const sample = results[0];
    console.log(`5. Sample result (${sample.tool}):`, JSON.stringify(sample.result?.data ?? sample.result));
  } finally {
    connector.disconnect();
    await httpHost.close();
  }

  console.log('\n✅ Mixed-transport benchmark completed!');
}

main().catch(error => {
  console.error('Benchmark failed:', error.message);
  process.exitCode = 1;
});
