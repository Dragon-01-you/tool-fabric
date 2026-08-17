/**
 * Mixed-Transport Batch Performance Regression Test
 *
 * Verifies callMany() across three transports in ONE Connector:
 *   - remote HTTP MCP (local mock server)
 *   - local stdio MCP (fake child, injectable spawn)
 *   - CLI tool (fake child, injectable spawn)
 *
 * Asserts latency bounds (generous, CI-safe) and that concurrent
 * batching beats a sequential baseline by a meaningful margin.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { Connector } from '../connectors/connector.js';

/** Minimal real HTTP MCP server exposing one echo tool. */
function startHTTPMCPServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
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
              description: 'Echo over HTTP',
              inputSchema: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message']
              }
            }]
          };
        } else if (payload.method === 'tools/call') {
          result = {
            content: [{ type: 'text', text: JSON.stringify({ via: 'http', ...payload.params.arguments }) }]
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(r => server.close(r))
      });
    });
  });
}

/**
 * Fake stdio MCP spawn (works in sandboxed CI): answers initialize,
 * tools/list and tools/call with a small delay to simulate I/O.
 */
function makeStdioFakeSpawn(delayMs = 1) {
  return () => {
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

    child.stdin.write = (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        setTimeout(() => {
          if (msg.id === undefined) return;
          let result;
          if (msg.method === 'initialize') {
            result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stdio-mcp' } };
          } else if (msg.method === 'tools/list') {
            result = {
              tools: [{
                name: 'stdio_echo',
                description: 'Echo over stdio',
                inputSchema: {
                  type: 'object',
                  properties: { message: { type: 'string' } },
                  required: ['message']
                }
              }]
            };
          } else if (msg.method === 'tools/call') {
            result = {
              content: [{ type: 'text', text: JSON.stringify({ via: 'stdio', ...msg.params.arguments }) }]
            };
          }
          child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
        }, delayMs);
      }
      return true;
    };

    return child;
  };
}

/**
 * Fake CLI spawn with a small delay.
 */
function makeCLIFakeSpawn(delayMs = 1) {
  return () => {
    const child = {
      stdin: { write: () => {} },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      _callbacks: {},
      on(event, cb) { this._callbacks[event] = cb; return this; },
      kill() {}
    };
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    setTimeout(() => {
      child.stdout.emit('data', JSON.stringify({ via: 'cli' }));
      setTimeout(() => child._callbacks.close && child._callbacks.close(0, null), 0);
    }, delayMs);
    return child;
  };
}

describe('Mixed-transport batch (performance regression)', () => {
  let httpHost;
  let connector;

  after(async () => {
    if (connector) connector.disconnect();
    if (httpHost) await httpHost.close();
  });

  it('should run mixed callMany within a bounded time and beat sequential', async () => {
    httpHost = await startHTTPMCPServer();

    connector = new Connector({ cliTimeoutMs: 5000 });
    await connector.connect('mcp', { serverUrl: httpHost.url, name: 'http' });
    await connector.connect('mcp', {
      command: 'fake-stdio',
      args: ['--server'],
      name: 'stdio',
      spawnImpl: makeStdioFakeSpawn(2)
    });
    await connector.connect('cli', {
      tools: [{
        name: 'cli_echo',
        description: 'CLI echo',
        command: 'fake-cli',
        args: 'message:str'
      }]
    });
    connector.execOptions.spawnImpl = makeCLIFakeSpawn(2);

    const names = connector.getToolNames();
    assert.ok(names.includes('http_http_echo'));
    assert.ok(names.includes('stdio_stdio_echo'));
    assert.ok(names.includes('cli_echo'));

    // 30 calls per transport, mixed into one batch
    const N = 30;
    const calls = [];
    for (let i = 0; i < N; i++) {
      calls.push(
        { tool: 'http_http_echo', args: { message: `h${i}` } },
        { tool: 'stdio_stdio_echo', args: { message: `s${i}` } },
        { tool: 'cli_echo', args: { message: `c${i}` } }
      );
    }

    // Sequential baseline: the SAME mixed calls, one at a time
    const seqStart = process.hrtime.bigint();
    for (const call of calls) {
      await connector.call(call.tool, call.args);
    }
    const seqMs = Number(process.hrtime.bigint() - seqStart) / 1e6;

    // Concurrent mixed batch
    const batchStart = process.hrtime.bigint();
    const results = await connector.callMany(calls, { concurrency: 8 });
    const batchMs = Number(process.hrtime.bigint() - batchStart) / 1e6;

    // Correctness
    assert.strictEqual(results.length, N * 3);
    const ok = results.filter(r => r.success);
    assert.strictEqual(ok.length, N * 3);

    // Per-transport spot checks
    const byTool = {};
    for (const r of results) {
      (byTool[r.tool] ||= []).push(r);
    }
    assert.strictEqual(byTool.http_http_echo.length, N);
    assert.strictEqual(byTool.stdio_stdio_echo.length, N);
    assert.strictEqual(byTool.cli_echo.length, N);
    assert.strictEqual(byTool.http_http_echo[0].result.data.via, 'http');
    assert.strictEqual(byTool.stdio_stdio_echo[0].result.data.via, 'stdio');
    assert.strictEqual(byTool.cli_echo[0].result.data.via, 'cli');

    // Order is preserved: results[0..] follow the input order
    assert.strictEqual(results[0].tool, 'http_http_echo');
    assert.strictEqual(results[1].tool, 'stdio_stdio_echo');
    assert.strictEqual(results[2].tool, 'cli_echo');

    // Performance bounds (generous for slow CI)
    assert.ok(
      batchMs < 5000,
      `mixed batch of ${N * 3} calls should finish under 5s, took ${batchMs.toFixed(1)}ms`
    );
    assert.ok(
      batchMs < seqMs * 0.9,
      `concurrent batch (${batchMs.toFixed(1)}ms) should beat sequential baseline ` +
      `(${seqMs.toFixed(1)}ms) by at least 10%`
    );

    // Usage stats reflect the batch
    const usage = connector.getUsageStats();
    assert.strictEqual(usage.calls, (N * 3) * 2); // batch + sequential baseline
    assert.strictEqual(usage.errorRate, 0);
  });
});
