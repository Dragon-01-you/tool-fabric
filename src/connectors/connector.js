/**
 * Tool Connector
 * 
 * Main interface for connecting to and using tools.
 * Provides a unified API for all tool types.
 */

import { MCPParser } from '../parsers/mcp.js';
import { OpenAPIParser } from '../parsers/openapi.js';
import { UnifiedConverter } from '../converters/unified.js';
import { SchemaCache, computeSchemaKey } from '../cache/schema-cache.js';
import { PerformanceMonitor } from '../performance/monitor.js';
import { TokenUsageTracker } from '../performance/token-usage.js';
import { MCPClient } from '../mcp/mcp-client.js';
import { MCPStdioClient } from '../mcp/mcp-stdio-client.js';
import { buildArgv, runCommand, isCommandAllowed } from '../utils/exec.js';

export class Connector {
  constructor(options = {}) {
    this.tools = new Map();
    // Validation metadata kept separate from the token-light unified tools
    // so required-argument and type checks still work after conversion.
    this._validation = new Map();
    this.mcpParser = new MCPParser();
    this.openapiParser = new OpenAPIParser();
    this.converter = new UnifiedConverter(options.converter);
    // Performance features (schema caching + instrumentation)
    this.schemaCache = new SchemaCache(options.cache || {});
    this.monitor = new PerformanceMonitor(options.monitor || {});
    this.caching = options.caching !== false;
    // Inline MCP tools (no serverUrl) return a mock result on call().
    // Set to false to throw a descriptive error instead.
    this.mockInlineMCP = options.mockInlineMCP !== false;
    this.connected = false;
    this.toolType = null;
    this.config = null;
    // MCP HTTP clients keyed by serverUrl (for remote MCP servers)
    this.mcpClients = new Map();
    // MCP stdio clients keyed by normalized command string (for local servers)
    this.mcpStdioClients = new Map();
    // CLI execution settings (injectable spawn for tests)
    this.execOptions = {
      spawnImpl: options.spawnImpl,
      shell: options.shell === true,
      timeoutMs: options.cliTimeoutMs || 30000,
      cwd: options.cwd,
      env: options.env,
      maxRetries: options.maxRetries,
      retryDelayMs: options.retryDelayMs,
      onNotification: options.onNotification,
      // Re-issue side-effecting tools/call on reconnect even without an
      // idempotency hint (legacy behavior; off by default for safety).
      retryCalls: options.retryCalls === true
    };
    // CLI security policy (allow/deny lists) + shell-mode guard
    this.allowedCommands = options.allowedCommands || null;
    this.deniedCommands = options.deniedCommands || null;
    this.warnShellMode = options.warnShellMode !== false;
    this._shellWarningIssued = false;
    // Session-level token accounting (estimated input/output tokens)
    this.tokenUsage = new TokenUsageTracker(options.tokenUsage || {});
    if (options.autoTrackTokens !== false) {
      this.tokenUsage.startSession('connector');
    }
    // Usage statistics (call counts, errors, timings)
    this.usage = {
      calls: 0,
      errors: 0,
      totalDurationMs: 0,
      byTool: new Map()
    };
  }

  /**
   * Connect to a tool or tool set
   * 
   * @param {string} toolType - Type of tool (mcp, openapi, cli, etc.)
   * @param {object} config - Configuration for the tool
   * @returns {Promise<void>}
   * 
   * @example
   * // Connect to MCP server
   * const connector = new Connector();
   * await connector.connect('mcp', {
   *   serverUrl: 'http://localhost:3000',
   *   tools: [...]
   * });
   * 
   * // Connect to OpenAPI spec
   * await connector.connect('openapi', {
   *   spec: { openapi: '3.0.0', ... },
   *   baseUrl: 'https://api.example.com'
   * });
   */
  async connect(toolType, config = {}) {
    this.toolType = toolType.toLowerCase();
    this.config = config;

    try {
      switch (this.toolType) {
        case 'mcp':
          await this._connectMCP(config);
          break;
        case 'openapi':
          await this._connectOpenAPI(config);
          break;
        case 'cli':
          await this._connectCLI(config);
          break;
        default:
          await this._connectGeneric(config);
      }

      this.connected = true;
    } catch (error) {
      throw new Error(`Failed to connect to ${toolType}: ${error.message}`);
    }
  }

  /**
   * Connect to MCP server
   *
   * Supports three configurations:
   *   - `tools` array: inline (already-parsed or raw) tool schemas
   *   - `serverUrl`: remote Streamable HTTP MCP server
   *   - `command`: local stdio MCP server (e.g. from an MCP config file)
   *
   * @param {object} config - MCP configuration
   */
  async _connectMCP(config) {
    const { tools, serverUrl, command } = config;

    if (Array.isArray(tools)) {
      // Direct tools array (parsing + conversion optionally cached)
      const parsedTools = this.caching
        ? tools.map(raw => this.schemaCache.getOrCompute(
            `mcp:parse:${computeSchemaKey(raw)}`,
            () => this.mcpParser.parse(raw)
          ))
        : this.mcpParser.parseMultiple(tools);

      const unifiedTools = this.converter.convertMultiple('mcp', parsedTools);
      
      for (let i = 0; i < unifiedTools.length; i++) {
        const tool = unifiedTools[i];
        this.tools.set(tool.name, tool);
        this._validation.set(tool.name, parsedTools[i].parameters || []);
      }
    } else if (serverUrl) {
      await this._connectMCPRemote(config);
    } else if (command) {
      await this._connectMCPStdio(config);
    } else {
      throw new Error('MCP config must include tools array, serverUrl, or command');
    }
  }

  /**
   * Connect to a local MCP server over the stdio transport.
   *
   * Spawns the configured command, performs the initialize handshake,
   * lists the server's tools and registers each one as a unified tool
   * with a `serverCommand` attachment so calls are routed back to the
   * spawned process over JSON-RPC stdin/stdout.
   *
   * @param {object} config - MCP config with command
   * @private
   */
  async _connectMCPStdio(config) {
    const { command, args, env, cwd, name, timeoutMs, spawnImpl, onStderr, onNotification, maxRetries, retryDelayMs } = config;

    const client = new MCPStdioClient(command, {
      args,
      env,
      cwd,
      timeoutMs,
      spawnImpl: spawnImpl || this.execOptions.spawnImpl,
      onStderr,
      onNotification,
      maxRetries,
      retryDelayMs
    });

    await client.initialize();
    const remoteTools = await client.listTools();

    const commandKey = `${command}${Array.isArray(args) ? ` ${args.join(' ')}` : ''}`;
    this.mcpStdioClients.set(commandKey, client);

    const parsedTools = this.mcpParser.parseMultiple(remoteTools);
    const unifiedTools = this.converter.convertMultiple('mcp', parsedTools);

    const serverName = name || this._stdioServerName(command, args);

    for (let i = 0; i < unifiedTools.length; i++) {
      const tool = unifiedTools[i];
      // Namespaced registration: `serverName_toolName` so multiple
      // servers never collide. Keep the bare name for the remote call.
      tool.remoteName = tool.name;
      tool.name = `${serverName}_${tool.name}`;
      tool.serverCommand = command;
      tool.serverArgs = Array.isArray(args) ? args : [];
      tool.serverName = serverName;
      // Preserve an optional per-tool idempotency hint (reconnect safety)
      if (remoteTools[i] && remoteTools[i].idempotent === true) {
        tool.idempotent = true;
      }
      this.tools.set(tool.name, tool);
      this._validation.set(tool.name, parsedTools[i].parameters || []);
    }
  }

  /**
   * Derive a stable server name from a stdio command (+args).
   *
   * Strips path and common launcher wrappers (npx, node, bun) and picks
   * the most meaningful segment: the package name when present in args
   * (e.g. `npx -y @modelcontextprotocol/server-github` -> `github`),
   * otherwise the last command token.
   *
   * @param {string} command - Spawn command
   * @param {Array<string>} [args=[]] - Spawn arguments
   * @returns {string} - Normalized server name
   * @private
   */
  _stdioServerName(command, args = []) {
    const LAUNCHERS = ['npx', 'node', 'bun', 'deno', 'pnpm', 'yarn'];

    // 1. Package-like args win: @scope/name, name, or a path to a server script
    for (const arg of [...args].reverse()) {
      if (!arg || arg.startsWith('-')) continue;
      // Skip inline code and blob-like arguments (e.g. `node -e "..."`)
      if (/\s/.test(arg) || arg.length > 80) continue;
      // Strip scoped prefix and trailing version/file bits
      const candidate = arg.split('/').pop()
        .replace(/\.(js|mjs|cjs)$/i, '')
        .replace(/@.*$/, '');
      if (candidate && !LAUNCHERS.includes(candidate.toLowerCase())) {
        const name = candidate.replace(/^server-/, '').replace(/-/g, '_');
        if (name) return name;
      }
    }

    // 2. Fall back to the command token
    const base = String(command).split(/[\\/]/).pop() || 'mcp';
    const parts = base.split(/[^a-zA-Z0-9_-]+/).filter(Boolean);
    const meaningful = parts.filter(p => !LAUNCHERS.includes(p.toLowerCase()));
    const chosen = meaningful.length > 0 ? meaningful[meaningful.length - 1] : parts[parts.length - 1] || 'mcp';
    return chosen.replace(/^server-/, '').replace(/-/g, '_') || 'mcp';
  }

  /**
   * Connect to an MCP server discovered from a local config file.
   *
   * Accepts either a raw scanner server entry ({ command, args, env,
   * url, transport }) or the richer discovery descriptor
   * ({ server: {...}, configFile }).
   *
   * @param {object} entry - Discovered MCP server descriptor
   * @param {object} options - Extra connect options (name, headers, ...)
   * @returns {Promise<void>}
   *
   * @example
   * const scan = await scanMCPConfigs();
   * const connector = new Connector();
   * await connector.connectMCPServer(scan.servers[0]);
   */
  async connectMCPServer(entry, options = {}) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('connectMCPServer requires a server descriptor');
    }

    const server = entry.server && typeof entry.server === 'object' ? entry.server : entry;
    const name = options.name || entry.name;

    const config = {
      name,
      headers: options.headers,
      timeoutMs: options.timeoutMs,
      spawnImpl: options.spawnImpl,
      onNotification: options.onNotification,
      maxRetries: options.maxRetries,
      retryDelayMs: options.retryDelayMs,
      retryCalls: options.retryCalls
    };

    if (server.url) {
      config.serverUrl = server.url;
    } else if (server.command) {
      config.command = server.command;
      config.args = server.args;
      config.env = server.env;
    } else {
      throw new Error(`MCP server descriptor for "${name || 'unnamed'}" has neither url nor command`);
    }

    await this.connect('mcp', config);
  }

  /**
   * Connect to a remote MCP server over Streamable HTTP.
   *
   * Performs the MCP initialize handshake, lists the server's tools
   * and registers each one as a unified tool with a `serverUrl`
   * attachment so calls are routed to the real server.
   *
   * @param {object} config - MCP config with serverUrl
   * @private
   */
  async _connectMCPRemote(config) {
    const { serverUrl, name, headers, timeoutMs, fetchImpl, maxRetries, retryDelayMs, retryCalls } = config;

    const client = new MCPClient(serverUrl, {
      headers,
      timeoutMs,
      fetchImpl,
      // Auto-reconnect policy for the remote HTTP transport
      maxRetries: maxRetries === undefined ? this.execOptions.maxRetries : maxRetries,
      retryDelayMs: retryDelayMs === undefined ? this.execOptions.retryDelayMs : retryDelayMs,
      retryCalls: retryCalls === undefined ? this.execOptions.retryCalls : retryCalls
    });

    await client.initialize();
    const remoteTools = await client.listTools();

    this.mcpClients.set(serverUrl, client);

    const parsedTools = this.mcpParser.parseMultiple(remoteTools);
    const unifiedTools = this.converter.convertMultiple('mcp', parsedTools);

    const serverName = name || new URL(serverUrl).hostname || serverUrl;

    for (let i = 0; i < unifiedTools.length; i++) {
      const tool = unifiedTools[i];
      // Namespaced registration: `serverName_toolName` so multiple
      // servers never collide. Keep the bare name for the remote call.
      tool.remoteName = tool.name;
      tool.name = `${serverName}_${tool.name}`;
      tool.serverUrl = serverUrl;
      tool.serverName = serverName;
      // Preserve an optional per-tool idempotency hint (reconnect safety)
      if (remoteTools[i] && remoteTools[i].idempotent === true) {
        tool.idempotent = true;
      }
      this.tools.set(tool.name, tool);
      this._validation.set(tool.name, parsedTools[i].parameters || []);
    }
  }

  /**
   * Connect to OpenAPI spec
   * 
   * @param {object} config - OpenAPI configuration
   */
  async _connectOpenAPI(config) {
    const { spec, baseUrl } = config;

    if (!spec) {
      throw new Error('OpenAPI config must include spec');
    }

    const parsedTools = this.openapiParser.parse(spec);
    const unifiedTools = this.converter.convertMultiple('openapi', parsedTools);

    for (let i = 0; i < unifiedTools.length; i++) {
      const tool = unifiedTools[i];
      // Add base URL to endpoint
      if (tool.endpoint && baseUrl) {
        tool.endpoint.baseUrl = baseUrl;
      }
      this.tools.set(tool.name, tool);
      this._validation.set(tool.name, parsedTools[i].parameters || []);
    }
  }

  /**
   * Connect to CLI tools
   * 
   * @param {object} config - CLI configuration
   */
  async _connectCLI(config) {
    const { tools } = config;

    if (!Array.isArray(tools)) {
      throw new Error('CLI config must include tools array');
    }

    for (const tool of tools) {
      const unifiedTool = this.converter.convert('cli', tool);
      this.tools.set(unifiedTool.name, unifiedTool);
      this._validation.set(unifiedTool.name, tool.parameters || []);
    }
  }

  /**
   * Connect to generic tools
   * 
   * @param {object} config - Generic configuration
   */
  async _connectGeneric(config) {
    const { tools } = config;

    if (!Array.isArray(tools)) {
      throw new Error('Generic config must include tools array');
    }

    for (const tool of tools) {
      const unifiedTool = this.converter.convert('generic', tool);
      this.tools.set(unifiedTool.name, unifiedTool);
      this._validation.set(unifiedTool.name, tool.parameters || []);
    }
  }

  /**
   * Call a tool
   * 
   * @param {string} toolName - Name of the tool to call
   * @param {object} args - Arguments for the tool
   * @returns {Promise<any>} - Tool result
   * 
   * @example
   * const result = await connector.call('github_create_pr', {
   *   repo: 'my-repo',
   *   title: 'New PR',
   *   body: 'PR description'
   * });
   */
  async call(toolName, args = {}) {
    if (!this.connected) {
      throw new Error('Not connected. Call connect() first.');
    }

    const tool = this.tools.get(toolName);
    if (!tool) {
      throw new Error(`Tool not found: ${toolName}`);
    }

    // Validate arguments
    this._validateArgs(toolName, tool, args);

    // Track usage
    const start = process.hrtime.bigint();
    this.usage.calls += 1;
    let failed = false;

    try {
      // Execute based on source
      const result = await this._executeTool(tool, args);
      // Record estimated token usage for the call (input args + output)
      try {
        this.tokenUsage.recordCall(toolName, args, result, { success: true });
      } catch {
        // Token tracking is best-effort; never fail the call over it
      }
      return result;
    } catch (error) {
      failed = true;
      this.usage.errors += 1;
      try {
        this.tokenUsage.recordCall(toolName, args, { error: error.message }, { success: false });
      } catch {
        // best-effort
      }
      throw error;
    } finally {
      this._recordToolUsage(toolName, start, failed);
    }
  }

  /**
   * Call multiple tools in batch
   * 
   * Executes independent tool calls concurrently and returns results
   * keyed by tool name, preserving the input order.
   * 
   * @param {Array<{tool: string, args?: object}>} calls - List of calls
   * @param {object} options - Batch options
   * @param {number} [options.concurrency=4] - Max concurrent executions
   * @returns {Promise<Array<object>>} - Results in input order
   * 
   * @example
   * const results = await connector.callMany([
   *   { tool: 'github_get_pr', args: { repo: 'a', pr_number: 1 } },
   *   { tool: 'github_get_pr', args: { repo: 'a', pr_number: 2 } }
   * ]);
   */
  async callMany(calls, options = {}) {
    if (!Array.isArray(calls) || calls.length === 0) {
      throw new Error('callMany requires a non-empty array of { tool, args }');
    }

    const { concurrency = 4 } = options;
    const results = new Array(calls.length);
    let cursor = 0;

    // Worker pool: run up to `concurrency` calls at once
    const workers = [];
    const workerCount = Math.min(concurrency, calls.length);

    for (let i = 0; i < workerCount; i++) {
      workers.push((async () => {
        while (true) {
          const index = cursor++;
          if (index >= calls.length) break;
          const { tool, args = {} } = calls[index];
          try {
            results[index] = { success: true, tool, result: await this.call(tool, args) };
          } catch (error) {
            results[index] = { success: false, tool, error: error.message };
          }
        }
      })());
    }

    await Promise.all(workers);
    return results;
  }

  /**
   * Call a tool while streaming server notifications.
   *
   * Progress / message notifications emitted by the backing server are
   * forwarded to the provided listeners in real time, while the promise
   * resolves with the same final result as `call()`.
   *
   * Implemented for both MCP transports:
   *   - stdio MCP tools (`serverCommand`) via MCPStdioClient
   *   - remote HTTP MCP tools (`serverUrl`) via MCPClient (SSE streaming)
   *
   * Every other tool type degrades to a plain `call()` (listeners are
   * ignored).
   *
   * @param {string} toolName - Tool name
   * @param {object} [args={}] - Arguments for the tool
   * @param {object} [listeners={}] - Stream listeners
   * @param {Function} [listeners.onProgress] - Called with each progress
   *   notification params ({ progressToken, progress, total, message? })
   * @param {Function} [listeners.onNotification] - Called with every raw
   *   server notification
   * @returns {Promise<object>} - Tool result
   *
   * @example
   * const result = await connector.callStreaming('server_long_task', { id: 1 }, {
   *   onProgress: p => console.log(`progress ${p.progress}/${p.total}`)
   * });
   */
  async callStreaming(toolName, args = {}, listeners = {}) {
    if (!this.connected) {
      throw new Error('Not connected. Call connect() first.');
    }

    const tool = this.tools.get(toolName);
    if (!tool) {
      throw new Error(`Tool not found: ${toolName}`);
    }

    this._validateArgs(toolName, tool, args);

    // Streaming is supported for MCP tools over either transport;
    // everything else falls back to the regular call path.
    if (tool.source === 'mcp') {
      if (tool.serverCommand) {
        return await this._callStreamingStdio(toolName, tool, args, listeners);
      }
      if (tool.serverUrl) {
        return await this._callStreamingHTTP(toolName, tool, args, listeners);
      }
    }

    return this.call(toolName, args);
  }

  /**
   * Stream a call against a local stdio MCP server.
   *
   * @param {string} toolName - Namespaced tool name
   * @param {object} tool - Tool definition with serverCommand
   * @param {object} args - Arguments
   * @param {object} listeners - Stream listeners
   * @returns {Promise<object>} - Tool result
   * @private
   */
  async _callStreamingStdio(toolName, tool, args, listeners) {
    const { serverCommand, serverArgs = [], remoteName } = tool;
    const commandKey = `${serverCommand}${serverArgs.length > 0 ? ` ${serverArgs.join(' ')}` : ''}`;
    let client = this.mcpStdioClients.get(commandKey);
    if (!client) {
      client = new MCPStdioClient(serverCommand, {
        args: serverArgs,
        spawnImpl: this.execOptions.spawnImpl,
        maxRetries: this.execOptions.maxRetries,
        retryCalls: this.execOptions.retryCalls,
        onNotification: this.execOptions.onNotification
      });
      await client.initialize();
      this.mcpStdioClients.set(commandKey, client);
    }

    const start = process.hrtime.bigint();
    this.usage.calls += 1;
    let failed = false;

    // Record in-flight progress notifications as partial token events
    // (best-effort; never fail the call over accounting).
    const progress = listeners.onProgress;
    const trackedListeners = typeof progress === 'function'
      ? {
          ...listeners,
          onProgress: params => {
            try {
              this.tokenUsage.recordProgress(toolName, params);
            } catch {
              // best-effort
            }
            progress(params);
          }
        }
      : listeners;

    try {
      const result = await client.callToolStreaming(remoteName || tool.name, args, trackedListeners, {
        idempotent: tool.idempotent === true
      });
      const wrapped = this._wrapMCPResult(tool, { serverCommand, args }, result, { streamed: true });
      try {
        this.tokenUsage.recordCall(toolName, args, wrapped, { success: true, streamed: true });
      } catch {
        // best-effort token tracking
      }
      return wrapped;
    } catch (error) {
      failed = true;
      this.usage.errors += 1;
      try {
        this.tokenUsage.recordCall(toolName, args, { error: error.message }, { success: false, streamed: true });
      } catch {
        // best-effort
      }
      throw error;
    } finally {
      this._recordToolUsage(toolName, start, failed, { streamed: true });
    }
  }

  /**
   * Stream a call against a remote HTTP MCP server (SSE).
   *
   * @param {string} toolName - Namespaced tool name
   * @param {object} tool - Tool definition with serverUrl
   * @param {object} args - Arguments
   * @param {object} listeners - Stream listeners
   * @returns {Promise<object>} - Tool result
   * @private
   */
  async _callStreamingHTTP(toolName, tool, args, listeners) {
    const { serverUrl, remoteName } = tool;
    let client = this.mcpClients.get(serverUrl);
    if (!client) {
      client = new MCPClient(serverUrl, {
        maxRetries: this.execOptions.maxRetries,
        retryCalls: this.execOptions.retryCalls,
        retryDelayMs: this.execOptions.retryDelayMs
      });
      await client.initialize();
      this.mcpClients.set(serverUrl, client);
    }

    const start = process.hrtime.bigint();
    this.usage.calls += 1;
    let failed = false;

    // Record in-flight progress notifications as partial token events
    // (best-effort; never fail the call over accounting).
    const progress = listeners.onProgress;
    const trackedListeners = typeof progress === 'function'
      ? {
          ...listeners,
          onProgress: params => {
            try {
              this.tokenUsage.recordProgress(toolName, params);
            } catch {
              // best-effort
            }
            progress(params);
          }
        }
      : listeners;

    try {
      const result = await client.callToolStreaming(remoteName || tool.name, args, trackedListeners, {
        idempotent: tool.idempotent === true
      });
      const wrapped = this._wrapMCPResult(tool, { serverUrl, args }, result, { streamed: true });
      try {
        this.tokenUsage.recordCall(toolName, args, wrapped, { success: true, streamed: true });
      } catch {
        // best-effort token tracking
      }
      return wrapped;
    } catch (error) {
      failed = true;
      this.usage.errors += 1;
      try {
        this.tokenUsage.recordCall(toolName, args, { error: error.message }, { success: false, streamed: true });
      } catch {
        // best-effort
      }
      throw error;
    } finally {
      this._recordToolUsage(toolName, start, failed, { streamed: true });
    }
  }

  /**
   * Shape a raw MCP tools/call result into the public connector result.
   *
   * @param {object} tool - Tool definition
   * @param {object} transport - Transport metadata ({ serverUrl } or { serverCommand })
   * @param {object} result - Raw MCP result ({ content, isError, structuredContent? })
   * @param {object} [extra={}] - Extra fields to merge (e.g. { streamed: true })
   * @returns {object} - Connector result
   * @private
   */
  _wrapMCPResult(tool, transport, result, extra = {}) {
    const text = (Array.isArray(result.content) ? result.content : [])
      .filter(item => item && item.type === 'text')
      .map(item => item.text || '')
      .join('\n');

    let data = result.structuredContent;
    if (data === undefined && text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    return {
      success: !result.isError,
      tool: tool.name,
      ...transport,
      args: transport.args || {},
      data,
      text,
      content: result.content,
      ...extra
    };
  }

  /**
   * Record per-tool usage statistics
   * 
   * @param {string} toolName - Tool name
   * @param {bigint} start - Start time (process.hrtime.bigint)
   * @param {boolean} failed - Whether the call failed
   * @param {object} [extra={}] - Extra call metadata
   * @param {boolean} [extra.streamed=false] - Whether the call streamed
   */
  _recordToolUsage(toolName, start, failed, extra = {}) {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;

    let stat = this.usage.byTool.get(toolName);
    if (!stat) {
      stat = { calls: 0, errors: 0, totalDurationMs: 0, streamedCalls: 0 };
      this.usage.byTool.set(toolName, stat);
    }

    stat.calls += 1;
    stat.totalDurationMs += durationMs;
    if (extra.streamed === true) {
      stat.streamedCalls += 1;
    }
    if (failed) {
      stat.errors += 1;
    } else {
      this.usage.totalDurationMs += durationMs;
    }
  }

  /**
   * Execute a tool
   * 
   * @param {object} tool - Tool definition
   * @param {object} args - Arguments
   * @returns {Promise<any>} - Tool result
   */
  async _executeTool(tool, args) {
    const { source } = tool;

    switch (source) {
      case 'mcp':
        return await this._executeMCP(tool, args);
      case 'openapi':
        return await this._executeOpenAPI(tool, args);
      case 'cli':
        return await this._executeCLI(tool, args);
      default:
        return await this._executeGeneric(tool, args);
    }
  }

  /**
   * Execute MCP tool
   *
   * Routing:
   *   - tools connected with a `serverUrl` are executed against the real
   *     remote MCP server over Streamable HTTP/JSON-RPC;
   *   - tools connected with a `serverCommand` are executed against a
   *     local stdio MCP server (JSON-RPC over the child's stdin/stdout);
   *   - inline tools (connected via a `tools` array without a serverUrl
   *     or command) have no remote endpoint; by default they return a
   *     lightweight mock result so agent flows that only need the tool
   *     list keep working (set `mockInlineMCP: false` in the Connector
   *     options to get a clear error instead).
   *
   * @param {object} tool - Tool definition
   * @param {object} args - Arguments
   * @returns {Promise<any>} - Tool result
   */
  async _executeMCP(tool, args) {
    const { serverUrl, serverCommand } = tool;

    if (serverCommand) {
      return await this._executeMCPStdio(tool, args);
    }

    if (serverUrl) {
      let client = this.mcpClients.get(serverUrl);
      if (!client) {
        client = new MCPClient(serverUrl, {
          maxRetries: this.execOptions.maxRetries,
          retryCalls: this.execOptions.retryCalls,
          retryDelayMs: this.execOptions.retryDelayMs
        });
        await client.initialize();
        this.mcpClients.set(serverUrl, client);
      }

      // Remote tool names are registered namespaced as `server_tool`;
      // the MCP server expects the bare name stored at registration.
      const remoteName = tool.remoteName || tool.name;

      const result = await client.callTool(remoteName, args, {
        idempotent: tool.idempotent === true
      });
      return this._wrapMCPResult(tool, { serverUrl, args }, result);
    }

    // Inline MCP tool without a remote server
    if (this.mockInlineMCP === false) {
      throw new Error(`MCP tool ${tool.name} has no serverUrl or command: connect with { serverUrl } or { command } to enable remote execution`);
    }

    return {
      success: true,
      tool: tool.name,
      args,
      message: 'MCP inline tool: no serverUrl or command provided (mock result)'
    };
  }

  /**
   * Execute a tool against a local stdio MCP server.
   *
   * Reuses the spawned client created at connect time (lazily creates
   * one if the connector was built from a persisted/added tool).
   *
   * @param {object} tool - Tool definition with serverCommand
   * @param {object} args - Arguments
   * @returns {Promise<object>} - Tool result
   * @private
   */
  async _executeMCPStdio(tool, args) {
    const { serverCommand, serverArgs = [], remoteName } = tool;

    const commandKey = `${serverCommand}${serverArgs.length > 0 ? ` ${serverArgs.join(' ')}` : ''}`;
    let client = this.mcpStdioClients.get(commandKey);
    if (!client) {
      client = new MCPStdioClient(serverCommand, {
        args: serverArgs,
        spawnImpl: this.execOptions.spawnImpl,
        maxRetries: this.execOptions.maxRetries,
        retryCalls: this.execOptions.retryCalls,
        onNotification: this.execOptions.onNotification
      });
      await client.initialize();
      this.mcpStdioClients.set(commandKey, client);
    }

    const result = await client.callTool(remoteName || tool.name, args, {
      idempotent: tool.idempotent === true
    });
    return this._wrapMCPResult(tool, { serverCommand, args }, result);
  }

  /**
   * Execute OpenAPI tool
   * 
   * @param {object} tool - Tool definition
   * @param {object} args - Arguments
   * @returns {Promise<any>} - Tool result
   */
  async _executeOpenAPI(tool, args) {
    const { endpoint } = tool;

    if (!endpoint) {
      throw new Error('OpenAPI tool missing endpoint');
    }

    const { path, method, baseUrl } = endpoint;
    const url = `${baseUrl}${this._buildPath(path, args)}`;

    // Build request
    const requestOptions = {
      method,
      headers: {
        'Content-Type': 'application/json'
      }
    };

    // Add body for POST/PUT/PATCH
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      requestOptions.body = JSON.stringify(args);
    }

    // Make actual HTTP request
    try {
      const response = await fetch(url, requestOptions);
      const data = await response.json();
      
      return {
        success: response.ok,
        status: response.status,
        tool: tool.name,
        url,
        method,
        args,
        data
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
        tool: tool.name,
        url,
        method,
        args
      };
    }
  }

  /**
   * Execute CLI tool
   *
   * Runs the tool's command in a child process, mapping the argument
   * object to command-line flags via the unified args spec. Output is
   * captured; when stdout parses as JSON it is also exposed as `data`.
   *
   * @param {object} tool - Tool definition
   * @param {object} args - Arguments
   * @returns {Promise<object>} - Tool result
   */
  async _executeCLI(tool, args) {
    const command = tool.executablePath || tool.command;
    if (!command) {
      return {
        success: false,
        tool: tool.name,
        args,
        error: 'CLI tool is missing a command'
      };
    }

    // Without a shell, spawn needs the executable separate from its
    // static arguments (e.g. command: 'git commit' -> ['git', 'commit']).
    let execCmd = command;
    let staticArgs = [];
    if (!this.execOptions.shell && typeof command === 'string') {
      const tokens = command.trim().split(/\s+/);
      if (tokens.length > 1) {
        execCmd = tokens[0];
        staticArgs = tokens.slice(1);
      }
    }

    // Enforce the CLI security policy BEFORE spawning anything.
    if (!isCommandAllowed(execCmd, {
      allowedCommands: this.allowedCommands,
      deniedCommands: this.deniedCommands
    })) {
      return {
        success: false,
        tool: tool.name,
        command,
        argv: [...staticArgs],
        args,
        error: `CLI command not allowed by connector security policy: ${execCmd}`
      };
    }

    // Shell mode executes through a real shell — warn once per connector
    // so agents understand the injected-command risk.
    if (this.execOptions.shell && this.warnShellMode && !this._shellWarningIssued) {
      this._shellWarningIssued = true;
      console.warn(
        `[tool-fabric] ⚠ shell mode enabled for CLI execution: commands run through a shell ` +
        `and argument values are not escaped. Prefer shell:false for untrusted input.`
      );
    }

    const argv = buildArgv(tool.args || '', args || {}, {
      shell: this.execOptions.shell
    });

    try {
      const result = await runCommand(execCmd, [...staticArgs, ...argv], {
        shell: this.execOptions.shell,
        timeoutMs: this.execOptions.timeoutMs,
        cwd: this.execOptions.cwd,
        env: this.execOptions.env,
        spawnImpl: this.execOptions.spawnImpl
      });

      let data = null;
      const trimmed = result.stdout.trim();
      if (trimmed) {
        try {
          data = JSON.parse(trimmed);
        } catch {
          data = trimmed;
        }
      }

      return {
        success: result.exitCode === 0,
        exitCode: result.exitCode,
        signal: result.signal,
        tool: tool.name,
        command,
        argv: [...staticArgs, ...argv],
        args,
        stdout: result.stdout,
        stderr: result.stderr,
        data
      };
    } catch (error) {
      return {
        success: false,
        tool: tool.name,
        command,
        argv: [...staticArgs, ...argv],
        args,
        error: error.message
      };
    }
  }

  /**
   * Execute generic tool
   * 
   * @param {object} tool - Tool definition
   * @param {object} args - Arguments
   * @returns {Promise<any>} - Tool result
   */
  async _executeGeneric(tool, args) {
    // TODO: Implement generic execution
    return {
      success: true,
      tool: tool.name,
      args,
      message: 'Generic execution not yet implemented'
    };
  }

  /**
   * Build URL path with arguments
   * 
   * @param {string} path - URL path template
   * @param {object} args - Arguments
   * @returns {string} - Built path
   */
  _buildPath(path, args) {
    let builtPath = path;

    // Replace path parameters {param} with values
    for (const [key, value] of Object.entries(args)) {
      builtPath = builtPath.replace(`{${key}}`, encodeURIComponent(value));
    }

    return builtPath;
  }

  /**
   * Validate arguments against tool schema
   * 
   * Uses the stored validation metadata (kept when the tool was connected)
   * so required/type checks work on token-light unified tools too.
   * 
   * @param {string} toolName - Tool name
   * @param {object} tool - Tool definition
   * @param {object} args - Arguments to validate
   */
  _validateArgs(toolName, tool, args) {
    const parameters = this._validation.get(toolName) || tool.parameters;

    if (!parameters || parameters.length === 0) {
      return;
    }

    // Check required parameters
    for (const param of parameters) {
      if (param.required && !(param.name in args)) {
        throw new Error(`Missing required argument: ${param.name}`);
      }
    }

    // Check argument types
    for (const [key, value] of Object.entries(args)) {
      const param = parameters.find(p => p.name === key);
      if (param) {
        this._validateType(key, value, param.type);
      }
    }
  }

  /**
   * Validate argument type
   * 
   * @param {string} name - Argument name
   * @param {any} value - Argument value
   * @param {string} expectedType - Expected type
   */
  _validateType(name, value, expectedType) {
    const typeChecks = {
      'str': (v) => typeof v === 'string',
      'num': (v) => typeof v === 'number',
      'int': (v) => typeof v === 'number' && Number.isInteger(v),
      'bool': (v) => typeof v === 'boolean',
      'arr': (v) => Array.isArray(v),
      'obj': (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
    };

    const check = typeChecks[expectedType];
    if (check && !check(value)) {
      throw new Error(`Invalid type for argument ${name}: expected ${expectedType}, got ${typeof value}`);
    }
  }

  /**
   * Get list of available tools
   * 
   * @returns {Array} - List of tool names
   */
  getToolNames() {
    return Array.from(this.tools.keys());
  }

  /**
   * Get tool definition
   * 
   * @param {string} toolName - Tool name
   * @returns {object|null} - Tool definition or null
   */
  getTool(toolName) {
    return this.tools.get(toolName) || null;
  }

  /**
   * Get all tool definitions
   * 
   * @returns {Array} - Array of tool definitions
   */
  getAllTools() {
    return Array.from(this.tools.values());
  }

  /**
   * Get tool count
   * 
   * @returns {number} - Number of connected tools
   */
  getToolCount() {
    return this.tools.size;
  }

  /**
   * Check if connected
   * 
   * @returns {boolean} - True if connected
   */
  isConnected() {
    return this.connected;
  }

  /**
   * Get connection info
   * 
   * @returns {object} - Connection info
   */
  getConnectionInfo() {
    return {
      connected: this.connected,
      toolType: this.toolType,
      toolCount: this.tools.size,
      tools: this.getToolNames()
    };
  }

  /**
   * Dynamically add tools to the connector after connect()
   *
   * Accepts raw schemas (MCP-style), parsed definitions, or already
   * unified tool objects. Useful for auto-registration from discovery
   * or registry installs.
   *
   * @param {Array<object>} tools - Tool definitions
   * @param {string} [source='generic'] - Source for unified conversion
   * @returns {Promise<number>} - Number of tools added
   *
   * @example
   * await connector.addTools(discoveredTools, 'mcp');
   */
  async addTools(tools, source = 'generic') {
    if (!Array.isArray(tools)) {
      throw new Error('addTools requires an array of tool definitions');
    }

    const added = [];

    for (const tool of tools) {
      const addedTool = await this.registerTool(tool, source);
      if (addedTool) {
        added.push(addedTool);
      }
    }

    return added.length;
  }

  /**
   * Register a single tool dynamically
   *
   * Handles three input shapes:
   *   1. raw MCP schema ({ name, inputSchema, ... })
   *   2. parsed definition ({ name, parameters, ... })
   *   3. unified tool ({ name, desc, args, source })
   *
   * @param {object} tool - Tool definition
   * @param {string} [source='generic'] - Source format
   * @returns {Promise<object|null>} - Registered tool or null
   */
  async registerTool(tool, source = 'generic') {
    if (!tool || typeof tool !== 'object' || !tool.name) {
      return null;
    }

    // Already unified: register as-is
    if (this.converter.isUnifiedFormat(tool)) {
      this.tools.set(tool.name, tool);
      this._validation.set(tool.name, tool.parameters || []);
      return tool;
    }

    // Convert based on detected or provided source
    const detected = this._detectSource(tool) || source;
    const converted = this.converter.convert(detected, tool);
    // Preserve optional execution hints the unified format drops
    if (tool.idempotent === true) {
      converted.idempotent = true;
    }
    this.tools.set(converted.name, converted);
    this._validation.set(converted.name, tool.parameters || this._extractParamsForValidation(tool));

    this.monitor.increment('tools_registered', 1);
    return converted;
  }

  /**
   * Detect the source format of a raw tool definition
   *
   * @param {object} tool - Tool definition
   * @returns {string|null} - Detected source or null
   */
  _detectSource(tool) {
    if (tool.inputSchema !== undefined) return 'mcp';
    if (tool.endpoint !== undefined) return 'openapi';
    if (tool.command !== undefined) return 'cli';
    if (tool.parameters !== undefined) return 'mcp';
    return null;
  }

  /**
   * Extract parameters for validation when the tool was not parsed
   *
   * @param {object} tool - Tool definition
   * @returns {Array} - Parameter definitions
   */
  _extractParamsForValidation(tool) {
    if (Array.isArray(tool.parameters)) {
      return tool.parameters;
    }
    if (tool.inputSchema && typeof tool.inputSchema === 'object') {
      return this.mcpParser.parse(tool).parameters;
    }
    return [];
  }

  /**
   * Get schema cache statistics
   *
   * @returns {object} - Cache statistics
   */
  getCacheStats() {
    return this.schemaCache.getStats();
  }

  /**
   * Get performance monitoring report
   *
   * @returns {object} - Performance report
   */
  getPerfReport() {
    const report = this.monitor.getReport();
    // Merge reconnect telemetry into the report counters
    const usage = this.getUsageStats();
    if (report && typeof report === 'object') {
      report.reconnects = usage.reconnects;
      report.reconnectAttempts = usage.reconnectAttempts;
    }
    return report;
  }

  /**
   * Disconnect from tools
   */
  disconnect() {
    this.tools.clear();
    this._validation.clear();
    // Close any open MCP HTTP sessions
    for (const client of this.mcpClients.values()) {
      client.close().catch(() => {});
    }
    this.mcpClients.clear();
    // Kill any spawned stdio MCP child processes
    for (const client of this.mcpStdioClients.values()) {
      client.close().catch(() => {});
    }
    this.mcpStdioClients.clear();
    this.connected = false;
    this.toolType = null;
    this.config = null;
    this.usage.calls = 0;
    this.usage.errors = 0;
    this.usage.totalDurationMs = 0;
    this.usage.byTool.clear();
    // End the default token session and start fresh on next connect
    this.tokenUsage.endSession('connector');
    this.tokenUsage.startSession('connector');
  }

  /**
   * Get usage statistics
   * 
   * @returns {object} - Usage statistics
   */
  getUsageStats() {
    const byTool = {};
    for (const [name, stat] of this.usage.byTool.entries()) {
      byTool[name] = {
        ...stat,
        streamedCalls: stat.streamedCalls || 0,
        averageDurationMs: stat.calls > 0 ? Math.round(stat.totalDurationMs / stat.calls * 100) / 100 : 0
      };
    }

    // Aggregate reconnect telemetry across live MCP clients
    // (both the stdio transport and the remote HTTP transport)
    let reconnects = 0;
    let reconnectAttempts = 0;
    for (const client of this.mcpStdioClients.values()) {
      if (typeof client.getReconnectStats === 'function') {
        const stats = client.getReconnectStats();
        reconnects += stats.reconnects || 0;
        reconnectAttempts += stats.reconnectAttempts || 0;
      }
    }
    for (const client of this.mcpClients.values()) {
      if (typeof client.getReconnectStats === 'function') {
        const stats = client.getReconnectStats();
        reconnects += stats.reconnects || 0;
        reconnectAttempts += stats.reconnectAttempts || 0;
      }
    }

    return {
      calls: this.usage.calls,
      errors: this.usage.errors,
      errorRate: this.usage.calls > 0
        ? Math.round((this.usage.errors / this.usage.calls) * 10000) / 100
        : 0,
      totalDurationMs: Math.round(this.usage.totalDurationMs * 100) / 100,
      byTool,
      // Reconnect telemetry (stdio + HTTP MCP auto-reconnect)
      reconnects,
      reconnectAttempts
    };
  }

  /**
   * Get session-level token usage report
   *
   * Tracks estimated input/output tokens for every call made through
   * this connector, aggregated by session and by tool.
   *
   * @param {string} [sessionId] - Session id (default: 'connector')
   * @returns {object|null} - Token usage report
   *
   * @example
   * const report = connector.getTokenUsageReport();
   * // { sessionId: 'connector', calls: 4, totalTokens: 120, byTool: {...} }
   */
  getTokenUsageReport(sessionId = 'connector') {
    return this.tokenUsage.getSessionReport(sessionId);
  }
}