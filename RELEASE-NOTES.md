# Release Notes

## v1.0.0 — Smart Connectivity Release

### ✨ New Features

#### 1. Smart Connectivity (most priority)
- **Local MCP config scanning** (`src/discovery/mcp-config-scanner.js`)
  - Auto-discovers MCP servers/tools from `.mcp.json`, `mcp-config.json`, `mcp-servers.json`, Claude Desktop configs, VS Code/Cursor configs, and `~/.mcp.json`
  - Normalizes all config shapes into a unified server descriptor
- **Remote MCP execution** (`src/mcp/mcp-client.js`)
  - Real MCP Streamable HTTP client: JSON-RPC 2.0 handshake (`initialize` / `notifications/initialized`), session-id header capture, cursor-paginated `tools/list`, `tools/call`
  - Handles both plain JSON and `text/event-stream` (SSE) responses
  - `Connector.connect('mcp', { serverUrl, name, headers })` connects to a live MCP server, discovers its tools (namespaced as `server_tool`) and executes calls over the real transport
  - Standalone `MCPClient` exported for raw JSON-RPC access
- **Local MCP execution over stdio** (`src/mcp/mcp-stdio-client.js`) — *new in this round*
  - Real MCP stdio client: spawns a local command and speaks JSON-RPC 2.0 over newline-delimited stdin/stdout
  - Same API shape as `MCPClient` (initialize / cursor-paginated listTools / callTool / extractText)
  - `Connector.connect('mcp', { command, args, env })` connects to command-based MCP servers, namespacing tools as `server_tool` (server name derived from the command/package, e.g. `npx -y @modelcontextprotocol/server-github` → `github_*`)
  - `Connector.connectMCPServer(descriptor)` bridges discovery → connection: feed it any server entry from `scanMCPConfigs()` (url → HTTP, command → stdio)
  - Injectable `spawnImpl`, stderr capture for diagnostics, per-request timeouts, child-exit rejection
- **MCP stdio streaming + auto-reconnect** — *new in this round*
  - Server-to-client notifications (id-less JSON-RPC like `notifications/message`) dispatched to an `onNotification` callback
  - `MCPStdioClient.callToolStreaming(name, args, { onProgress, onNotification })` sends `_meta.progressToken` and streams `notifications/progress` in real time while resolving with the same final result as `callTool()`
  - `Connector.callStreaming(toolName, args, listeners)` facade: stdio MCP tools stream; other transports fall back to `call()`
  - Opt-in `maxRetries` (default 0): a request failing because the child exited transiently is re-issued on a freshly spawned process with a fresh handshake; delay = `retryDelayMs × attempt`. Opt-in because re-issuing a `tools/call` may re-execute a side-effecting tool.
- **MCP HTTP streaming (SSE)** — *new this round*
  - `MCPClient.callToolStreaming()` consumes `text/event-stream` responses incrementally: `notifications/progress` with a matching `_meta.progressToken` are dispatched to `onProgress` in real time, every notification is forwarded to `onNotification` (per-call and client-level), and the promise resolves with the same final result as `callTool()`
  - Incremental SSE parser (`createSSEParser`) handles chunk-boundary splits and trailing unterminated events; servers answering plain JSON fall back to the buffered path automatically
  - `Connector.callStreaming()` now streams remote `serverUrl` MCP tools too (marked `streamed: true`), so both MCP transports support progress streaming
- **Per-tool idempotency hints for auto-reconnect** — *new this round*
  - `tools/call` requests are re-issued after a reconnect ONLY when the call is marked idempotent (`tool.idempotent = true`, or `MCPStdioClient.callTool(name, args, { idempotent: true })`) or the client/connector opts in with `retryCalls: true` — read-only requests (initialize, tools/list) always retry
  - Prevents double-execution of side-effecting tools when the child process dies mid-call; `MCPStdioClient.getReconnectStats()` exposes per-client telemetry
- **Reconnect telemetry** — *new this round*
  - `Connector.getUsageStats()` and `getPerfReport()` aggregate `reconnects` / `reconnectAttempts` across live stdio MCP clients
  - `examples/flaky-stdio.js` demonstrates the full flow: a server that crashes mid-call, idempotent retry, telemetry reporting, and the safe non-idempotent default
- **MCP HTTP auto-reconnect** — *new this round*
  - `MCPClient` mirrors the stdio reconnect policy: opt-in `maxRetries` (default 0), `retryDelayMs` backoff and `retryCalls` opt-in; `getReconnectStats()` exposes per-client telemetry
  - Transient failures (HTTP 5xx, network `TypeError`s, dropped connections, streams closed before their final result) reset the session and re-run the handshake (fresh `Mcp-Session-Id`) before re-issuing the request
  - Same idempotency gating as stdio: read-only requests always retry; `tools/call` only when marked idempotent or `retryCalls: true` — `callTool(name, args, { idempotent })` and `callToolStreaming(name, args, listeners, { idempotent })`
  - `Connector` wires `maxRetries`/`retryDelayMs`/`retryCalls` into remote `serverUrl` clients (connect-time and lazily-created) and passes `tool.idempotent` through both call paths; `getUsageStats()` now aggregates reconnect telemetry from the HTTP transport too
- **Registry catalog idempotency hints** — *new this round*
  - Catalog entries may carry `"idempotent": true|false`; `validateCatalogEntry()` validates the field
  - `installFromRemote()` injects the hint into the returned tool schema, so marketplace-installed tools automatically inherit their reconnect-safety hint through `connector.registerTool(tool.schema, tool.source)` (verified end-to-end in the marketplace test)
- **Streaming token accounting** — *new this round*
  - `TokenUsageTracker.recordProgress(toolName, params)` records in-flight progress notifications as partial token events (`progressEvents`, `progressTokens` per session and per tool)
  - `recordCall(..., { streamed: true })` counts streamed calls separately (`streamedCalls`); session reports, per-tool reports and `getAggregate()` expose all new counters
  - `Connector.callStreaming()` records progress events and marks streamed calls automatically; `getUsageStats().byTool` now includes `streamedCalls`
- **GitHub Actions CI** — *new this round*
  - `.github/workflows/ci.yml` runs lint, `test:all`, coverage (Node ≥ 20) and `npm pack --dry-run` on Node 18/20/22 for every push/PR
  - *This round:* added an offline **examples smoke-test step** (`example:smart-marketplace` + `example:basic`, both fully deterministic) so every CI run also verifies the flagship marketplace workflow beyond its exit code
- **Marketplace install → idempotent retry example** — *new this round*
  - `examples/marketplace-idempotent.js` (script `example:marketplace`): end-to-end flow — connect to a flaky remote HTTP MCP server → `installFromRemote()` a catalog tool whose publisher marked it `idempotent: true` → `registerTool()` preserves the hint → wire `serverUrl` → the first `tools/call` returns HTTP 500 and is safely re-issued after a reconnect (`getUsageStats().reconnects === 1`); a non-idempotent `send_email` fails instead of double-sending
- **Memory-usage regression tests** — *new this round*
  - `src/tests/memory-regression.test.js`: heap-delta bounds for the high-frequency paths — streaming (200 SSE `callToolStreaming` calls), reconnect-heavy workloads (40 full reconnect cycles, each verified via `getReconnectStats()`), and repeated `callMany` batches with a no-monotonic-growth guard
  - CI-safe by design: generous absolute ceilings (80 MB) plus a leak-acceleration check (later-phase growth must not persistently exceed earlier-phase growth)
- **Per-chunk leak detection** — *new this round*
  - `memory-regression.test.js` gains a fourth test: one long streaming run (5 chunks × 200 SSE calls) samples the heap at every chunk boundary and asserts per-chunk deltas stay under a per-chunk ceiling AND the chunk-start baseline does not drift upward — catching slow leaks that a two-phase acceleration guard can miss
- **Smart marketplace example** — *new this round*
  - `examples/smart-marketplace.js` (script `example:smart-marketplace`): one offline workflow tying discovery + routing + marketplace together — writes a temp `.mcp.json`, scans it via `scanMCPConfigs()` (plus syncs a locally-served marketplace catalog), scores the discovered tools with `Recommender` for a natural-language task, `installFromRemote()`s the top-ranked tool, registers it on a `Connector` wired to a live local MCP server, calls it for real, then re-scores to show the usage boost lifting the rank
- **Smart marketplace pinned test** — *new this round*
  - `src/tests/smart-marketplace.test.js` (3 tests) pins the example's loop as hard assertions: (1) discovery finds the inline tool + catalog tools and ranks `get_quote` first for a quote task with keyword reasons; (2) `installFromRemote` installs the top pick (installs 512→513, idempotent hint preserved in schema) and a live connector call against the local MCP server succeeds for real, with a second install bumping to 514; (3) recorded usage lifts the re-score (reasons include `usage`, `usedRecently` true, aggregate stats tracked). Passes standalone and in the full suite.
- **Remote tool registry** (`src/registry/tool-registry.js`)
  - Sync any registry URL catalog; local persisted registry at `~/.tool-fabric/registry.json`
  - Documented catalog format with tags, install counts and ratings
  - `installFromRemote(url, toolName)` — marketplace install flow: fetch schema → register locally → return the entry ready for `registerTool()` + `call()`
- **Registry catalog hosting** (`src/registry/serve.js`, `serveCatalog()`) — *new in this round*
  - Reusable HTTP host for a catalog: serves `/catalog.json` (+ `/` alias) and `/health`, 404 otherwise; configurable bind host/port/catalog path; returns `{ url, close }`
  - Replaces the ad-hoc server in the registry example; also consumed by tests and the marketplace install flow
- **Registry catalog validation + version negotiation** (`src/registry/validate.js`) — *new this round*
  - `validateCatalog()` / `validateCatalogEntry()` validate catalog shape: required name, version string, tools array; per-entry name/description/source/schema/tags/installs/rating checks
  - `syncRemote()` validates every remote catalog before merging: invalid entries are skipped and reported in `validationErrors`; `strict: true` throws on catalog-level failures
  - `minVersion` option rejects catalogs older than the requirement via `compareVersions()` (dotted versions, `v` prefix, prerelease-style string segments)
- **CLI discovery** (`src/discovery/cli-scanner.js`)
  - Scans system PATH for executables (curated allow-list by default, `includeAll` for everything)
  - Returns unified CLI tool definitions (`discoverCLITools()`), wired into `ToolDiscovery`
- **Real CLI tool execution** (`src/utils/exec.js`, `Connector._executeCLI`) — *new in this round*
  - `cli_*` tools now run REAL child processes instead of returning a stub
  - Compact args spec (`name:str, count?:int, verbose?:bool`) maps to shell-safe flags (`--name value`, booleans as presence flags, arrays repeated)
  - Multi-token commands (`command: 'git log'`) split into executable + static args when shell is disabled
  - stdout/stderr captured (capped at 1 MiB), JSON stdout parsed into `data`, exit codes/signals reported, per-command timeout with SIGKILL
  - Injectable `spawnImpl` keeps the whole pipeline unit-testable without real processes
- **CLI security policy** (`src/utils/exec.js`, `Connector`) — *new in this round*
  - Per-connector `allowedCommands` / `deniedCommands` allow/deny lists enforced before any child process is spawned (deny wins; allow-list restricts to listed commands; basename matching for path commands)
  - `isCommandAllowed(command, policy)` exported for standalone use
  - Shell mode (`shell: true`) emits a one-time security warning per connector (`warnShellMode`, default on) because argument values are not escaped
- **Auto registration & dynamic loading**
  - `ToolDiscovery.discover()` now actually scans local configs and registries
  - `Connector.addTools()` / `registerTool()` load tools at runtime from any source
  - Lazily-created MCP clients (HTTP and stdio) when server-attached tools are registered after connect

#### 2. Performance
- **Schema cache** (`src/cache/schema-cache.js`): LRU cache with stable-key hashing, TTL support, and hit/miss/eviction statistics
- **Batch calls**: `Connector.callMany()` with configurable concurrency
- **Performance monitor** (`src/performance/monitor.js`): timers, counters, sample metrics (min/max/avg), memory snapshots
- **Token usage tracking** (`src/performance/token-usage.js`)
  - Session-level token accounting: `TokenUsageTracker` with named sessions, per-tool aggregation, error tracking, share percentages
  - `Connector.getTokenUsageReport()` reports estimated input/output tokens automatically for every call
  - Injectable estimator for calibration
- **Memory-friendly**: validation metadata kept separately from token-light unified tools

#### 3. Smart Routing
- **Task-tool matching** (`src/router/recommender.js`): keyword overlap + exact-match bonus + usage-frequency boost + success-rate weighting + recency decay
- **Usage statistics**: per-tool calls, errors, success rate, average latency
- **Recommendations**: `recommendTools(task, tools)` returns ranked picks with reasons

#### 4. Tool Marketplace (prototype)
- Tool registration, keyword search with popularity/rating ranking, install/uninstall
- Disk persistence with graceful fallback
- Remote catalog sync verified over a live local HTTP server
- **Registry hosting example** (`examples/registry-server.js`) — *new in this round*: reusable `serveCatalog()` API + marketplace install flow (`installFromRemote`), consumed end-to-end by `syncRemote()` and `discoverTools()`

#### 5. Extended Parser Support
- **GraphQL** (`src/parsers/graphql.js`): parses SDL `type Query`/`Mutation`/`Subscription` fields into tools with argument types, required flags and descriptions
- **gRPC / proto3** (`src/parsers/grpc.js`): parses `service`/`rpc` definitions and request `message` fields into tools, including streaming RPCs and `repeated`/`map` fields

### 🔧 Fixes & Improvements
- Unified args string now consistently uses compact types: `repo:str, body?:str` (was mixing `repo:string` / `body:str?`)
- `_convertMCP` handles both raw schemas (`inputSchema`) and parsed definitions (`parameters`)
- OpenAPI parser rejects unparseable spec strings (was silently returning empty)
- Connector argument validation now works for MCP tools (metadata kept after conversion)
- Integration tests made hermetic (no real network dependency for OpenAPI flow)
- MCP config scanner gains `includeHome` option for hermetic scans
- CLI tool name sanitization normalizes dashes/dots to underscores (`cli_my_tool_v1`)
- Zero eslint warnings across `src/` (added `.eslintrc.json`, clean `npm run lint`)

### 🧪 Quality
- **324 tests passing** (was 323), **93.9% line coverage / 81.6% branch coverage** (target: 80%+)
- New test this round: `smart-marketplace.test.js` invalid-catalog path — `installFromRemote` of a tool missing from the catalog rejects with a descriptive error, leaves no partial registration, and a follow-up install of a real catalog tool still succeeds (324th test; pinned alongside the 3 smart-marketplace loop tests)
- New test suite this round: `smart-marketplace.test.js` — discovery + routing + marketplace install + real execution + usage learning pinned as 3 automated tests (deterministic, CI-safe; no external network)
- CI this round: added an offline examples smoke-test step (`example:smart-marketplace` + `example:basic`) to `.github/workflows/ci.yml`
- New test this round: `memory-regression.test.js` per-chunk case — one long streaming run (5×200 SSE calls) with per-chunk heap-delta ceilings and a chunk-start baseline drift guard (slow-leak detection beyond the two-phase check)
- New example this round: `smart-marketplace.js` — offline workflow combining local MCP config scan (`scanMCPConfigs`) + marketplace discovery/sync + `Recommender` scoring + `installFromRemote` + real connector call + usage-based re-ranking
- New test suite this round: `memory-regression.test.js` — heap-delta bounds for streaming (SSE), reconnect-heavy and repeated-batch workloads with leak-acceleration guards
- New test this round: `mcp-http-reconnect.test.js` lazy-client case — a marketplace-installed tool (raw schema with idempotent hint via `registerTool`) wired to a flaky remote server recovers an HTTP 500 through the lazily-created MCP client (`getUsageStats().reconnects === 1`)
- New example this round: `marketplace-idempotent.js` — marketplace install → idempotent retry over a flaky remote MCP server (HTTP 500 recovered, non-idempotent call safely fails)
- New test suite this round: `mcp-http-reconnect.test.js` — HTTP 5xx retry on tools/list/initialize, non-idempotent `tools/call` NOT retried, idempotent retry, `retryCalls` opt-in, SSE streaming 5xx retry, network `TypeError` retry, connector-level remote recovery + `getUsageStats().reconnects`, `streamedCalls` + progress-token accounting end-to-end
- Extended suites: catalog validation (`idempotent` field), token-usage tracker (`recordProgress`, `streamedCalls` in reports/aggregate), marketplace install (catalog idempotent hint injected into schema → `registerTool` preserves it)
- Real-spawn integration tests (stdio MCP round-trip, CLI execution) run automatically when child-process pipes are available and skip gracefully in sandboxed shells
- Token savings verified: **64.5%–70.1%** (acceptance: 60%+); the perf suite pins the 60% bound in CI
- Real API calls verified against JSONPlaceholder and live local MCP servers
- **External real-MCP verification**: `examples/external-mcp.js` verified against local reference servers (HTTP + stdio) and `callStreaming()` over HTTP; a live public MCP endpoint run could not be executed from this sandbox because outbound network is blocked (see VERIFICATION-REPORT for the exact command to run outside)

### 📦 Package
- Version bumped to `1.0.0`
- Node engines: `>=18`
- `exports` map extended: `./mcp`, `./mcp-stdio`, `./exec`, `./graphql`, `./grpc`, `./cli`, `./token-usage`, `./serve`, `./validate`
- `files` allowlist excludes tests; `npm pack --dry-run` green (41 files, 94.5 kB)
- GitHub Actions CI (`.github/workflows/ci.yml`) runs lint + `test:all` + coverage + `npm pack --dry-run` on Node 18/20/22
- Test scripts: `test`, `test:all`, `test:coverage`, `lint`; example scripts: `example:stdio-mcp`, `example:cli-exec`, `example:registry-server`, `example:benchmark`, `example:mixed-batch`, `example:external-mcp`, `example:flaky-stdio`, `example:marketplace`, `example:smart-marketplace`

### 📊 Benchmark (examples/benchmark.js)
- 2000 schema conversions ≈ 2–3 µs/op; 100 MCP calls sequential ≈ 0.8–1.1 s → concurrent (×8) ≈ 0.6 s (≈1.3× speedup)
- Memory delta for a full workload: ≈ 8 MB heapUsed
- Mixed-transport batch (`examples/mixed-batch.js` + perf regression test): HTTP MCP + stdio MCP + CLI in one `callMany()` — order preserved, 0 errors, concurrent batch beats sequential baseline; covered by a CI-safe perf regression test

### 🔜 Roadmap
- Plugin ecosystem & community registry hosting (beyond the prototype)
- Enterprise features: private tool libraries, permissions, audit logs
