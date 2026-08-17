/**
 * MCP Stdio Client Tests
 *
 * Verifies the JSON-RPC-over-stdio transport:
 *   - handshake, tool listing (incl. cursor pagination), tool calling
 *   - error / timeout / child-exit handling
 *   - close() lifecycle
 *
 * Two layers:
 *   1. A fake child process (injectable spawnImpl) — deterministic,
 *      works everywhere including sandboxed CI.
 *   2. A real spawned Node process implementing a minimal MCP stdio
 *      server — skipped automatically when the environment blocks
 *      child-process pipes (e.g. sandboxed shells).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';

import { MCPStdioClient, normalizeSpawnCommand } from '../mcp/mcp-stdio-client.js';

/**
 * Build a fake stdio child process that behaves like a minimal MCP
 * stdio server: parses newline-delimited JSON-RPC from stdin and
 * answers on stdout after a tick (simulating real async I/O).
 *
 * @param {object} options - Server behavior
 * @param {Array} [options.tools] - Tool list for tools/list
 * @param {Function} [options.onCall] - Optional tools/call handler
 * @param {object} [options.initResult] - Override initialize result
 * @returns {Function} - spawnImpl returning the fake child
 */
function makeFakeSpawn(options = {}) {
  const {
    tools = [
      {
        name: 'get_weather',
        description: 'Get weather for a city',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city']
        }
      }
    ],
    onCall,
    initResult,
    failOnCall = false
  } = options;

  return function fakeSpawn(command, args) {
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

    // Wire the client's writes into the fake server
    const realWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk) => {
      realWrite(chunk);
      const lines = String(chunk).split('\n').filter(Boolean);
      for (const line of lines) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        // Respond asynchronously like a real process
        setImmediate(() => {
          // Notifications (no id) get no response
          if (msg.id === undefined) return;
          if (msg.method === 'initialize') {
            child.stdout.emit('data', `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: initResult || {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'fake-stdio', version: '1.0.0' }
              }
            })}\n`);
          } else if (msg.method === 'tools/list') {
            child.stdout.emit('data', `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools }
            })}\n`);
          } else if (msg.method === 'tools/call') {
            if (failOnCall) {
              child.stdout.emit('data', `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: 'tool failed' }
              })}\n`);
              return;
            }
            const handled = onCall && onCall(msg.params);
            if (handled) {
              child.stdout.emit('data', `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: handled
              })}\n`);
              return;
            }
            const tool = tools.find(t => t.name === msg.params.name);
            const text = tool
              ? JSON.stringify({ tool: tool.name, echo: msg.params.arguments })
              : `unknown tool: ${msg.params.name}`;
            child.stdout.emit('data', `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text }],
                isError: !tool
              }
            })}\n`);
          } else {
            child.stdout.emit('data', `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: 'method not found' }
            })}\n`);
          }
        });
      }
      return true;
    };

    return child;
  };
}

describe('MCPStdioClient (fake child)', () => {
  let client;

  beforeEach(() => {
    client = new MCPStdioClient('fake-server', {
      spawnImpl: makeFakeSpawn()
    });
  });

  afterEach(async () => {
    await client.close();
  });

  it('should spawn the configured command with args', async () => {
    const spawned = [];
    const spawnImpl = (command, args) => {
      spawned.push({ command, args });
      return makeFakeSpawn()(command, args);
    };
    const c = new MCPStdioClient(['node', 'server.js'], { spawnImpl });
    await c.initialize();
    assert.deepStrictEqual(spawned, [{ command: 'node', args: ['server.js'] }]);
    await c.close();
  });

  it('should perform the initialize handshake', async () => {
    const info = await client.initialize();
    assert.strictEqual(info.serverInfo.name, 'fake-stdio');
    assert.strictEqual(info.protocolVersion, '2025-06-18');
    assert.strictEqual(client.initialized, true);
    assert.strictEqual(client.negotiatedProtocol, '2025-06-18');
  });

  it('should list tools from the server', async () => {
    const tools = await client.listTools();
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].name, 'get_weather');
  });

  it('should call a tool and return structured content', async () => {
    const result = await client.callTool('get_weather', { city: 'Berlin' });
    assert.strictEqual(result.isError, false);
    assert.strictEqual(result.content.length, 1);
    assert.ok(result.content[0].text.includes('Berlin'));

    const text = client.extractText(result);
    assert.ok(text.includes('Berlin'));
  });

  it('should mark unknown tools as errors', async () => {
    const result = await client.callTool('nope', {});
    assert.strictEqual(result.isError, true);
  });

  it('should reject on JSON-RPC error responses', async () => {
    const c = new MCPStdioClient('fail-server', {
      spawnImpl: makeFakeSpawn({ failOnCall: true })
    });
    await assert.rejects(c.callTool('x', {}), /MCP error -32000.*tool failed/);
    await c.close();
  });

  it('should handle cursor-paginated tools/list', async () => {
    const spawnImpl = (command, args) => {
      const child = {
        stdin: { write: () => {}, end: () => {} },
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        killed: false,
        _callbacks: {},
        on(event, cb) { this._callbacks[event] = cb; return this; },
        kill() { this.killed = true; }
      };
      child.stdin.setEncoding = () => {};
      child.stdout.setEncoding = () => {};
      child.stderr.setEncoding = () => {};

      let listCount = 0;
      child.stdin.write = (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          setImmediate(() => {
            if (msg.id === undefined) return;
            let result;
            if (msg.method === 'initialize') {
              result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'paged' } };
            } else if (msg.method === 'tools/list') {
              listCount += 1;
              result = listCount === 1
                ? { tools: [{ name: 'page1_tool', description: 'P1' }], nextCursor: 'abc' }
                : { tools: [{ name: 'page2_tool', description: 'P2' }] };
            }
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
          });
        }
        return true;
      };
      return child;
    };

    const c = new MCPStdioClient('paged-server', { spawnImpl });
    const tools = await c.listTools();
    assert.strictEqual(tools.length, 2);
    assert.strictEqual(tools[1].name, 'page2_tool');
    await c.close();
  });

  it('should reject pending requests when the child exits', async () => {
    const spawnImpl = (command, args) => {
      const child = makeFakeSpawn()(command, args);
      // Child dies before responding
      setImmediate(() => {
        child._callbacks.close && child._callbacks.close(1, null);
      });
      return child;
    };

    const c = new MCPStdioClient('die-server', { spawnImpl });
    await assert.rejects(c.listTools(), /exited with code 1/);
    await c.close();
  });

  it('should capture stderr for diagnostics', async () => {
    const spawnImpl = (command, args) => {
      const child = makeFakeSpawn()(command, args);
      setImmediate(() => {
        child.stderr.emit('data', 'some server log line\n');
        child._callbacks.close && child._callbacks.close(2, null);
      });
      return child;
    };
    const seen = [];
    const c = new MCPStdioClient('noisy-server', {
      spawnImpl,
      onStderr: chunk => seen.push(chunk)
    });
    await assert.rejects(c.listTools(), /stderr: some server log line/);
    assert.strictEqual(seen.length, 1);
    await c.close();
  });

  it('should time out when the server never responds', async () => {
    const spawnImpl = (command, args) => {
      const child = makeFakeSpawn()(command, args);
      // Swallow everything: never respond
      child.stdin.write = () => true;
      return child;
    };

    const c = new MCPStdioClient('silent-server', {
      spawnImpl,
      timeoutMs: 100
    });
    await assert.rejects(c.listTools(), /timed out after 100ms/);
    await c.close();
  });

  it('close() should terminate the child and reset state', async () => {
    const childRefs = [];
    const spawnImpl = (command, args) => {
      const child = makeFakeSpawn()(command, args);
      childRefs.push(child);
      return child;
    };
    const c = new MCPStdioClient('close-server', { spawnImpl });
    await c.initialize();
    assert.strictEqual(childRefs.length, 1);

    await c.close();
    assert.strictEqual(childRefs[0].killed, true);
    assert.strictEqual(c.initialized, false);
    assert.strictEqual(c.child, null);

    // close() is idempotent
    await c.close();
  });

  it('should throw when no command is provided', () => {
    assert.throws(() => new MCPStdioClient(''), /command is required/);
    assert.throws(() => new MCPStdioClient([]), /must not be empty/);
  });
});

describe('MCPStdioClient server notifications', () => {
  it('should dispatch id-less server notifications to onNotification', async () => {
    const notifications = [];
    const spawnImpl = (command, args) => {
      const child = makeFakeSpawn()(command, args);
      // The fake server emits a log notification before answering
      const realWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk) => {
        // Emit the notification BEFORE realWrite so it arrives first
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.method === 'tools/list') {
            setImmediate(() => {
              child.stdout.emit('data', `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/message',
                params: { level: 'info', data: 'server warming up' }
              })}\n`);
            });
          }
        }
        realWrite(chunk);
        return true;
      };
      return child;
    };

    const c = new MCPStdioClient('notify-server', {
      spawnImpl,
      onNotification: n => notifications.push(n)
    });
    await c.listTools();
    assert.strictEqual(notifications.length, 1);
    assert.strictEqual(notifications[0].method, 'notifications/message');
    assert.strictEqual(notifications[0].params.data, 'server warming up');
    await c.close();
  });

  it('should stream progress notifications via callToolStreaming', async () => {
    const progress = [];
    const spawnImpl = (command, args) => {
      const child = makeFakeSpawn()(command, args);
      const realWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk) => {
        // Emit progress BEFORE realWrite so it arrives before the response
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.method === 'tools/call' && msg.params._meta) {
            const token = msg.params._meta.progressToken;
            setImmediate(() => {
              child.stdout.emit('data', `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: { progressToken: token, progress: 50, total: 100, message: 'halfway' }
              })}\n`);
              child.stdout.emit('data', `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: { progressToken: token, progress: 100, total: 100 }
              })}\n`);
            });
          }
        }
        realWrite(chunk);
        return true;
      };
      return child;
    };

    const c = new MCPStdioClient('stream-server', { spawnImpl });
    const result = await c.callToolStreaming('get_weather', { city: 'Berlin' }, {
      onProgress: p => progress.push(p)
    });
    assert.strictEqual(result.isError, false);
    assert.strictEqual(progress.length, 2);
    assert.deepStrictEqual(progress[0], { progressToken: progress[0].progressToken, progress: 50, total: 100, message: 'halfway' });
    assert.strictEqual(progress[1].progress, 100);
    await c.close();
  });

  it('should forward stream notifications to per-call onNotification', async () => {
    const seen = [];
    const c = new MCPStdioClient('stream-notify', { spawnImpl: makeFakeSpawn() });
    await c.callToolStreaming('get_weather', { city: 'X' }, {
      onNotification: n => seen.push(n)
    });
    // No notifications in the default fake server, but the listener
    // must be registered and cleaned up without errors.
    assert.deepStrictEqual(seen, []);
    await c.close();
  });
});

describe('MCPStdioClient automatic reconnect', () => {
  it('should respawn and retry a request when the child dies mid-flight', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      if (spawnCount === 1) {
        // First child dies before answering
        const child = makeFakeSpawn()(command, args);
        setImmediate(() => {
          child._callbacks.close && child._callbacks.close(1, null);
        });
        return child;
      }
      // Second spawn works normally
      return makeFakeSpawn()(command, args);
    };

    const c = new MCPStdioClient('flaky-server', { spawnImpl, maxRetries: 2, retryDelayMs: 5 });
    const tools = await c.listTools();
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(spawnCount, 2);
    await c.close();
  });

  it('should retry a failed tools/call after reconnect', async () => {
    let spawnCount = 0;
    let callsOnFirstChild = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      const child = makeFakeSpawn()(command, args);
      if (spawnCount === 1) {
        // Let the first child answer initialize + list, but die on call
        // WITHOUT answering it (no response queued, close fires first).
        const realWrite = child.stdin.write.bind(child.stdin);
        child.stdin.write = (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.method === 'tools/call') {
              callsOnFirstChild += 1;
              setImmediate(() => {
                child._callbacks.close && child._callbacks.close(1, null);
              });
              return true;
            }
          }
          realWrite(chunk);
          return true;
        };
      }
      return child;
    };

    const c = new MCPStdioClient('flaky-call', { spawnImpl, maxRetries: 1, retryDelayMs: 5 });
    const result = await c.callTool('get_weather', { city: 'Paris' }, { idempotent: true });
    assert.strictEqual(result.isError, false);
    assert.strictEqual(callsOnFirstChild, 1);
    assert.strictEqual(spawnCount, 2);
    await c.close();
  });

  it('should NOT retry a non-idempotent tools/call', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      const child = makeFakeSpawn()(command, args);
      // Die without answering any tools/call on every child
      const realWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.method === 'tools/call') {
            setImmediate(() => {
              child._callbacks.close && child._callbacks.close(1, null);
            });
            return true;
          }
        }
        realWrite(chunk);
        return true;
      };
      return child;
    };

    // Default policy: tools/call is NOT re-issued (side effects may repeat)
    const c = new MCPStdioClient('non-idempotent', { spawnImpl, maxRetries: 3, retryDelayMs: 5 });
    await assert.rejects(c.callTool('get_weather', { city: 'Berlin' }), /exited with code 1/);
    assert.strictEqual(spawnCount, 1);
    await c.close();
  });

  it('should retry non-idempotent calls when retryCalls is enabled (legacy)', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      if (spawnCount === 1) {
        const child = makeFakeSpawn()(command, args);
        const realWrite = child.stdin.write.bind(child.stdin);
        child.stdin.write = (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.method === 'tools/call') {
              setImmediate(() => {
                child._callbacks.close && child._callbacks.close(1, null);
              });
              return true;
            }
          }
          realWrite(chunk);
          return true;
        };
        return child;
      }
      return makeFakeSpawn()(command, args);
    };

    const c = new MCPStdioClient('legacy-retry', {
      spawnImpl,
      maxRetries: 2,
      retryDelayMs: 5,
      retryCalls: true
    });
    const result = await c.callTool('get_weather', { city: 'Berlin' });
    assert.strictEqual(result.isError, false);
    assert.strictEqual(spawnCount, 2);
    await c.close();
  });

  it('should report reconnect telemetry', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      if (spawnCount === 1) {
        const child = makeFakeSpawn()(command, args);
        setImmediate(() => {
          child._callbacks.close && child._callbacks.close(1, null);
        });
        return child;
      }
      return makeFakeSpawn()(command, args);
    };

    const c = new MCPStdioClient('telemetry-server', { spawnImpl, maxRetries: 2, retryDelayMs: 5 });
    const tools = await c.listTools();
    assert.strictEqual(tools.length, 1);

    const stats = c.getReconnectStats();
    assert.strictEqual(stats.reconnectAttempts, 1);
    assert.strictEqual(stats.reconnects, 1);
    assert.strictEqual(stats.maxRetries, 2);
    await c.close();
  });

  it('should give up after maxRetries reconnect attempts', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      const child = makeFakeSpawn()(command, args);
      setImmediate(() => {
        child._callbacks.close && child._callbacks.close(1, null);
      });
      return child;
    };

    const c = new MCPStdioClient('always-die', { spawnImpl, maxRetries: 2, retryDelayMs: 5 });
    await assert.rejects(c.listTools(), /exited with code 1/);
    // 1 original + 2 reconnect attempts
    assert.strictEqual(spawnCount, 3);
    await c.close();
  });

  it('should not retry when reconnect is disabled', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      const child = makeFakeSpawn()(command, args);
      setImmediate(() => {
        child._callbacks.close && child._callbacks.close(1, null);
      });
      return child;
    };

    const c = new MCPStdioClient('no-retry', { spawnImpl, maxRetries: 0 });
    await assert.rejects(c.listTools(), /exited with code 1/);
    assert.strictEqual(spawnCount, 1);
    await c.close();
  });

  it('should NOT retry non-transient JSON-RPC errors', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      return makeFakeSpawn({ failOnCall: true })(command, args);
    };

    const c = new MCPStdioClient('app-error', { spawnImpl, maxRetries: 3, retryDelayMs: 5 });
    await assert.rejects(c.callTool('x', {}), /MCP error -32000/);
    assert.strictEqual(spawnCount, 1);
    await c.close();
  });
});

describe('normalizeSpawnCommand', () => {
  it('should normalize array and string forms', () => {
    assert.deepStrictEqual(normalizeSpawnCommand(['node', 'a.js', '--x']), {
      command: 'node',
      args: ['a.js', '--x']
    });
    assert.deepStrictEqual(normalizeSpawnCommand('npx', ['-y', 'pkg']), {
      command: 'npx',
      args: ['-y', 'pkg']
    });
  });

  it('should reject invalid commands', () => {
    assert.throws(() => normalizeSpawnCommand(''), /command is required/);
    assert.throws(() => normalizeSpawnCommand([]), /must not be empty/);
    assert.throws(() => normalizeSpawnCommand(null), /command is required/);
  });
});

// ---------------------------------------------------------------------------
// Real-process integration (auto-skipped when child pipes are blocked)
// ---------------------------------------------------------------------------

/**
 * Detect whether we can spawn a child with piped stdio.
 *
 * Some sandboxed shells deny child-process pipes (EPERM); in that case
 * the real-spawn tests are skipped rather than failing.
 *
 * @returns {Promise<boolean>}
 */
async function canSpawnWithPipes() {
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
    // Safety: never hang the suite
    setTimeout(() => resolve(false), 3000).unref?.();
  });
}

// A real, minimal MCP stdio server implemented in ~20 lines of Node.
// Spawned as `node -e <script>`; reads newline-delimited JSON-RPC from
// stdin and answers initialize / tools/list / tools/call.
const REAL_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  let result;
  if (msg.method === 'initialize') {
    result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'real-stdio', version: '1.0.0' } };
  } else if (msg.method === 'tools/list') {
    result = { tools: [{ name: 'add_numbers', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } }] };
  } else if (msg.method === 'tools/call') {
    const { a, b } = msg.params.arguments;
    result = { content: [{ type: 'text', text: JSON.stringify({ sum: a + b }) }] };
  } else {
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`;

describe('MCPStdioClient (real spawn)', { skip: !(await canSpawnWithPipes()) }, () => {
  it('should handshake, list and call a real spawned MCP server', async () => {
    const client = new MCPStdioClient(process.execPath, {
      args: ['-e', REAL_SERVER_SCRIPT]
    });

    try {
      const info = await client.initialize();
      assert.strictEqual(info.serverInfo.name, 'real-stdio');

      const tools = await client.listTools();
      assert.strictEqual(tools.length, 1);
      assert.strictEqual(tools[0].name, 'add_numbers');

      const result = await client.callTool('add_numbers', { a: 40, b: 2 });
      assert.strictEqual(result.isError, false);
      assert.deepStrictEqual(JSON.parse(client.extractText(result)), { sum: 42 });
    } finally {
      await client.close();
    }
  });

  it('should reject when the spawned command does not exist', async () => {
    const client = new MCPStdioClient('definitely-not-a-real-command-xyz', {
      timeoutMs: 2000
    });
    await assert.rejects(client.initialize(), /failed to start/i);
    await client.close();
  });
});
