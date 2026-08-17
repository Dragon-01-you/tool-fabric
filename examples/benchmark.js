/**
 * End-to-End Performance Benchmark (Tool Fabric 1.0)
 *
 * Measures the real cost of using Tool Fabric in an agent loop:
 *
 *   - schema parsing + conversion latency (with and without cache)
 *   - batch tool-call latency through the Connector (callMany)
 *   - memory footprint before/after workload
 *   - token savings from the unified format
 *
 * Runs fully offline against an embedded mock MCP server.
 */

import http from 'node:http';
import { Connector, convertSchema, UnifiedConverter } from '../src/index.js';

const N_CALLS = 100;
const CONCURRENCY = 8;

/**
 * Start a minimal MCP Streamable HTTP server for the benchmark.
 *
 * @returns {Promise<{ url: string, close: Function }>}
 */
async function startBenchMCPServer() {
  const tools = [];
  for (let i = 0; i < 20; i++) {
    tools.push({
      name: `bench_tool_${i}`,
      description: `Benchmark tool number ${i} with a moderately long description`,
      inputSchema: {
        type: 'object',
        properties: {
          value: { type: 'string', description: 'A value' },
          count: { type: 'integer', description: 'How many' }
        },
        required: ['value']
      }
    });
  }

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      let result;
      if (payload.method === 'initialize') {
        result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'bench' } };
      } else if (payload.method === 'tools/list') {
        result = { tools };
      } else if (payload.method === 'tools/call') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({ ok: true, echo: payload.params.arguments.value })
          }]
        };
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
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

function mb(bytes) {
  return Math.round((bytes / 1024 / 1024) * 100) / 100;
}

async function main() {
  console.log('🚀 Tool Fabric 1.0 - Performance Benchmark\n');

  const mem0 = process.memoryUsage();

  // ============================================================
  // 1. Schema conversion latency + token savings
  // ============================================================
  const raw = {
    name: 'github_create_pr',
    description: 'Create a pull request in a GitHub repository with a title and body',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository name' },
        title: { type: 'string', description: 'PR title' },
        body: { type: 'string', description: 'PR body' }
      },
      required: ['repo', 'title']
    }
  };

  const converter = new UnifiedConverter();
  const converted = convertSchema('mcp', raw);
  const savings = converter.calculateTokenSavings(raw, converted);

  const N_CONV = 2000;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < N_CONV; i++) {
    convertSchema('mcp', raw);
  }
  const convMs = Number(process.hrtime.bigint() - t0) / 1e6;

  console.log('1. Schema conversion (2000 iterations):');
  console.log(`   → ${(convMs / N_CONV * 1000).toFixed(2)} µs/op`);
  console.log(`   → token savings: ${savings.savingsPercent}% (${savings.originalTokens} → ${savings.unifiedTokens} tokens)\n`);

  // ============================================================
  // 2. Connect + batch calls through the Connector
  // ============================================================
  const server = await startBenchMCPServer();
  const connector = new Connector();

  const tConnect = process.hrtime.bigint();
  await connector.connect('mcp', { serverUrl: server.url, name: 'bench' });
  const connectMs = Number(process.hrtime.bigint() - tConnect) / 1e6;

  console.log(`2. Connected to MCP server (${connector.getToolCount()} tools) in ${connectMs.toFixed(1)} ms`);

  // Sequential baseline
  const calls = [];
  for (let i = 0; i < N_CALLS; i++) {
    calls.push({ tool: 'bench_bench_tool_0', args: { value: `v${i}` } });
  }

  const tSeq = process.hrtime.bigint();
  await connector.callMany(calls, { concurrency: 1 });
  const seqMs = Number(process.hrtime.bigint() - tSeq) / 1e6;

  const tBatch = process.hrtime.bigint();
  await connector.callMany(calls, { concurrency: CONCURRENCY });
  const batchMs = Number(process.hrtime.bigint() - tBatch) / 1e6;

  console.log(`3. ${N_CALLS} calls sequential:   ${seqMs.toFixed(1)} ms (${(seqMs / N_CALLS).toFixed(2)} ms/call)`);
  console.log(`   ${N_CALLS} calls concurrency ${CONCURRENCY}: ${batchMs.toFixed(1)} ms (${(batchMs / N_CALLS).toFixed(2)} ms/call)`);
  console.log(`   → speedup: ${(seqMs / batchMs).toFixed(2)}x\n`);

  // ============================================================
  // 3. Memory
  // ============================================================
  global.gc && global.gc();
  const mem1 = process.memoryUsage();
  console.log('4. Memory (heapUsed):');
  console.log(`   → before workload: ${mb(mem0.heapUsed)} MB`);
  console.log(`   → after workload:  ${mb(mem1.heapUsed)} MB`);
  console.log(`   → delta:           ${mb(mem1.heapUsed - mem0.heapUsed)} MB`);

  // ============================================================
  // 4. Performance monitor report
  // ============================================================
  console.log('\n5. Usage stats:');
  console.log(`   ${JSON.stringify(connector.getUsageStats(), null, 2)}`);

  connector.disconnect();
  await server.close();
  console.log('\n✅ Benchmark completed!');
}

main().catch(error => {
  console.error('Benchmark failed:', error.message);
  process.exitCode = 1;
});
