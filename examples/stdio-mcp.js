/**
 * Stdio MCP Server Example (Tool Fabric 1.0)
 *
 * Demonstrates connecting to a LOCAL command-based MCP server over the
 * stdio transport (JSON-RPC 2.0 over the child's stdin/stdout):
 *
 *   1. A minimal MCP server script is spawned via `node -e ...`
 *   2. The Connector connects with `command`, performs the initialize
 *      handshake and discovers the server's tools
 *   3. Tool calls are routed to the spawned process via tools/call
 *   4. disconnect() terminates the child process
 *
 * This is exactly how MCP servers found in local config files
 * (Claude Desktop, VS Code, Cursor, .mcp.json) are connected — see
 * `scanMCPConfigs()` + `connectMCPServer()`.
 */

import { connect } from '../src/index.js';
import { spawn } from 'node:child_process';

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

// A real, minimal MCP stdio server implemented in a few lines of Node.
// Reads newline-delimited JSON-RPC from stdin and answers
// initialize / tools/list / tools/call.
const SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return; // notification

  let result;
  if (msg.method === 'initialize') {
    result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'demo-stdio', version: '1.0.0' } };
  } else if (msg.method === 'tools/list') {
    result = {
      tools: [
        { name: 'add_numbers', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } },
        { name: 'shout', description: 'Uppercase a string', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }
      ]
    };
  } else if (msg.method === 'tools/call') {
    const args = msg.params.arguments || {};
    if (msg.params.name === 'add_numbers') {
      result = { content: [{ type: 'text', text: String(args.a + args.b) }] };
    } else if (msg.params.name === 'shout') {
      result = { content: [{ type: 'text', text: String(args.text).toUpperCase() }] };
    } else {
      result = { content: [{ type: 'text', text: 'unknown tool' }], isError: true };
    }
  } else {
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`;

async function main() {
  console.log('🚀 Tool Fabric 1.0 - Stdio MCP Server Example\n');

  if (!(await canSpawnWithPipes())) {
    console.log('⚠ This environment blocks child-process pipes (EPERM).');
    console.log('  The stdio MCP demo needs to spawn a child process — run outside the sandbox.');
    console.log('  (All transport logic is covered by unit tests with injectable spawn.)');
    return;
  }

  // ============================================================
  // 1. Connect to the local MCP server via `command` (stdio)
  // ============================================================
  const connector = await connect('mcp', {
    command: process.execPath,
    args: ['-e', SERVER_SCRIPT]
  });

  console.log(`1. Connected to stdio MCP server (${process.execPath} -e ...)`);
  console.log(`   Tool count: ${connector.getToolCount()}`);
  console.log(`   Tools: ${connector.getToolNames().join(', ')}\n`);

  // ============================================================
  // 2. Call the local tools (real JSON-RPC round-trips over stdio)
  // ============================================================
  const sum = await connector.call('node_add_numbers', { a: 40, b: 2 });
  console.log('2. Stdio call node_add_numbers(40, 2)');
  console.log(`   → data: ${JSON.stringify(sum.data)} (success: ${sum.success})\n`);

  const loud = await connector.call('node_shout', { text: 'hello mcp' });
  console.log('3. Stdio call node_shout("hello mcp")');
  console.log(`   → data: ${JSON.stringify(loud.data)} (success: ${loud.success})\n`);

  // ============================================================
  // 3. Token usage is tracked for stdio calls too
  // ============================================================
  console.log('4. Token usage report:');
  console.log(`   ${JSON.stringify(connector.getTokenUsageReport(), null, 2)}`);

  connector.disconnect();
  console.log('\n✅ Stdio MCP example completed (child process terminated)!');
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
