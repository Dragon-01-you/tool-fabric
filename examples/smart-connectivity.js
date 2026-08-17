/**
 * Smart Connectivity Example (Tool Fabric 1.0)
 *
 * Demonstrates the new 1.0 features:
 *   1. Local MCP config file scanning + auto tool discovery
 *   2. Remote tool registry sync + search + install
 *   3. Dynamic tool loading into a connector
 *   4. Schema caching + performance monitoring
 *   5. Task-tool recommendations (smart routing)
 *   6. Batch tool calls + usage statistics
 */

import os from 'node:os';
import path from 'node:path';
import {
  connect,
  discoverTools,
  createRegistry,
  Recommender,
  scanMCPConfigs
} from '../src/index.js';

async function main() {
  console.log('🚀 Tool Fabric 1.0 - Smart Connectivity Example\n');

  // ============================================================
  // 1. Local MCP Config Scanning
  // ============================================================
  console.log('📂 1. Local MCP Config Scanning');
  console.log('='.repeat(60));

  const scan = await scanMCPConfigs({ cwd: process.cwd() });
  console.log(`Config files found: ${scan.files.length}`);
  console.log(`MCP servers discovered: ${scan.servers.length}`);
  console.log(`Inline tools discovered: ${scan.tools.length}`);

  for (const server of scan.servers.slice(0, 3)) {
    console.log(`  - ${server.name} (${server.transport}) from ${server.sourceFile}`);
  }

  // ============================================================
  // 2. Discovery (local + registry)
  // ============================================================
  console.log('\n🔍 2. Tool Discovery');
  console.log('='.repeat(60));

  const tools = await discoverTools({ sources: ['local', 'mcp'] });
  console.log(`Discovered ${tools.length} tools`);

  // ============================================================
  // 3. Tool Registry (marketplace prototype)
  // ============================================================
  console.log('\n🏪 3. Tool Registry');
  console.log('='.repeat(60));

  // Use a temp registry file for this demo
  const registry = createRegistry({
    filePath: path.join(os.tmpdir(), 'tool-fabric-demo-registry.json')
  });

  await registry.register({
    name: 'slack_send_message',
    description: 'Send a message to a slack channel',
    source: 'mcp',
    tags: ['slack', 'chat'],
    installs: 1284
  });

  await registry.register({
    name: 'github_create_pr',
    description: 'Create a pull request on github',
    source: 'openapi',
    tags: ['github', 'pr'],
    installs: 3450
  });

  const searchResults = await registry.search('github');
  console.log(`Search "github" → ${searchResults.length} results:`);
  for (const tool of searchResults) {
    console.log(`  - ${tool.name} (installs: ${tool.installs})`);
  }

  // ============================================================
  // 4. Dynamic Tool Loading
  // ============================================================
  console.log('\n📦 4. Dynamic Tool Loading');
  console.log('='.repeat(60));

  const connector = await connect('mcp', {
    tools: [
      {
        name: 'github_get_pr',
        description: 'Get a pull request by number',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string' },
            pr_number: { type: 'integer' }
          },
          required: ['repo', 'pr_number']
        }
      }
    ]
  });

  // Load a tool from the registry dynamically
  const installed = await registry.install({
    name: 'slack_send_message',
    description: 'Send a message to a slack channel',
    source: 'mcp'
  });
  await connector.registerTool(installed, 'mcp');

  console.log(`Connector now has ${connector.getToolCount()} tools:`);
  console.log(`  ${connector.getToolNames().join(', ')}`);

  // ============================================================
  // 5. Schema Cache + Performance
  // ============================================================
  console.log('\n⚡ 5. Schema Cache + Performance');
  console.log('='.repeat(60));

  console.log(`Cache stats: ${JSON.stringify(connector.getCacheStats())}`);
  console.log(`Perf report: ${JSON.stringify(connector.getPerfReport())}`);

  // ============================================================
  // 6. Smart Routing (task-tool recommendations)
  // ============================================================
  console.log('\n🧠 6. Smart Routing');
  console.log('='.repeat(60));

  const recommender = new Recommender();
  recommender.recordUsage('github_get_pr', { success: true, task: 'check pull request status' });

  const matches = recommender.recommend(
    'I need to check a pull request on github',
    connector.getAllTools(),
    { limit: 3 }
  );

  console.log('Recommendations for "check a pull request on github":');
  for (const match of matches) {
    console.log(`  - ${match.tool.name} (score: ${match.score}, reasons: ${match.reasons.join(', ')})`);
  }

  // ============================================================
  // 7. Batch Calls + Usage Stats
  // ============================================================
  console.log('\n📡 7. Batch Calls + Usage Stats');
  console.log('='.repeat(60));

  const batchResults = await connector.callMany([
    { tool: 'github_get_pr', args: { repo: 'demo', pr_number: 1 } },
    { tool: 'github_get_pr', args: { repo: 'demo', pr_number: 2 } },
    { tool: 'slack_send_message', args: { message: 'hi' } }
  ]);

  console.log(`Batch: ${batchResults.filter(r => r.success).length}/${batchResults.length} succeeded`);
  console.log(`Usage stats: ${JSON.stringify(connector.getUsageStats())}`);

  console.log('\n✅ Smart Connectivity example completed!');
  console.log('(Remove the temp registry file after the demo: ' +
    path.join(os.tmpdir(), 'tool-fabric-demo-registry.json') + ')');
}

main().catch(console.error);
