/**
 * Memory-Usage Regression Tests (Tool Fabric 1.0)
 *
 * Guards against heap leaks in the high-frequency paths that 1.0
 * introduced or hardened:
 *   1. streaming calls (HTTP SSE progress + final result);
 *   2. reconnect-heavy workloads (stdio respawn + handshake + retry);
 *   3. repeated mixed batches (callMany) with no monotonic growth.
 *
 * Assertions are deliberately CI-safe: absolute heap-delta bounds are
 * generous (80 MB) while the *relative* checks catch the real failure
 * mode — a leak grows the heap per iteration, so later-phase growth
 * would persistently exceed earlier-phase growth. heapUsed is sampled
 * as the min of several reads after an allocation nudge that gives V8
 * a chance to run GC (global.gc is unavailable under plain `node`).
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { MCPClient } from '../mcp/mcp-client.js';
import { MCPStdioClient } from '../mcp/mcp-stdio-client.js';
import { Connector } from '../connectors/connector.js';

/** Absolute per-workload heap-delta ceiling (bytes). Generous for CI. */
const ABSOLUTE_CEILING = 80 * 1024 * 1024;
/** Slack added to the leak-acceleration guards (bytes). CI-safe. */
const ACCELERATION_SLACK = 32 * 1024 * 1024;

const TOOL_SCHEMA = {
  name: 'mem_tool',
  description: 'Memory regression probe tool',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' } }
  }
};

/**
 * Sample the current heap, taking the minimum of several reads so a
 * stray young-generation spike does not inflate the baseline.
 *
 * @returns {number} - heapUsed in bytes
 */
function sampleHeap() {
  // Allocation nudge: push V8 toward a GC pass so the measurement
  // reflects retained memory rather than pending garbage.
  const nudge = Buffer.alloc(32 * 1024 * 1024);
  nudge.fill(0);
  void nudge;
  const samples = [];
  for (let i = 0; i < 3; i++) {
    samples.push(process.memoryUsage().heapUsed);
  }
  return Math.min(...samples);
}

/** Let pending I/O and timers settle before sampling. */
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

/**
 * Start an MCP HTTP server that answers `tools/call` as SSE when
 * streamCalls is set, otherwise plain JSON.
 *
 * @param {object} options - { streamCalls }
 * @returns {Promise<{ url: string, close: Function }>}
 */
function startHTTPServer({ streamCalls = false } = {}) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        if (payload.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0', id: payload.id,
            result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mem-http' } }
          }));
        } else if (payload.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { tools: [TOOL_SCHEMA] } }));
        } else if (payload.method === 'tools/call') {
          if (streamCalls && (req.headers.accept || '').includes('text/event-stream')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0', method: 'notifications/progress',
              params: { progressToken: 't', progress: 50, total: 100 }
            })}\n\n`);
            res.write(`event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0', id: payload.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
            })}\n\n`);
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0', id: payload.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
          }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: {} }));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise(r => server.close(r))
    }));
  });
}

/**
 * Build a fake stdio MCP spawn whose FIRST spawned process dies on the
 * first `tools/call`; every respawned process answers normally. This is
 * the canonical "one reconnect cycle" server used by the reconnect
 * memory test.
 *
 * @returns {Function} - spawnImpl
 */
function makeReconnectSpawn() {
  let spawnCount = 0;
  return () => {
    spawnCount += 1;
    const isFirst = spawnCount === 1;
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
    child.stdin.write = chunk => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        setTimeout(() => {
          if (msg.id === undefined) return;
          // First spawn: die on the first call so the client reconnects.
          if (isFirst && msg.method === 'tools/call') {
            child._callbacks.close && child._callbacks.close(1, null);
            return;
          }
          let result;
          if (msg.method === 'initialize') {
            result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mem-stdio' } };
          } else if (msg.method === 'tools/list') {
            result = { tools: [{ ...TOOL_SCHEMA, idempotent: true }] };
          } else if (msg.method === 'tools/call') {
            result = { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
          }
          child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
        }, 1);
      }
      return true;
    };
    return child;
  };
}

describe('Memory regression (heap deltas)', () => {
  const hosts = [];
  const clients = [];
  const connectors = [];

  after(async () => {
    for (const c of connectors) c.disconnect();
    for (const c of clients) await c.close().catch(() => {});
    for (const h of hosts) await h.close().catch(() => {});
  });

  it('should keep the streaming path heap bounded and non-accelerating', async () => {
    const host = await startHTTPServer({ streamCalls: true });
    hosts.push(host);
    const client = new MCPClient(host.url, { maxRetries: 2, retryDelayMs: 5 });
    clients.push(client);
    await client.initialize();
    await client.listTools();

    // Phase 1: first 100 streaming calls.
    const before1 = sampleHeap();
    for (let i = 0; i < 100; i++) {
      await client.callToolStreaming('mem_tool', { id: String(i) }, { onProgress() {} });
    }
    await settle();
    const after1 = sampleHeap();

    // Phase 2: 100 more streaming calls — a leak would keep growing here.
    const before2 = sampleHeap();
    for (let i = 0; i < 100; i++) {
      await client.callToolStreaming('mem_tool', { id: `b${i}` }, { onProgress() {} });
    }
    await settle();
    const after2 = sampleHeap();

    const phase1 = after1 - before1;
    const phase2 = after2 - before2;
    const total = after2 - before1;

    assert.ok(
      total < ABSOLUTE_CEILING,
      `streaming path retained ${(total / 1048576).toFixed(2)} MB — over the ` +
      `${(ABSOLUTE_CEILING / 1048576).toFixed(0)} MB ceiling (possible leak)`
    );
    assert.ok(
      phase2 <= phase1 * 3 + ACCELERATION_SLACK,
      `streaming path grew ${(phase2 / 1048576).toFixed(2)} MB in phase 2 vs ` +
      `${(phase1 / 1048576).toFixed(2)} MB in phase 1 — growth is accelerating (possible leak)`
    );
  });

  it('should keep per-chunk growth bounded in a single long streaming run', async () => {
    // One long streaming run (5 chunks × 200 calls = 1000 SSE calls).
    // A slow leak accumulates *across* chunks: the heap sampled at the
    // start of later chunks would sit persistently above the first
    // chunk's baseline. The two-phase guard in the first test only
    // compares two windows; this test samples every chunk boundary and
    // asserts both per-chunk deltas and cross-chunk baseline drift.
    const host = await startHTTPServer({ streamCalls: true });
    hosts.push(host);
    const client = new MCPClient(host.url, { maxRetries: 2, retryDelayMs: 5 });
    clients.push(client);
    await client.initialize();
    await client.listTools();

    const CHUNKS = 5;
    const CALLS_PER_CHUNK = 200;
    // Per-chunk ceiling: a leak that is invisible in a two-phase check
    // but grows steadily must still trip this bound long before the
    // absolute ceiling does.
    const PER_CHUNK_CEILING = ABSOLUTE_CEILING / 2;

    const chunkStarts = [];
    const chunkDeltas = [];

    for (let c = 0; c < CHUNKS; c++) {
      const before = sampleHeap();
      chunkStarts.push(before);
      for (let i = 0; i < CALLS_PER_CHUNK; i++) {
        await client.callToolStreaming('mem_tool', { id: `c${c}-${i}` }, { onProgress() {} });
      }
      await settle();
      const after = sampleHeap();
      chunkDeltas.push(after - before);
    }

    // Per-chunk deltas stay bounded.
    for (let c = 0; c < CHUNKS; c++) {
      assert.ok(
        chunkDeltas[c] < PER_CHUNK_CEILING,
        `chunk ${c} grew ${(chunkDeltas[c] / 1048576).toFixed(2)} MB — over the ` +
        `${(PER_CHUNK_CEILING / 1048576).toFixed(0)} MB per-chunk ceiling (possible leak)`
      );
    }

    // No monotonic baseline drift: later chunks start near the first.
    const baseline = chunkStarts[0];
    for (let c = 1; c < CHUNKS; c++) {
      const drift = chunkStarts[c] - baseline;
      assert.ok(
        drift <= ACCELERATION_SLACK,
        `chunk ${c} started ${(drift / 1048576).toFixed(2)} MB above the first chunk — ` +
        `heap is drifting upward across chunks (possible slow leak)`
      );
    }

    // Whole-run total also stays under the absolute ceiling.
    const total = chunkStarts[CHUNKS - 1] + chunkDeltas[CHUNKS - 1] - baseline;
    assert.ok(
      total < ABSOLUTE_CEILING,
      `long streaming run retained ${(total / 1048576).toFixed(2)} MB — over the ` +
      `${(ABSOLUTE_CEILING / 1048576).toFixed(0)} MB ceiling (possible leak)`
    );
  });

  it('should keep reconnect cycles heap bounded', async () => {
    // 40 full reconnect cycles: init -> dying call -> retried -> close.
    const CYCLES = 40;
    const before = sampleHeap();
    let reconnects = 0;

    for (let i = 0; i < CYCLES; i++) {
      const client = new MCPStdioClient('mem-flaky', {
        args: [],
        spawnImpl: makeReconnectSpawn(),
        maxRetries: 2,
        retryDelayMs: 1
      });
      clients.push(client);
      await client.initialize();
      const result = await client.callTool('mem_tool', { id: String(i) }, { idempotent: true });
      assert.strictEqual(result.content[0].text, '{"ok":true}');
      reconnects += client.getReconnectStats().reconnects;
      await client.close();
    }

    await settle();
    const delta = sampleHeap() - before;

    // Sanity: the workload really did reconnect every cycle.
    assert.strictEqual(reconnects, CYCLES, 'every cycle should have reconnected once');

    assert.ok(
      delta < ABSOLUTE_CEILING,
      `reconnect workload retained ${(delta / 1048576).toFixed(2)} MB — over the ` +
      `${(ABSOLUTE_CEILING / 1048576).toFixed(0)} MB ceiling (possible leak)`
    );
  });

  it('should keep repeated mixed batches heap bounded without monotonic growth', async () => {
    const host = await startHTTPServer();
    hosts.push(host);
    const connector = new Connector({});
    connectors.push(connector);
    await connector.connect('mcp', { serverUrl: host.url, name: 'mem' });

    const ROUNDS = 10;
    const CALLS_PER_ROUND = 30;
    const heapByRound = [];

    for (let round = 0; round < ROUNDS; round++) {
      if (round === 0 || round === ROUNDS - 1) {
        heapByRound.push({ round, heap: sampleHeap() });
      }
      const calls = [];
      for (let i = 0; i < CALLS_PER_ROUND; i++) {
        calls.push({ tool: 'mem_mem_tool', args: { id: `${round}-${i}` } });
      }
      const results = await connector.callMany(calls, { concurrency: 8 });
      assert.strictEqual(results.filter(r => r.success).length, CALLS_PER_ROUND);
      await settle();
    }

    const [first, last] = heapByRound;
    const delta = last.heap - first.heap;

    assert.ok(
      delta < ABSOLUTE_CEILING,
      `batch workload retained ${(delta / 1048576).toFixed(2)} MB across ${ROUNDS} rounds — ` +
      `over the ${(ABSOLUTE_CEILING / 1048576).toFixed(0)} MB ceiling (possible leak)`
    );
    // Round-trip safety: later rounds must not sit persistently higher.
    assert.ok(
      last.heap <= first.heap + ACCELERATION_SLACK,
      `heap grew ${(delta / 1048576).toFixed(2)} MB from round 1 to round ${ROUNDS} — ` +
      `memory is not being released between batches`
    );
  });
});
