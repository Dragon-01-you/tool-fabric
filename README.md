# Tool Fabric

**Universal Tool Adapter Layer for AI Agents** — connect any tool with one line of code.

Tool Fabric turns verbose MCP/OpenAPI/CLI tool schemas into a compact unified format (60-70% token savings), discovers tools already configured on your machine, syncs remote tool registries, and routes tasks to the right tools automatically.

## 🚀 Features

### Core (v0.x — stable)

- **One-line connection**: `connect('mcp' | 'openapi' | 'cli', config)`
- **60%+ token savings**: unified format reduces tool schema token consumption
- **Multi-format support**: MCP, OpenAPI 3.0, Swagger 2.0, CLI, generic
- **Type safety**: built-in argument validation (required + type checks)
- **Zero runtime deps**: only `yaml` and `ajv` for parsing support

### 1.0 — Smart Connectivity

- **Local MCP config scanning**: auto-discover MCP servers & tools from `.mcp.json`, `mcp-config.json`, Claude Desktop configs, and more
- **Remote MCP execution**: connect to any MCP server over Streamable HTTP/JSON-RPC (`serverUrl`) — real `tools/list` + `tools/call` round-trips, session handling, SSE + JSON responses
- **Local MCP execution (stdio)**: connect to command-based MCP servers (`command` + `args`) over JSON-RPC stdin/stdout — the same transport used by every MCP server found in local config files
- **MCP stdio streaming**: `callToolStreaming()` / `connector.callStreaming()` stream server notifications (`notifications/progress`, `notifications/message`) in real time via `_meta.progressToken`
- **MCP HTTP streaming (SSE)**: remote `serverUrl` tools stream `text/event-stream` responses incrementally; plain-JSON servers fall back automatically
- **MCP auto-reconnect (both transports)**: opt-in `maxRetries` re-issues requests after a transient failure — respawned process for stdio, fresh session (re-initialize) for HTTP 5xx/connection drops
- **Idempotency-safe retries**: read-only requests always retry; `tools/call` retries only when the tool is marked `idempotent` or `retryCalls: true` (no double-execution of side-effecting tools); per-tool hints flow through the registry catalog
- **Streaming token accounting**: in-flight progress notifications are recorded as partial token events; streamed calls are counted separately (`streamedCalls`) in usage + token reports
- **Remote registry**: sync tool catalogs from any registry URL
- **Marketplace install**: `registry.installFromRemote(url, name)` fetches a schema → registers locally → ready to call
- **Registry hosting**: `serveCatalog(catalog)` starts a reusable HTTP catalog host (used by the marketplace server side)
- **CLI discovery**: scan `PATH` for executables and register them as CLI tools
- **Real CLI execution**: `cli_*` tools run in child processes with args mapped from the unified spec; stdout captured and JSON-parsed
- **CLI security policy**: per-connector allow-list/deny-list for CLI commands + shell-mode warning (`allowedCommands`, `deniedCommands`)
- **Auto tool registration**: `discoverTools()` finds tools, `connector.addTools()` loads them
- **Dynamic tool loading**: load tools from config files or the registry at runtime

### 1.0 — Performance

- **Schema cache**: LRU cache with hit/miss statistics avoids redundant parsing
- **Batch calls**: `connector.callMany()` runs independent calls concurrently
- **Performance monitor**: timers, counters, sample metrics, memory snapshots
- **Usage statistics**: per-tool call counts, error rates, average latency
- **Token usage tracking**: session-level estimated input/output token accounting

### 1.0 — Smart Routing

- **Task-tool matching**: keyword + usage + recency scoring
- **Tool recommendations**: `recommendTools(task, tools)` returns ranked picks
- **Usage learning**: frequently-used tools rank higher; unreliable tools rank lower

### 1.0 — Tool Marketplace (prototype)

- **Tool registry**: local persisted registry (`~/.tool-fabric/registry.json`)
- **Search**: keyword search with popularity/rating boosts
- **Install**: one-line install/uninstall with install counters
- **Install from remote**: `installFromRemote(url, name)` — fetch schema → register → call
- **Host your own catalog**: `serveCatalog(catalog)` HTTP host with `/catalog.json` + `/health`

### 1.0 — Extended Parser Support

- **GraphQL**: parse SDL `type Query`/`type Mutation` fields into tools
- **gRPC (proto3)**: parse `service`/`rpc` + `message` definitions into tools
- **MCP clients**: `MCPClient` (Streamable HTTP JSON-RPC) + `MCPStdioClient` (local command stdio JSON-RPC)

## 📦 Installation

```bash
npm install tool-fabric
```

Requires Node.js 18+.

## 🎯 Quick Start

### Connect to MCP Tools

```javascript
import { connect } from 'tool-fabric';

const github = await connect('mcp', {
  tools: [
    {
      name: 'github_create_pr',
      description: 'Create a pull request',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: 'Repository name' },
          title: { type: 'string', description: 'PR title' }
        },
        required: ['repo', 'title']
      }
    }
  ]
});

const result = await github.call('github_create_pr', {
  repo: 'my-repo',
  title: 'New PR'
});
```

### Connect to a Remote MCP Server (1.0)

```javascript
import { connect } from 'tool-fabric';

// Real MCP execution over Streamable HTTP/JSON-RPC
const mcp = await connect('mcp', {
  serverUrl: 'http://localhost:3000/mcp',   // MCP Streamable HTTP endpoint
  name: 'github',                            // namespace for tool names
  headers: { Authorization: 'Bearer token' } // optional auth
});

// Tools are namespaced as `github_<toolName>`
const result = await mcp.call('github_get_issue', { repo: 'a/b', issue_number: 1 });
console.log(connector.getTokenUsageReport());
// { sessionId: 'connector', calls: 1, totalTokens: 87, byTool: {...} }
```

### Connect to a Local MCP Server over stdio (1.0)

```javascript
import { connect } from 'tool-fabric';

// Real MCP execution over JSON-RPC stdin/stdout (local command)
const mcp = await connect('mcp', {
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-github'],
  env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'xxx' } // optional
});

// Tools are namespaced as `github_<toolName>` (derived from the command)
const result = await mcp.call('github_get_issue', { repo: 'a/b', issue_number: 1 });
```

Or connect directly from a discovered MCP config entry:

```javascript
import { scanMCPConfigs, Connector } from 'tool-fabric';

const scan = await scanMCPConfigs();            // find local MCP servers
const connector = new Connector();
await connector.connectMCPServer(scan.servers[0]); // url -> HTTP, command -> stdio
```

### Discover CLI Tools from PATH (1.0)

```javascript
import { discoverCLITools, connect } from 'tool-fabric';

const cliTools = await discoverCLITools();   // curated list (git, node, curl, ...)
const connector = await connect('cli', { tools: cliTools });

// cli_* tools execute REAL child processes
const version = await connector.call('cli_node', {}); // runs `node --version`
console.log(version.stdout.trim());                   // v24.x.x
```

### Discover Tools Automatically (1.0)

```javascript
import { discoverTools, connect } from 'tool-fabric';

// Scan local MCP config files + remote registry
const tools = await discoverTools({
  sources: ['local', 'mcp', 'registry'],
  registryUrl: 'https://registry.example.com/catalog.json'
});

// Load discovered tools into a connector
const connector = await connect('mcp', { tools: [] });
await connector.addTools(tools, 'mcp');
```

### Smart Routing (1.0)

```javascript
import { connect, recommendTools } from 'tool-fabric';

const connector = await connect('openapi', { spec, baseUrl: 'https://api.github.com' });

const picks = recommendTools(
  'create a pull request on github',
  connector.getAllTools(),
  { limit: 3 }
);
// [{ tool: {...}, score: 11.3, reasons: ['keyword', 'usage'] }, ...]
```

### Batch Calls + Monitoring (1.0)

```javascript
const results = await connector.callMany([
  { tool: 'getPost', args: { id: 1 } },
  { tool: 'getUsers', args: {} },
  { tool: 'getComments', args: { postId: 1 } }
]);

console.log(connector.getUsageStats());
// { calls: 3, errors: 0, errorRate: 0, byTool: {...} }
console.log(connector.getCacheStats());
// { size, hits, misses, hitRate, ... }
```

### Streaming MCP Calls (1.0)

```javascript
import { connect } from 'tool-fabric';

// stdio transport
const mcp = await connect('mcp', {
  command: 'npx', args: ['-y', 'my-mcp-server'], name: 'mine'
});

// remote HTTP transport (SSE streaming)
const remote = await connect('mcp', {
  serverUrl: 'https://mcp.example.com/mcp', name: 'remote'
});

// Progress notifications stream in real time; the promise resolves
// with the final result. Works for BOTH transports: stdio MCP tools
// stream over JSON-RPC notifications, remote HTTP MCP tools over SSE
// (text/event-stream). Other tool types fall back to call().
const result = await mcp.callStreaming('mine_long_task', { id: 1 }, {
  onProgress: p => console.log(`progress ${p.progress}/${p.total}`),
  onNotification: n => console.log('server said:', n.params)
});
```

Or use `MCPClient.callToolStreaming()` / `MCPStdioClient.callToolStreaming()`
directly, and pass `onNotification` to the client for any id-less server
notification.

Streamed calls are accounted separately from plain calls: each in-flight
progress notification is recorded as a partial token event
(`TokenUsageTracker.recordProgress()`), and `streamedCalls` counters appear in
both `getTokenUsageReport()` and `getUsageStats().byTool`.

### Auto-Reconnect + Idempotency (1.0)

MCP servers can fail transiently — a local stdio child process crashes, or a
remote HTTP endpoint returns a 5xx / drops the connection. With `maxRetries`
enabled the client recovers automatically: for stdio it respawns the process,
for HTTP it re-runs the handshake (fresh session id) — then re-issues the
request:

```javascript
import { Connector } from 'tool-fabric';

const connector = new Connector({ maxRetries: 3, retryDelayMs: 150 });
await connector.connect('mcp', {
  serverUrl: 'https://mcp.example.com/mcp', name: 'remote',
  // per-connection overrides (defaults come from the Connector options)
  maxRetries: 2,
  retryDelayMs: 100
});

// Read-only requests (initialize, tools/list) always retry. A tools/call
// is re-issued ONLY when the tool is marked idempotent (or the client is
// created with retryCalls: true) — re-running a side-effecting tool could
// execute it twice, so this stays opt-in.
connector.getTool('remote_get_user').idempotent = true;
```

The same policy applies to the stdio transport:

```javascript
const connector = new Connector({ maxRetries: 3 });
await connector.connect('mcp', {
  command: 'npx', args: ['-y', 'my-mcp-server'], name: 'mine',
  maxRetries: 3, retryDelayMs: 150
});
```

Reconnect telemetry is aggregated into `getUsageStats()` and
`getPerfReport()` (`reconnects`, `reconnectAttempts`) for **both**
transports. See `examples/flaky-stdio.js` for a full walkthrough, and
`examples/marketplace-idempotent.js` for the end-to-end marketplace
flow — install a catalog tool (`installFromRemote`) whose publisher
marked it `idempotent: true`, register it with `registerTool()` (the
hint is preserved), and watch a transient HTTP 500 on the hosting MCP
server trigger one safe reconnect + retry instead of a failed call.
`examples/smart-marketplace.js` ties the remaining 1.0 clusters into one
offline workflow — local MCP config scanning (`scanMCPConfigs`) plus
marketplace discovery, `Recommender` scoring of a natural-language task,
`installFromRemote()` of the top-ranked tool, a real connector call, and
usage-based re-ranking (`example:smart-marketplace`). The same loop is
pinned as an automated test in `src/tests/smart-marketplace.test.js` so CI
asserts the full discovery → routing → install → execute → learn chain.

### CLI Security Policy (1.0)

```javascript
import { Connector } from 'tool-fabric';

const connector = new Connector({
  // Only these commands may run (basename or full token match)
  allowedCommands: ['git', 'ls', 'curl'],
  // These are always rejected, even if on the allow-list
  deniedCommands: ['rm'],
  // Warn once when shell:true (default: true)
  warnShellMode: true
});
```

`isCommandAllowed(command, { allowedCommands, deniedCommands })` is exported
for standalone use.

### Tool Registry + Marketplace Install (1.0)

```javascript
import { createRegistry, serveCatalog, Connector } from 'tool-fabric';

// Host side: serve a catalog
const host = await serveCatalog(catalog); // { url, close }

// Client side: install a tool from the remote marketplace
const registry = createRegistry();
const tool = await registry.installFromRemote(`${host.url}/catalog.json`, 'math_add');
// tool.schema is ready to register and call:

const connector = new Connector();
await connector.connect('custom', { tools: [] });
await connector.registerTool(tool.schema, tool.source);
const result = await connector.call('math_add', { a: 1, b: 2 });
```

Remote catalogs are validated before merging (`validateCatalog` /
`validateCatalogEntry` in `tool-fabric/validate`): malformed entries are
reported in `syncRemote()`'s `validationErrors` and skipped, and catalog
version negotiation rejects catalogs older than a requested `minVersion`:

```javascript
const result = await registry.syncRemote(url, {
  minVersion: '2.0.0',   // reject catalogs older than 2.0.0
  strict: true           // throw on catalog-level validation failures
});
// result.validationErrors -> ['tool[2]: source "wat" is not one of ...']
```

### Tool Registry (1.0)

```javascript
import { createRegistry } from 'tool-fabric';

const registry = createRegistry();
await registry.register({ name: 'github_get_pr', description: '...', tags: ['github'] });

const results = await registry.search('github');
const tool = await registry.install({ name: 'slack_send_message', description: '...' });
```

## 🔧 API Reference

### Top-level

| Function | Description |
|----------|-------------|
| `connect(toolType, config)` | Connect to tools, returns `Connector` |
| `discoverTools(options)` | Discover tools from local/registry/mcp sources |
| `convertSchema(format, schema)` | Convert a schema to unified format |
| `createRegistry(options)` | Create a `ToolRegistry` (local + remote) |
| `recommendTools(task, tools, options)` | Rank tools for a task |
| `scanMCPConfigs(options)` | Scan local MCP config files |
| `findMCPConfigFile(options)` | Locate the primary MCP config file |
| `discoverCLITools(options)` | Discover CLI tools from PATH |
| `MCPClient` | Standalone MCP Streamable HTTP client |
| `MCPStdioClient` | Standalone MCP stdio (JSON-RPC over child stdin/stdout) client |
| `serveCatalog(catalog, options)` | Reusable HTTP catalog host (marketplace server side) |
| `validateCatalog` / `validateCatalogEntry` / `compareVersions` | Catalog validation + version comparison |
| `isCommandAllowed(command, policy)` | CLI command allow/deny policy check |
| `parseArgSpec` / `buildArgv` / `runCommand` | CLI argument mapping + child-process execution |

### Connector

| Method | Description |
|--------|-------------|
| `call(toolName, args)` | Call a tool (validates args, tracks usage) |
| `callMany(calls, { concurrency })` | Batch call tools concurrently |
| `callStreaming(toolName, args, listeners)` | Call with progress/notification streaming (stdio + HTTP MCP) |
| `addTools(tools, source)` | Dynamically register tools |
| `registerTool(tool, source)` | Register a single tool |
| `getToolNames()` / `getTool(toolName)` / `getAllTools()` | Tool accessors |
| `getUsageStats()` | Per-tool usage statistics (`calls`, `errors`, `streamedCalls`, avg latency) + reconnect telemetry (`reconnects`, `reconnectAttempts`) |
| `getCacheStats()` | Schema cache statistics |
| `getPerfReport()` | Performance monitor report (+ reconnect counters) |
| `getTokenUsageReport(sessionId?)` | Session-level token usage report |
| `connectMCPServer(descriptor)` | Connect from a discovered MCP server entry (url/command) |
| `isConnected()` / `disconnect()` | Lifecycle |

### ToolRegistry

| Method | Description |
|--------|-------------|
| `register(tool)` / `registerMany(tools)` | Add tools to the registry |
| `search(query, options)` | Keyword search with ranking |
| `install(tool)` / `uninstall(name)` | Install/uninstall tools |
| `installFromRemote(url, name)` | Marketplace install: fetch schema → register locally |
| `get(name)` / `list()` | Read tools |
| `syncRemote(registryUrl, options)` | Merge a validated remote catalog (`minVersion`, `strict` options) |
| `getStatistics()` | Registry statistics |

### ToolDiscovery

| Method | Description |
|--------|-------------|
| `discover(options)` | Discover from local/registry/mcp sources |
| `loadToolsFromConfig(configPath)` | Load inline tools from a config file |
| `loadToolFromRegistry(name)` | Load a tool from the registry |
| `searchTools(keyword)` | Search discovered tools |
| `getStatistics()` | Discovery statistics |

### Other exports

- `SchemaCache` / `computeSchemaKey` / `hashString` — LRU schema caching
- `PerformanceMonitor` — instrumentation (timers/counters/samples/memory)
- `TokenUsageTracker` / `estimateTokens` — session token accounting (`recordCall` / `recordProgress` / `streamedCalls`)
- `Recommender` / `tokenize` — task-tool matching + usage learning
- `MCPParser` / `OpenAPIParser` / `GraphQLParser` / `GRPCParser` / `UnifiedConverter` — format parsers
- `loadToolsFromConfigFile` — read tool definitions from a config file
- `normalizeSpawnCommand` — normalize `[cmd, ...args]` / `cmd` spawn configs

## 📊 Token Savings

| Scenario | Original | Unified | Savings |
|----------|----------|---------|---------|
| 5 real-world MCP tools (demo) | 641 tokens | 198 tokens | **69.1%** |
| 10 realistic MCP tools (test) | 1138 tokens | 348 tokens | **69.3%** |
| Verbose realistic schemas (test) | ~5 tools | — | **70.1%** |
| AI agent simulation (10 tools) | 1102 tokens | 369 tokens | **66.5%** |
| Perf regression suite (all formats) | 783 tokens | 290 tokens | **63.0%** (bound ≥ 60%) |

The `token-savings-perf.test.js` suite pins the 1.0 acceptance bound (≥ 60%
aggregate savings) in CI — a converter regression that drops below the bound
fails the build.

## 🧪 Testing

```bash
npm test          # node --test (per-file)
npm run test:all  # single-process aggregator (works in restricted sandboxes)
npm run test:coverage  # with coverage report (93%+)
npm run lint      # eslint (0 errors, 0 warnings)
```

A GitHub Actions workflow (`.github/workflows/ci.yml`) runs lint, all tests,
coverage, `npm pack --dry-run` **and an offline examples smoke test**
(`example:smart-marketplace` + `example:basic`) on Node 18/20/22 for every push/PR.

**Current status: 324 tests, 0 failures, 93.9% line coverage, 81.6% branch coverage, clean lint.**

## 📁 Project Structure

```
tool-fabric/
├── src/
│   ├── index.js                 # Main entry (all exports)
│   ├── parsers/                 # MCP / OpenAPI / GraphQL / gRPC parsers
│   ├── converters/              # Unified format converter
│   ├── connectors/              # Connector (call, batch, streaming, usage, cache, MCP clients)
│   ├── discovery/               # Discovery + MCP config scanner + CLI scanner
│   ├── mcp/                     # MCP clients: Streamable HTTP + stdio (JSON-RPC)
│   ├── registry/                # Tool registry (marketplace) + serveCatalog host + catalog validation
│   ├── cache/                   # LRU schema cache
│   ├── performance/             # Performance monitor + token usage tracker
│   ├── router/                  # Task-tool recommender
│   ├── utils/                   # HTTP, exec (CLI execution + security policy), misc helpers
│   └── tests/                   # 324 unit + integration tests
└── examples/
    ├── basic-usage.js           # Core connect/convert usage
    ├── smart-connectivity.js    # 1.0 features demo (discovery, registry, routing)
    ├── remote-mcp.js            # Real remote MCP execution over HTTP
    ├── stdio-mcp.js             # Real local MCP execution over stdio
    ├── cli-execution.js         # Real CLI tool execution via child processes
    ├── registry-server.js       # Community registry hosting (serveCatalog API)
    ├── external-mcp.js          # Real external MCP server (HTTP + stdio, env-configurable)
    ├── mixed-batch.js           # Mixed-transport callMany benchmark (HTTP + stdio + CLI)
    ├── flaky-stdio.js           # Auto-reconnect demo against a crashing stdio server
    ├── marketplace-idempotent.js # Marketplace install → idempotent retry over a flaky remote MCP server
    ├── smart-marketplace.js      # Discovery + recommender + marketplace install in one offline workflow
    ├── benchmark.js             # End-to-end latency/memory benchmark
    ├── token-savings-demo.js    # Token savings benchmark
    ├── real-api-test.js         # Real API verification (JSONPlaceholder)
    └── ai-agent-simulation.js   # Full agent session simulation
```

CI: `.github/workflows/ci.yml` — lint + tests + coverage + pack on Node 18/20/22.

## 📝 License

MIT

## 🔗 Links

- [npm](https://www.npmjs.com/package/tool-fabric)
- [Changelog](RELEASE-NOTES.md)
- [Development Report](DEVELOPMENT-REPORT.md)
- [Verification Report](VERIFICATION-REPORT.md)
