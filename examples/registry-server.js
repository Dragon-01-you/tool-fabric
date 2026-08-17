/**
 * Community Registry Hosting (Tool Fabric 1.0)
 *
 * Demonstrates the "tool marketplace" hosting side using the reusable
 * `serveCatalog()` API: a small HTTP server that serves a catalog in
 * the documented registry format, which any Tool Fabric client can
 * sync via `syncRemote()` / `installFromRemote()` / `discover()`.
 *
 * The catalog format:
 *   {
 *     "name": "community",
 *     "version": "1.0.0",
 *     "tools": [
 *       { "name": "...", "description": "...", "source": "openapi",
 *         "schema": {...}, "tags": [...], "installs": 1284, "rating": 4.7 }
 *     ]
 *   }
 */

import { ToolDiscovery, createRegistry, serveCatalog } from '../src/index.js';

// The community catalog served by this prototype host
const CATALOG = {
  name: 'community',
  version: '1.0.0',
  tools: [
    {
      name: 'weather_get_current',
      description: 'Get current weather for a city',
      source: 'openapi',
      tags: ['weather', 'public'],
      installs: 1284,
      rating: 4.7,
      schema: {
        name: 'weather_get_current',
        description: 'Get current weather for a city',
        endpoint: { path: '/v1/current.json', method: 'GET' }
      }
    },
    {
      name: 'news_top_headlines',
      description: 'Fetch the top news headlines',
      source: 'openapi',
      tags: ['news', 'public'],
      installs: 950,
      rating: 4.5,
      schema: {
        name: 'news_top_headlines',
        description: 'Fetch the top news headlines',
        endpoint: { path: '/v2/top-headlines', method: 'GET' }
      }
    },
    {
      name: 'math_add',
      description: 'Add two numbers',
      source: 'mcp',
      tags: ['math', 'demo'],
      installs: 512,
      rating: 4.9,
      schema: {
        name: 'math_add',
        description: 'Add two numbers',
        inputSchema: {
          type: 'object',
          properties: { a: { type: 'number' }, b: { type: 'number' } },
          required: ['a', 'b']
        }
      }
    }
  ]
};

async function main() {
  console.log('🚀 Tool Fabric 1.0 - Community Registry Hosting (serveCatalog API)\n');

  // ============================================================
  // 1. Host the catalog via the reusable serveCatalog() API
  // ============================================================
  const host = await serveCatalog(CATALOG);
  console.log(`1. Registry host listening at ${host.url}\n`);

  // ============================================================
  // 2. Client side: sync the remote catalog into a local registry
  // ============================================================
  const registry = createRegistry({ persist: false });
  const sync = await registry.syncRemote(`${host.url}/catalog.json`);
  console.log(`2. Synced remote catalog: +${sync.added} tools (total ${sync.total})\n`);

  // ============================================================
  // 3. Search the marketplace
  // ============================================================
  const results = await registry.search('weather');
  console.log('3. Marketplace search for "weather":');
  for (const tool of results) {
    console.log(`   - ${tool.name} (installs: ${tool.installs}, rating: ${tool.rating})`);
  }
  console.log('');

  // ============================================================
  // 4. Marketplace install: fetch schema -> register locally
  // ============================================================
  const installed = await registry.installFromRemote(
    `${host.url}/catalog.json`,
    'math_add'
  );
  console.log(`4. Installed "${installed.name}" from remote (installs now ${installed.installs})`);
  console.log(`   schema keys: ${Object.keys(installed.schema).join(', ')}\n`);

  // ============================================================
  // 5. Full discovery flow: registry + local sources
  // ============================================================
  const discovery = new ToolDiscovery({ registry: createRegistry({ persist: false }) });
  const tools = await discovery.discover({
    sources: ['registry'],
    registryUrl: `${host.url}/catalog.json`
  });
  console.log(`5. discoverTools({ sources: ['registry'] }) → ${tools.length} tools`);
  for (const tool of tools) {
    console.log(`   - ${tool.name} [${tool.registry}]`);
  }

  await host.close();
  console.log('\n✅ Registry hosting example completed!');
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
