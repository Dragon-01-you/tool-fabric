/**
 * MCP Streamable HTTP Client
 *
 * A minimal, dependency-free client for the Model Context Protocol
 * (MCP) "Streamable HTTP" transport (2025-06-18 / 2025-03-26 drafts).
 *
 * The client speaks JSON-RPC 2.0 over HTTP POST:
 *   - initialize            -> session handshake (may return Mcp-Session-Id)
 *   - notifications/initialized
 *   - tools/list            -> discover tool schemas (cursor paginated)
 *   - tools/call            -> invoke a tool
 *
 * Both plain JSON and `text/event-stream` (SSE) responses are supported,
 * which covers the common server implementations (e.g. FastMCP, MCP
 * TypeScript SDK, mcp-proxy).
 */

// MCP protocol versions we are willing to speak (server picks the best)
const PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
];

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TOOLS_PAGES = 50;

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
 * Mark an error as transient so the retry layer may re-issue the request.
 *
 * @param {Error} error - Error to mark
 * @returns {Error} - The same error (for chaining)
 * @private
 */
function markRetryable(error) {
  if (error && typeof error === 'object') {
    error.retryable = true;
  }
  return error;
}

/**
 * Parse an SSE (text/event-stream) body into its `data:` payloads.
 *
 * @param {string} text - Raw SSE response body
 * @returns {Array<string>} - Array of decoded data payloads
 */
export function parseSSE(text) {
  const payloads = [];
  let current = [];

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('data:')) {
      current.push(line.slice(5).trimStart());
    } else if (line === '' && current.length > 0) {
      payloads.push(current.join('\n'));
      current = [];
    }
  }
  if (current.length > 0) {
    payloads.push(current.join('\n'));
  }

  return payloads;
}

/**
 * Create an incremental SSE (text/event-stream) parser.
 *
 * Feed it UTF-8 decoded chunks with `push()`; it invokes `onEvent` with
 * the joined `data:` payload of every complete event (blank-line
 * terminated). Call `flush()` at end-of-stream to emit a trailing
 * unterminated event.
 *
 * @param {Function} onEvent - Called with each event's data payload (string)
 * @returns {{ push: Function, flush: Function }} - Parser handle
 */
export function createSSEParser(onEvent) {
  let buffer = '';

  const emitEvent = (block) => {
    const data = block.split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (data) {
      try {
        onEvent(data);
      } catch {
        // listener errors never break stream parsing
      }
    }
  };

  return {
    push(chunk) {
      buffer += chunk;
      let idx;
      // Events are separated by a blank line
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        emitEvent(block);
      }
    },
    flush() {
      if (buffer.trim()) {
        emitEvent(buffer);
        buffer = '';
      }
    }
  };
}

/**
 * Find the JSON-RPC result for a given request id inside a response body.
 *
 * Handles:
 *   - plain JSON:  {"jsonrpc":"2.0","id":1,"result":{...}}
 *   - SSE:         event: message\ndata: {"jsonrpc":"2.0",...}
 *
 * @param {string|object} body - Response body (string or already-parsed)
 * @param {number|string} id - JSON-RPC request id to match
 * @returns {object|null} - The JSON-RPC message or null
 */
export function extractRPCResponse(body, id) {
  let text = body;

  if (typeof body === 'object' && body !== null) {
    return body;
  }

  if (typeof text !== 'string' || text.trim() === '') {
    return null;
  }

  // Try plain JSON first
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {
    // fall through to SSE parsing
  }

  // SSE parsing: look for a payload whose id matches
  const payloads = parseSSE(text);
  for (const payload of payloads) {
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && (parsed.id === id || parsed.id === undefined)) {
        return parsed;
      }
    } catch {
      // skip malformed payload
    }
  }

  return null;
}

export class MCPClient {
  /**
   * @param {string} serverUrl - Base URL of the MCP server (POST endpoint)
   * @param {object} options - Client options
   * @param {object} [options.headers={}] - Extra HTTP headers (e.g. Authorization)
   * @param {number} [options.timeoutMs=15000] - Per-request timeout
   * @param {boolean} [options.autoInitialize=true] - Send initialize on first use
   * @param {Function} [options.fetchImpl] - Injectable fetch (for tests)
   * @param {number} [options.maxRetries=0] - Automatic reconnect attempts after
   *   a transient HTTP failure (5xx, connection drop). Read-only requests
   *   (initialize, tools/list) are always re-issued on reconnect; `tools/call`
   *   is re-issued only when the call is marked idempotent or `retryCalls` is
   *   enabled — re-issuing a side-effecting tool may execute it twice, so this
   *   stays opt-in.
   * @param {boolean} [options.retryCalls=false] - Re-issue `tools/call` on
   *   reconnect even when the call is not marked idempotent (legacy behavior)
   * @param {number} [options.retryDelayMs=150] - Base delay before each reconnect
   */
  constructor(serverUrl, options = {}) {
    if (!serverUrl || typeof serverUrl !== 'string') {
      throw new Error('MCP serverUrl is required');
    }

    this.serverUrl = serverUrl;
    this.headers = { ...(options.headers || {}) };
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.autoInitialize = options.autoInitialize !== false;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    // Optional server-notification callback (id-less JSON-RPC messages)
    this.onNotification = options.onNotification || null;
    // Auto-reconnect policy (mirrors MCPStdioClient)
    this.maxRetries = options.maxRetries === undefined ? 0 : options.maxRetries;
    this.retryCalls = options.retryCalls === true;
    this.retryDelayMs = options.retryDelayMs || 150;

    this.sessionId = null;
    this.initialized = false;
    this.serverInfo = null;
    this.negotiatedProtocol = null;
    this.capabilities = null;
    this._nextId = 1;
    this._closed = false;
    /**
     * Active stream listeners keyed by progressToken:
     * { onProgress?: Function, onNotification?: Function }
     * @type {Map<string, object>}
     */
    this._streamListeners = new Map();

    // Reconnect telemetry (see getReconnectStats)
    this.reconnectAttempts = 0;
    this.reconnects = 0;
  }

  /**
   * Perform the MCP initialize handshake.
   *
   * Sends `initialize` with our client info and captures the server's
   * negotiated protocol version, capabilities and session id (if any).
   * Afterwards a fire-and-forget `notifications/initialized` is sent.
   *
   * @returns {Promise<object>} - Server info from initialize result
   */
  async initialize() {
    const response = await this._post('initialize', {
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
      await this._notify('notifications/initialized', {});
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
      const response = await this._post('tools/list', params);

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

    const response = await this._post('tools/call', {
      name,
      arguments: args
    }, { idempotent: options.idempotent === true });

    return {
      content: Array.isArray(response.content) ? response.content : [],
      isError: response.isError === true,
      structuredContent: response.structuredContent,
      tool: name
    };
  }

  /**
   * Call a tool while streaming server notifications.
   *
   * Sends the call with a `_meta.progressToken` and consumes the
   * response as an SSE (text/event-stream) stream when the server
   * streams. Every id-less JSON-RPC message received before the final
   * result is dispatched:
   *   - `notifications/progress` with a matching token -> `onProgress`
   *   - every notification -> `onNotification` (per-call and client-level)
   *
   * When the server answers with a plain JSON body (no streaming),
   * the call degrades transparently to the regular `callTool()` result.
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

    const progressToken = `tf-${this._nextId++}`;

    // Register stream listeners BEFORE the request is sent so progress
    // notifications emitted during the call are captured.
    this._streamListeners.set(progressToken, {
      onProgress: listeners.onProgress,
      onNotification: listeners.onNotification
    });

    try {
      const response = await this._postStreaming('tools/call', {
        name,
        arguments: args,
        _meta: { progressToken }
      }, { idempotent: options.idempotent === true });

      return {
        content: Array.isArray(response.content) ? response.content : [],
        isError: response.isError === true,
        structuredContent: response.structuredContent,
        tool: name
      };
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
   * Close the session (best effort).
   */
  async close() {
    this._closed = true;
    this.sessionId = null;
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
      throw new Error('MCP client is not initialized');
    }
  }

  /**
   * Send a JSON-RPC request (with id) and return its result,
   * reconnecting automatically on transient HTTP failures.
   *
   * Retry policy (mirrors MCPStdioClient):
   *   - read-only methods (initialize, tools/list, ...) are always
   *     re-issued on reconnect — they cannot mutate server state;
   *   - `tools/call` is re-issued only when the caller marked the call
   *     idempotent (`options.idempotent`) or the client has
   *     `retryCalls: true` — re-running a side-effecting tool twice can
   *     cause duplicate side effects, so this stays opt-in.
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @param {object} [options={}] - Request options
   * @param {boolean} [options.idempotent=false] - Call is safe to re-issue
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  async _post(method, params, options = {}) {
    return this._requestWithRetry(
      method,
      params,
      options,
      () => this._postOnce(method, params)
    );
  }

  /**
   * Single-attempt JSON-RPC POST: send the request and parse the response.
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  async _postOnce(method, params) {
    const id = this._nextId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params
    });

    const response = await this._send(body);
    const message = extractRPCResponse(response.text, id);

    if (!message) {
      throw new Error(`MCP server returned no parseable response for ${method}`);
    }

    if (message.error) {
      const err = message.error;
      throw new Error(`MCP error ${err.code || 'unknown'} (${method}): ${err.message || 'unknown error'}`);
    }

    if (message.result === undefined) {
      throw new Error(`MCP response for ${method} missing result`);
    }

    return message.result;
  }

  /**
   * Run one request attempt with the client's auto-reconnect policy.
   *
   * On a retryable failure, the session is reset (fresh initialize
   * handshake, fresh session id) and the request is re-issued up to
   * `maxRetries` times. A request that only succeeded after reconnect
   * attempts counts as a successful reconnect (telemetry).
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @param {object} options - Request options ({ idempotent })
   * @param {Function} attempt - Single-attempt function
   * @param {number} [retries=0] - Retry attempt counter (internal)
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  async _requestWithRetry(method, params, options, attempt, retries = 0) {
    try {
      const result = await attempt();
      if (retries > 0) {
        this.reconnects += 1;
      }
      return result;
    } catch (error) {
      const callRetryAllowed = method !== 'tools/call' || options.idempotent === true || this.retryCalls;
      if (
        error &&
        error.retryable === true &&
        !this._closed &&
        callRetryAllowed &&
        retries < this.maxRetries
      ) {
        this.reconnectAttempts += 1;
        await delay(this.retryDelayMs * (retries + 1));
        this._resetSession();
        // Re-run the handshake on the fresh session before re-issuing
        // any non-initialize request.
        if (method !== 'initialize' && this.autoInitialize) {
          await this.initialize();
        }
        return this._requestWithRetry(method, params, options, attempt, retries + 1);
      }
      throw error;
    }
  }

  /**
   * Reset session state so the next request starts a fresh handshake.
   *
   * @private
   */
  _resetSession() {
    this.sessionId = null;
    this.initialized = false;
    this.serverInfo = null;
    this.negotiatedProtocol = null;
    this.capabilities = null;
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
   * Send a JSON-RPC request and consume the response as a stream.
   *
   * The request is sent with `Accept: text/event-stream` so servers
   * that support streaming (MCP Streamable HTTP) may answer with SSE.
   * While the stream is consumed:
   *   - id-less JSON-RPC messages (notifications) are dispatched to the
   *     active stream listeners (see _dispatchNotification);
   *   - the message whose id matches the request resolves the promise.
   *
   * Servers that answer with a plain JSON body (content-type
   * application/json) are handled through the buffered path: the body
   * is read and parsed with extractRPCResponse as usual.
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @param {object} [options={}] - Request options
   * @param {boolean} [options.idempotent=false] - Call is safe to re-issue
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  async _postStreaming(method, params, options = {}) {
    return this._requestWithRetry(
      method,
      params,
      options,
      () => this._postStreamingOnce(method, params)
    );
  }

  /**
   * Single-attempt streaming JSON-RPC POST (see _postStreaming for the
   * public retry semantics). Transient failures — HTTP 5xx before the
   * stream starts and connection drops — are marked retryable so the
   * reconnect layer can re-issue the request.
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  async _postStreamingOnce(method, params) {
    const id = this._nextId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...this.headers
    };

    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    try {
      const response = await this.fetchImpl(this.serverUrl, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal
      });

      if (!response) {
        throw markRetryable(new Error(`MCP server ${this.serverUrl} returned no response`));
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        const error = new Error(`MCP server HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
        // 5xx responses are transient by nature
        if (response.status >= 500) {
          markRetryable(error);
        }
        throw error;
      }

      // Capture session id from response headers (case-insensitive)
      const sessionId = response.headers?.get('mcp-session-id');
      if (sessionId && !this.sessionId) {
        this.sessionId = sessionId;
      }

      const contentType = response.headers?.get('content-type') || '';
      const isSSE = contentType.includes('text/event-stream');
      const streamable = response.body && typeof response.body.getReader === 'function';

      // Streaming path: consume SSE events as they arrive.
      if (isSSE && streamable) {
        const result = await this._consumeSSEStream(response.body, id, method, controller);
        clearTimeout(timer);
        return result;
      }

      // Buffered path: plain JSON or SSE already fully buffered.
      const text = await response.text();
      const message = extractRPCResponse(text, id);

      if (!message) {
        throw new Error(`MCP server returned no parseable response for ${method}`);
      }

      if (message.error) {
        const err = message.error;
        throw new Error(`MCP error ${err.code || 'unknown'} (${method}): ${err.message || 'unknown error'}`);
      }

      if (message.result === undefined) {
        throw new Error(`MCP response for ${method} missing result`);
      }

      return message.result;
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error(`MCP request to ${this.serverUrl} timed out after ${this.timeoutMs}ms`);
      }
      // Network-level failures (TypeError from fetch) are transient:
      // re-issue on reconnect when the retry policy allows it.
      if (error instanceof TypeError || error.name === 'TypeError') {
        markRetryable(error);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Consume a ReadableStream SSE body, dispatching notifications and
   * resolving with the JSON-RPC result matching the request id.
   *
   * @param {ReadableStream} stream - Response body stream
   * @param {number|string} id - JSON-RPC request id to match
   * @param {string} method - JSON-RPC method (for error messages)
   * @param {AbortController} controller - Request controller (aborted on done)
   * @returns {Promise<object>} - JSON-RPC result
   * @private
   */
  async _consumeSSEStream(stream, id, method, controller) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let settled = false;

    // Deferred used to bridge the parser callback and this async method.
    // Local to this invocation so concurrent streaming calls never race.
    let streamResolve;
    let streamReject;
    const resultPromise = new Promise((resolve, reject) => {
      streamResolve = resolve;
      streamReject = reject;
    });

    const parser = createSSEParser(data => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') {
        return;
      }

      // Id-less message: server notification
      if (message.id === undefined) {
        this._dispatchNotification(message);
        return;
      }

      if (message.id !== id || settled) {
        return;
      }

      settled = true;
      if (message.error) {
        const err = message.error;
        streamReject(
          new Error(`MCP error ${err.code || 'unknown'} (${method}): ${err.message || 'unknown error'}`)
        );
      } else if (message.result === undefined) {
        streamReject(new Error(`MCP response for ${method} missing result`));
      } else {
        streamResolve(message.result);
      }
    });

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
        if (settled) break;
      }
      parser.flush();
      if (!settled) {
        // A stream that closes before its final result is transient
        // (the server may have dropped the connection mid-response).
        streamReject(
          markRetryable(
            new Error(`MCP server closed the stream without a response for ${method}`)
          )
        );
      }
      controller.abort();
      return await resultPromise;
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error(`MCP request to ${this.serverUrl} timed out after ${this.timeoutMs}ms`);
      }
      throw error;
    } finally {
      reader.releaseLock?.();
    }
  }

  /**
   * Dispatch a server notification to active stream listeners.
   *
   * Progress notifications are routed to the matching stream handler;
   * every notification is forwarded to per-call onNotification and the
   * client-level onNotification callback when provided.
   *
   * @param {object} message - Notification message
   * @private
   */
  _dispatchNotification(message) {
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
   * Send a JSON-RPC notification (no id; server sends no response).
   *
   * @param {string} method - JSON-RPC method
   * @param {object} params - JSON-RPC params
   * @returns {Promise<void>}
   * @private
   */
  async _notify(method, params) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params
    });

    await this._send(body);
  }

  /**
   * Raw HTTP POST to the server, capturing session headers.
   *
   * @param {string} body - Serialized JSON-RPC message
   * @returns {Promise<{ text: string, headers: object }>} - Response text + headers
   * @private
   */
  async _send(body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers
    };

    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    try {
      const response = await this.fetchImpl(this.serverUrl, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal
      });

      if (!response) {
        throw markRetryable(new Error(`MCP server ${this.serverUrl} returned no response`));
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        const error = new Error(`MCP server HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
        // 5xx responses are transient by nature
        if (response.status >= 500) {
          markRetryable(error);
        }
        throw error;
      }

      // Capture session id from response headers (case-insensitive)
      const sessionId = response.headers?.get('mcp-session-id');
      if (sessionId && !this.sessionId) {
        this.sessionId = sessionId;
      }

      const text = await response.text();

      return {
        text,
        headers: response.headers
      };
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error(`MCP request to ${this.serverUrl} timed out after ${this.timeoutMs}ms`);
      }
      // Network-level failures (TypeError from fetch) are transient:
      // re-issue on reconnect when the retry policy allows it.
      if (error instanceof TypeError || error.name === 'TypeError') {
        markRetryable(error);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

export default MCPClient;
