# Changelog

All notable changes to Tool Fabric will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- (upcoming features)

### Changed
- (upcoming changes)

### Fixed
- (upcoming fixes)

## [1.0.0] - 2025-XX-XX

### Added

#### Smart Connectivity
- Local MCP config scanning (`.mcp.json`, `mcp-config.json`, Claude Desktop configs)
- Remote MCP execution over Streamable HTTP/JSON-RPC
- Local MCP execution over stdio (JSON-RPC)
- MCP stdio streaming with progress notifications
- MCP HTTP streaming (SSE)
- Auto-reconnect with idempotency-safe retries
- Streaming token accounting
- Remote tool registry sync
- Marketplace install (`installFromRemote`)
- Registry hosting (`serveCatalog`)
- CLI discovery from PATH
- Real CLI tool execution with security policy
- Auto tool registration and dynamic loading

#### Performance
- LRU schema cache with hit/miss statistics
- Batch calls with `callMany()` concurrent execution
- Performance monitor (timers, counters, samples, memory)
- Token usage tracking per session and per tool

#### Smart Routing
- Task-tool matching with keyword + usage + recency scoring
- Tool recommendations via `recommendTools()`
- Usage learning (frequently-used tools rank higher)

#### Tool Marketplace
- Local persisted registry (`~/.tool-fabric/registry.json`)
- Keyword search with popularity/rating ranking
- Install/uninstall with install counters
- Remote catalog sync with validation
- Catalog hosting with version negotiation

#### Extended Parser Support
- GraphQL SDL parsing (`type Query`/`Mutation`)
- gRPC proto3 parsing (`service`/`rpc` definitions)
- MCP clients: `MCPClient` (HTTP) + `MCPStdioClient` (stdio)

### Fixed
- Unified args string consistently uses compact types
- OpenAPI parser rejects unparseable spec strings
- Connector argument validation works for MCP tools
- CLI tool name sanitization normalizes dashes/dots
- Zero eslint warnings across `src/`

### Quality
- 324 tests passing
- 93.9% line coverage / 81.6% branch coverage
- GitHub Actions CI on Node 18/20/22
- Offline examples smoke test in CI

## [0.1.0] - 2025-XX-XX

### Added
- Initial release
- MCP parser
- OpenAPI parser
- Unified format converter
- Basic connector
- Token savings demo

---

## Types of Changes

- **Added** for new features
- **Changed** for changes in existing functionality
- **Deprecated** for soon-to-be removed features
- **Removed** for now removed features
- **Fixed** for any bug fixes
- **Security** in case of vulnerabilities