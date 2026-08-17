/**
 * MCP Stdio Client
 *
 * A minimal, dependency-free client for the Model Context Protocol
 * (MCP) "stdio" transport: a local child process (usually started via
 * `npx` / `node` / a native binary) that speaks JSON-RPC 2.0 over
 * stdin/stdout using newline-delimited JSON.
 *
 * This is the transport behind every `command`-based MCP server found
 * in local config files (Claude Desktop, VS Code, Cursor, .mcp.json,
 * etc.) — see src/discovery/mcp-config-scanner.js.
 *
 * Supported JSON-RPC methods:
 *   - initialize                -> session handshake
 *   - notifications/initialized -> fire-and-forget notification
 *   - tools/list                -> discover tool schemas (cursor paginated)
 *   - tools/call                -> invoke a tool
 *
 * Server-to-client notifications (id-less JSON-RPC messages such as
 * `notifications/message` and `notifications/progress`) are dispatched
 * to an optional `onNotification` callback; progress notifications
 * matching a `_meta.progressToken` drive `callToolStreaming()`.
 *
 * Transient child-process exits are handled with automatic reconnect:
 * a request that fails because the child died is re-issued on a freshly
 * spawned process (with a fresh handshake) up to `maxRetries` times.
 *
 * The client is deliberately transport-focused: it shares the same
 * high-level API shape as MCPClient (HTTP) so callers can treat both
 * transports uniformly.
 */

import { spawn } from 'node:child_process';

// MCP protocol versions we are willing to speak (server picks the best)
const PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
];

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TOOLS_PAGES = 50;
// Cap captured stderr so a noisy server cannot exhaust memory
const MAX_STDERR_CAPTURE = 64 * 1024;

/**
 * Small promise-based delay helper.
 *
 * @param {number} ms - Delay in milliseconds
 * @returns {Promise<void>}
 * @private
 */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Normalize the spawn configuration into `{ command, args }`.
 *
 * Accepts either a plain command string or an array whose first
 * element is the command and the rest are arguments.
 *
 * @param {string|Array<string>} command - Command (or [command, ...args])
 * @param {Array<string>} [args=[]] - Extra arguments (used with a string command)
 * @returns {{ command: string, args: Array<string> }}
 */
export function normalizeSpawnCommand(command, args = []) {
  if (Array.isArray(command)) {
    if (command.length === 0) {
      throw new Error('MCP stdio command array must not be empty');
    }
    return { command: command[0], args: command.slice(1) };
  }
  if (typeof command !== 'string' || command.trim() === '') {
    throw new Error('MCP stdio command is required');
  }
  return { command, args: Array.isArray(args) ? args : [] };
}

export class MCPStdioClient {
  /**
   * @param {string|Array<string>} command - Command to spawn (or [cmd, ...args])
   * @param {object} options - Client options
   * @param {Array<string>} [options.args=[]] - Spawn arguments (string command form)
   * @param {object} [options.env={}] - Extra environment variables for the child
   * @param {string} [options.cwd] - Working directory for the child
   * @param {number} [options.timeoutMs=15000] - Per-request timeout
   * @param {boolean} [options.autoInitialize=true] - Send initialize on first use
   * @param {number} [options.maxRetries=0] - Automatic reconnect attempts after
   *   a transient child-process exit (0 disables reconnect). Read-only
   *   requests (initialize, tools/list) are always re-issued on reconnect;
   *   `tools/call` is re-issued only when the call is marked idempotent or
   *   `retryCalls` is enabled — re-issuing a side-effecting tool may execute
   *   it twice, so this stays opt-in.
   * @param {boolean} [options.retryCalls=false] - Re-issue `tools/call` on
   *   reconnect even when the call is not marked idempotent (legacy behavior)
   * @param {number} [options.retryDelayMs=150] - Base delay before each reconnect
   * @param {Function} [options.spawnImpl] - Injectable spawn (for tests)
   * @param {Function} [options.onStderr] - Optional stderr line callback
   * @param {Function} [options.onNotification] - Optional server-notification callback
   */
  constructor(command, options = {}) {
    const normalized = normalizeSpawnCommand(command, options.args);
    this.command = normalized.command;
    this.args = normalized.args;
    this.env = { ...(options.env || {}) };
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.autoInitialize = options.autoInitialize !== false;
    this.maxRetries = options.maxRetries === undefined ? 0 : options.maxRetries;
    this.retryCalls = options.retryCalls === true;
    this.retryDelayMs = options.retryDelayMs || 150;
    this.spawnImpl = options.spawnImpl || spawn;
    this.onStderr = options.onStderr || null;
    this.onNotification = options.onNotification || null;

    this.child = null;
    this.initialized = false;
    this.serverInfo = null;
    this.negotiatedProtocol = null;
    this.capabilities = null;

    this._nextId = 1;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: object }>} */
    this._pending = new Map();
    /**
     * Active stream listeners keyed by progressToken:
     * { onProgress?: Function, onNotification?: Function }
     * @type {Map<string, object>}
     */
    this._streamListeners = new Map();
    this._stdoutBuffer = '';
    this._stderrCapture = '';
    this._spawnError = null;
    this._closed = false;

    // Reconnect telemetry (see getReconnectStats)
    this.reconnectAttempts = 0;
    this.reconnects = 0;
  }

  /**
   * Spawn the child process (idempotent).
   *
   * @private
   */
  _ensureSpawned() {
    if (this.child || this._spawnError) {
      return;
    }

    let child;
    try {
      child = this.spawnImpl(this.command, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...this.env },
        cwd: this.cwd,
        windowsHide: true
      });
    } catch (error) {
      // spawn() can throw synchronously (e.g. ENOENT on some platforms)
      this._spawnError = error;
      this._rejectAllPending(error);
      return;
    }

    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this._onStdout(chunk));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => this._onStderr(chunk));

    child.on('error', error => {
      this._spawnError = error;
      this._rejectAllPending(new Error(`MCP stdio process failed to start (${this.command}): ${error.message}`));
    });

    child.on('close', (code, signal) => {
      const detail = code === null
        ? `terminated by signal ${signal}`
        : `exited with code ${code}`;
      const stderrHint = this._stderrCapture
        ? `; stderr: ${this._stderrCapture.slice(-500)}`
        : '';
      const error = new Error(`MCP stdio process ${detail} (${this.command})${stderrHint}`);
      // Child exits are transient by nature: mark the error so the
      // request layer can reconnect and re-issue the request.
      error.retryable = true;
      this._rejectAllPending(error);
    });
  }

  /**
   * Perform the MCP initialize handshake.
   *
   * @returns {Promise<object>} - Server info from initialize result
   */
  async initialize() {
    this._ensureSpawned();
    if (this._spawnError) {
      throw new Error(`MCP stdio process failed to start (${this.command}): ${this._spawnError.message}`);
    }

    const response = await this._request('initialize', {
      protocolVersion: PROTOCOL_VERSIONS[0],
      capabilities: {},
      clientInfo: {
        name: 'tool-fabric',
        version: '1.0.0'
      }
    });

    this.initialized = true;
    this.negotiatedProtocol = response.protocolVersion || PROTOCOL_VERSIONS[0];
    this.capabilities = response.capabilities || {};
    this.serverInfo = response.serverInfo || null;

    // Fire-and-forget initialized notification (best effort)
    try {
      this._notify('notifications/initialized', {});
    } catch {
      // Some servers don't require it; ignore
    }

    return response;
  }

  /**
   * List all tools exposed by the MCP server.
   *
   * Follows cursor-based pagination until exhausted.
   *
   * @returns {Promise<Array<object>>} - Array of raw MCP tool schemas
   */
  async listTools() {
    await this._ensureInitialized();

    const tools = [];
    let cursor;

    for (let page = 0; page < MAX_TOOLS_PAGES; page++) {
      const params = cursor ? { cursor } : {};
      const response = await this._request('tools/list', params);

      if (Array.isArray(response.tools)) {
        tools.push(...response.tools);
      }

      cursor = response.nextCursor || null;
      if (!cursor) {
        break;
      }
    }

    return tools;
  }

  /**
   * Call a tool on the MCP server.
   *
   * @param {string} name - Tool name
   * @param {object} args - Tool arguments (JSON-serializable)
   * @param {object} [options={}] - Call options
   * @param {boolean} [options.idempotent=false] - Mark this call safe to
   *   re-issue after a reconnect (no side effects on double execution)
   * @returns {Promise<object>} - { content, isError, structuredContent? }
   */
  async callTool(name, args = {}, options = {}) {
    await this._ensureInitialized();

    const response = await this._request('tools/call', {
      name,
      arguments: args
    }, 0, { idempotent: options.idempotent === true });

    return this._formatCallResult(name, response);
  }

  /**
   * Call a tool while streaming server notifications.
   *
   * Sends the call with a `_meta.progressToken` and dispatches every
   * server notification (notably `notifications/progress`) whose token
   * matches to `onProgress`; all notifications are forwarded to
   * `onNotification` when provided. The promise resolves with the same
   * final result shape as `callTool()`.
   *
   * @param {string} name - Tool name
   * @param {object} [args={}] - Tool arguments
   * @param {object} [listeners={}] - Stream listeners
   * @param {Function} [listeners.onProgress] - Called with each progress
   *   notification params ({ progressToken, progress, total, message? })
   * @param {Function} [listeners.onNotification] - Called with every raw
   *   server notification ({ jsonrpc, method, params })
   * @param {object} [options={}] - Call options
   * @param {boolean} [options.idempotent=false] - Mark this call safe to
   *   re-issue after a reconnect
   * @returns {Promise<object>} - { content, isError, structuredContent? }
   *
   * @example
   * const result = await client.callToolStreaming('slow_task', { id: 1 }, {
   *   onProgress: p => console.log(`${p.progress}/${p.total}`)
   * });
   */
  async callToolStreaming(name, args = {}, listeners = {}, options = {}) {
    await this._ensureInitialized();

    const { onProgress, onNotification } = listeners;
    const progressToken = `tf-${this._nextId++}`;

    // Register stream listeners BEFORE the request is sent so progress
    // notifications emitted during the call are captured.
    this._streamListeners.set(progressToken, { onProgress, onNotification });

    try {
      const response = await this._request('tools/call', {
        name,
        arguments: args,
        _meta: { progressToken }
      }, 0, { idempotent: options.idempotent === true });
      return this._formatCallResult(name, response);
    } finally {
      this._streamListeners.delete(progressToken);
    }
  }

  /**
   * Convenience: extract human-readable text from a tools/call result.
   *
   * @param {object} result - Result from callTool()
   * @returns {string} - Concatenated text content
   */
  extractText(result) {
    if (!result || !Array.isArray(result.content)) {
      return '';
    }
    return result.content
      .filter(item => item && item.type === 'text')
      .map(item => item.text || '')
      .join('\n');
  }

  /**
   * Close the session and terminate the child process (best effort).
   */
  async close() {
    if (this._closed) {
      return;
    }
    this._closed = true;

    const child = this.child;
    this.child = null;

    if (child && !child.killed && typeof child.kill === 'function') {
      try {
        child.kill();
      } catch {
        // best effort
      }
    }

    this._rejectAllPending(new Error('MCP stdio client closed'));
    this.initialized = false;
    this.serverInfo = null;
  }

  /**
   * Ensure the client is initialized before a request.
   *
   * @private
   */
  async _ensureInitialized() {
    if (!this.initialized && this.autoInitialize) {
      await this.initialize();
    }
    if (!this.initialized) {
      throw new Error('MCP stdio client is not initialized');
    }
  }

  /**
   * Send a JSON-RPC request (with id) and resolve with its result,
   * reconnecting automatically on transient child-process exits.
   *
   * Retry policy:
   *   - read-only methods (initialize, tools/list, ...) are always
   *     re-issued on reconnect — they cannot mutate server state;
   *   - `tools/call` is re-issued only when the caller marked the call
   *     idempotent (`options.idempotent`) or the client has
   *     `retryCalls: true` — re-running a side-effecting tool twice can
   *     cause duplicate side effects, so this stays opt-in.
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @param {number} [retries=0] - Retry attempt counter (internal)
   * @param {object} [options={}] - Request options
   * @param {boolean} [options.idempotent=false] - Call is safe to re-issue
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  async _request(method, params, retries = 0, options = {}) {
    try {
      const result = await this._send(method, params);
      // A request that only succeeded after reconnect attempts counts
      // as a successful reconnect (telemetry).
      if (retries > 0) {
        this.reconnects += 1;
      }
      return result;
    } catch (error) {
      const callRetryAllowed = method !== 'tools/call' || options.idempotent === true || this.retryCalls;
      if (
        error &&
        error.retryable &&
        !this._closed &&
        callRetryAllowed &&
        retries < this.maxRetries
      ) {
        this.reconnectAttempts += 1;
        await delay(this.retryDelayMs * (retries + 1));
        await this._respawn();
        // Re-run the handshake on the fresh process before re-issuing
        // any non-initialize request.
        if (method !== 'initialize' && this.autoInitialize) {
          await this.initialize();
        }
        return this._request(method, params, retries + 1, options);
      }
      throw error;
    }
  }

  /**
   * Get reconnect telemetry for this client.
   *
   * @returns {object} - { reconnectAttempts, reconnects, maxRetries, retryCalls }
   */
  getReconnectStats() {
    return {
      reconnectAttempts: this.reconnectAttempts,
      reconnects: this.reconnects,
      maxRetries: this.maxRetries,
      retryCalls: this.retryCalls
    };
  }

  /**
   * Terminate the current child and spawn a fresh one (no handshake).
   *
   * @private
   */
  async _respawn() {
    const old = this.child;
    this.child = null;

    if (old && !old.killed && typeof old.kill === 'function') {
      try {
        old.kill();
      } catch {
        // best effort
      }
    }

    this._spawnError = null;
    this._stderrCapture = '';
    this.initialized = false;
    this.serverInfo = null;
    this.capabilities = null;
    this.negotiatedProtocol = null;
    this._stdoutBuffer = '';

    this._ensureSpawned();
  }

  /**
   * Send a single JSON-RPC request with a fresh id.
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  _send(method, params) {
    const id = this._nextId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`MCP stdio request ${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      // Unref so an idle client does not hold the event loop open
      timer.unref?.();

      this._pending.set(id, { resolve, reject, timer });

      if (!this.child || this._spawnError) {
        const detail = this._spawnError ? this._spawnError.message : 'no child process';
        this._pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`MCP stdio request ${method} failed: ${detail}`));
        return;
      }

      try {
        this.child.stdin.write(`${body}\n`);
      } catch (error) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`MCP stdio request ${method} failed to write: ${error.message}`));
      }
    });
  }

  /**
   * Send a JSON-RPC notification (no id; server sends no response).
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @private
   */
  _notify(method, params) {
    if (!this.child || this._spawnError) {
      return;
    }
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params
    });
    try {
      this.child.stdin.write(`${body}\n`);
    } catch {
      // best effort
    }
  }

  /**
   * Handle a chunk of stdout: buffer and split into complete lines.
   *
   * @param {string} chunk - UTF-8 decoded chunk
   * @private
   */
  _onStdout(chunk) {
    this._stdoutBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = this._stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this._stdoutBuffer.slice(0, newlineIndex);
      this._stdoutBuffer = this._stdoutBuffer.slice(newlineIndex + 1);
      const trimmed = line.trim();
      if (trimmed) {
        this._handleLine(trimmed);
      }
    }
  }

  /**
   * Handle a single complete JSON-RPC line from stdout.
   *
   * Responses (with an id) resolve pending requests; id-less messages
   * are server notifications and are dispatched to the notification
   * callbacks.
   *
   * @param {string} line - A JSON-RPC message (JSON text)
   * @private
   */
  _handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // Non-JSON stdout (e.g. stray console output): ignore
      return;
    }

    if (message && message.id === undefined) {
      this._handleNotification(message);
      return;
    }

    if (message && message.id !== undefined && this._pending.has(message.id)) {
      const { resolve, reject, timer } = this._pending.get(message.id);
      this._pending.delete(message.id);
      clearTimeout(timer);

      if (message.error) {
        const err = message.error;
        reject(new Error(`MCP error ${err.code || 'unknown'}: ${err.message || 'unknown error'}`));
        return;
      }

      resolve(message.result);
    }
  }

  /**
   * Dispatch a server notification (id-less JSON-RPC message).
   *
   * Progress notifications are routed to the matching stream handler;
   * every notification is forwarded to `onNotification` (and the
   * streaming call's `onNotification` listener when active).
   *
   * @param {object} message - Notification message
   * @private
   */
  _handleNotification(message) {
    const { method, params = {} } = message;

    if (method === 'notifications/progress') {
      const listener = this._streamListeners.get(params.progressToken);
      if (listener && typeof listener.onProgress === 'function') {
        try {
          listener.onProgress(params);
        } catch {
          // listener errors never break transport processing
        }
      }
    }

    // Forward every notification to active stream onNotification
    // listeners and the client-level onNotification callback.
    if (this._streamListeners.size > 0) {
      for (const [, listener] of this._streamListeners.entries()) {
        if (typeof listener.onNotification === 'function') {
          try {
            listener.onNotification(message);
          } catch {
            // best effort
          }
        }
      }
    }

    if (typeof this.onNotification === 'function') {
      try {
        this.onNotification(message);
      } catch {
        // best effort
      }
    }
  }

  /**
   * Handle a chunk of stderr (captured for diagnostics only).
   *
   * @param {string} chunk - UTF-8 decoded chunk
   * @private
   */
  _onStderr(chunk) {
    this._stderrCapture = (this._stderrCapture + chunk).slice(-MAX_STDERR_CAPTURE);
    if (this.onStderr) {
      this.onStderr(chunk);
    }
  }

  /**
   * Reject every pending request (used on spawn failure / exit / close).
   *
   * @param {Error} error - Error to reject with
   * @private
   */
  _rejectAllPending(error) {
    for (const [, { reject, timer }] of this._pending.entries()) {
      clearTimeout(timer);
      reject(error);
    }
    this._pending.clear();
  }

  /**
   * Normalize a tools/call response into the public result shape.
   *
   * @param {string} name - Tool name
   * @param {object} response - Raw JSON-RPC result
   * @returns {object} - { content, isError, structuredContent? }
   * @private
   */
  _formatCallResult(name, response) {
    return {
      content: Array.isArray(response.content) ? response.content : [],
      isError: response.isError === true,
      structuredContent: response.structuredContent,
      tool: name
    };
  }
}

export default MCPStdioClient;
