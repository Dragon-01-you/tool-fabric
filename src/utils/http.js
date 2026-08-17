/**
 * HTTP utilities for Tool Fabric
 *
 * Thin wrappers around the global fetch API with timeouts,
 * JSON handling, and retry support. Used by the remote registry
 * and remote MCP discovery features.
 */

/**
 * Fetch JSON from a URL with a timeout
 *
 * @param {string} url - Target URL
 * @param {object} options - Fetch options
 * @param {number} [options.timeoutMs=10000] - Request timeout in milliseconds
 * @param {object} [options.headers={}] - Extra headers
 * @param {string} [options.method='GET'] - HTTP method
 * @param {any} [options.body] - Request body (JSON-serialized when object)
 * @returns {Promise<any>} - Parsed JSON response
 *
 * @example
 * const data = await fetchJSON('https://registry.example.com/tools');
 */
export async function fetchJSON(url, options = {}) {
  const { timeoutMs = 10000, headers = {}, method = 'GET', body } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const requestHeaders = { 'Content-Type': 'application/json', ...headers };
  const requestBody = body === undefined
    ? undefined
    : (typeof body === 'string' ? body : JSON.stringify(body));

  try {
    const response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: requestBody,
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
    }

    const text = await response.text();
    if (!text) {
      return null;
    }

    try {
      return JSON.parse(text);
    } catch {
      // Non-JSON response: return raw text so callers can decide
      return text;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch JSON with retry on transient failures
 *
 * @param {string} url - Target URL
 * @param {object} options - Fetch options (plus retry options)
 * @param {number} [options.maxRetries=2] - Retry count
 * @param {number} [options.retryDelayMs=500] - Base delay between retries
 * @returns {Promise<any>} - Parsed JSON response
 */
export async function fetchJSONWithRetry(url, options = {}) {
  const { maxRetries = 2, retryDelayMs = 500 } = options;
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fetchJSON(url, options);
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs * (attempt + 1)));
      }
    }
  }

  throw lastError;
}

/**
 * Build a URL with query parameters
 *
 * @param {string} baseUrl - Base URL
 * @param {object} params - Query parameters
 * @returns {string} - URL with query string
 */
export function buildQueryString(baseUrl, params = {}) {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}
