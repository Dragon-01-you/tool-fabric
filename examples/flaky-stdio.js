/**
 * Flaky Stdio MCP + Auto-Reconnect Example (Tool Fabric 1.0)
 *
 * Demonstrates the stdio auto-reconnect feature against a server that
 * dies mid-flight:
 *
 *   1. A flaky MCP stdio server (simulated with an injectable spawn)
 *      answers the first `tools/call` by crashing the child process.
 *   2. The Connector (maxRetries enabled) respawns the server, re-runs
 *      the handshake and re-issues the call on the fresh process.
 *   3. Per-tool idempotency hints gate which `tools/call` requests may
 *      be re-issued — only tools marked `idempotent: true` (or a
 *      connector with `retryCalls: true`) get re-executed, so
 *      side-effecting tools are never double-run by default.
 *   4. Reconnect telemetry is exposed through getUsageStats() and
 *      getPerfReport().
 *
 * The flaky server is simulated with a fake spawn (no real child
 * process), so the example runs anywhere — including sandboxes that
 * block child-process pipes.
 */

import { EventEmitter } from 'node:events';
import { Connector } from '../src/index.js';

/**
 * Build a fake stdio MCP spawn that implements a minimal MCP server and
 * CRASHES (kills the child) the first time `tools/call` is issued.
 * Every subsequent spawn works normally.
 *
 * @returns {Function} - spawnImpl for MCPStdioClient
 */
function makeFlakySpawn() {
  let spawnCount = 0;

  return function flakySpawn(command, args) {
    spawnCount += 1;
    const isFirstSpawn = spawnCount === 1;

    const child = {
      stdin: { write: () => {}, end: () => {} },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      killed: false,
      _callbacks: {},
      on(event, cb) {
        this._callbacks[event] = cb;
        return this;
      },
      kill() {
        this.killed = true;
      }
    };
    child.stdin.setEncoding = () => {};
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};

    child.stdin.write = (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        setImmediate(() => {
          if (msg.id === undefined) return;

          // First spawn: crash when the first tools/call arrives
          if (isFirstSpawn && msg.method === 'tools/call') {
            child._callbacks.close && child._callbacks.close(1, null);
            return;
          }

          let result;
          if (msg.method === 'initialize') {
            result = {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'flaky-stdio', version: '1.0.0' }
            };
          } else if (msg.method === 'tools/list') {
            result = {
              tools: [{
                name: 'get_quote',
                description: 'Return a wise quote (simulates a flaky server)',
                inputSchema: {
                  type: 'object',
                  properties: { topic: { type: 'string' } },
                  required: ['topic']
                }
              }]
            };
          } else if (msg.method === 'tools/call') {
            result = {
              content: [{
                type: 'text',
                text: JSON.stringify({ quote: 'The only constant is change.', topic: msg.params.arguments.topic })
              }]
            };
          }
          child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
        });
      }
      return true;
    };

    return child;
  };
}

async function main() {
  console.log('🔄 Tool Fabric 1.0 - Flaky Stdio MCP Auto-Reconnect Example\n');

  // Connect with auto-reconnect enabled (maxRetries > 0). The flaky
  // server will die on the first call; the connector respawns it.
  const connector = new Connector({
    retryDelayMs: 10,
    spawnImpl: makeFlakySpawn()
  });

  await connector.connect('mcp', {
    command: 'flaky-server',
    args: ['--stdio'],
    name: 'flaky',
    spawnImpl: makeFlakySpawn(),
    maxRetries: 3,
    retryDelayMs: 10
  });

  console.log(`Connected tools: ${connector.getToolNames().join(', ')}\n`);

  // 1. Mark the tool idempotent so its tools/call may be re-issued
  //    after a reconnect. Without this, the call would fail with the
  //    child-exit error instead of being retried (safe default).
  const tool = connector.getTool('flaky_get_quote');
  tool.idempotent = true;
  console.log('1. Marked flaky_get_quote as idempotent (safe to re-issue)\n');

  // 2. First call: the server crashes mid-flight -> auto-reconnect
  console.log('2. Calling flaky_get_quote (server will crash once)...');
  const result = await connector.call('flaky_get_quote', { topic: 'change' });
  console.log(`   result.success = ${result.success}`);
  console.log(`   quote = "${result.data.quote}"\n`);

  // 3. Second call: the fresh process answers normally
  console.log('3. Calling again on the respawned process...');
  const second = await connector.call('flaky_get_quote', { topic: 'persistence' });
  console.log(`   quote = "${second.data.quote}"\n`);

  // 4. Reconnect telemetry
  const usage = connector.getUsageStats();
  console.log('4. Reconnect telemetry:');
  console.log(`   calls             = ${usage.calls}`);
  console.log(`   reconnects        = ${usage.reconnects}`);
  console.log(`   reconnectAttempts = ${usage.reconnectAttempts}`);
  console.log(`   errorRate         = ${usage.errorRate}%\n`);

  const perf = connector.getPerfReport();
  console.log(`   getPerfReport().reconnects        = ${perf.reconnects}`);
  console.log(`   getPerfReport().reconnectAttempts = ${perf.reconnectAttempts}\n`);

  // 5. Demonstrate the safe default: a NON-idempotent tool is NOT retried
  console.log('5. Safe default: a non-idempotent call is NOT re-issued');
  const tool2 = connector.getTool('flaky_get_quote');
  tool2.idempotent = false;
  const fresh = new Connector({
    retryDelayMs: 10,
    spawnImpl: makeFlakySpawn()
  });
  await fresh.connect('mcp', {
    command: 'flaky-server',
    args: ['--stdio'],
    name: 'flaky',
    spawnImpl: makeFlakySpawn(),
    maxRetries: 3,
    retryDelayMs: 10
  });
  try {
    await fresh.call('flaky_get_quote', { topic: 'boom' });
    console.log('   ⚠ unexpectedly succeeded (should have failed)');
  } catch (error) {
    console.log(`   as expected: ${error.message.split(';')[0]}`);
    console.log('   (the call failed instead of double-executing)');
  }
  fresh.disconnect();

  console.log('\n✅ Flaky stdio auto-reconnect example completed!');
  console.log('   Tip: enable maxRetries on the Connector, mark idempotent tools');
  console.log('   with tool.idempotent = true, and read reconnects from getUsageStats().');
  connector.disconnect();
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
