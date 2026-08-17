/**
 * Registry Catalog Hosting
 *
 * A reusable HTTP host for a Tool Fabric tool catalog — the server
 * side of the marketplace prototype. Serve any catalog object in the
 * documented registry format:
 *
 *   {
 *     "name": "community",
 *     "version": "1.0.0",
 *     "tools": [
 *       { "name": "...", "description": "...", "source": "openapi",
 *         "schema": {...}, "tags": [...], "installs": 1284, "rating": 4.7 }
 *     ]
 *   }
 *
 * Clients consume it via `ToolRegistry.syncRemote()` or
 * `discoverTools({ sources: ['registry'], registryUrl })`.
 */

import http from 'node:http';

/**
 * Start an HTTP server that serves a catalog + health endpoint.
 *
 * @param {object} catalog - Catalog document ({ name, version, tools })
 * @param {object} options - Host options
 * @param {string} [options.host='127.0.0.1'] - Bind host
 * @param {number} [options.port=0] - Bind port (0 = ephemeral)
 * @param {string} [options.catalogPath='/catalog.json'] - Catalog route
 * @returns {Promise<{ url: string, close: Function }>} - Server handle
 *
 * @example
 * const host = await serveCatalog({ name: 'community', version: '1.0.0', tools: [...] });
 * console.log(host.url); // http://127.0.0.1:PORT
 * await registry.syncRemote(`${host.url}/catalog.json`);
 * await host.close();
 */
export async function serveCatalog(catalog, options = {}) {
  const { host = '127.0.0.1', port = 0, catalogPath = '/catalog.json' } = options;

  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.tools)) {
    throw new Error('serveCatalog requires a catalog object with a tools array');
  }

  const server = http.createServer((req, res) => {
    const sendJSON = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body, null, 2));
    };

    if (req.url === catalogPath || req.url === '/') {
      sendJSON(200, catalog);
    } else if (req.url === '/health') {
      sendJSON(200, { ok: true, service: 'tool-fabric-registry' });
    } else {
      sendJSON(404, { error: 'not found' });
    }
  });

  await new Promise(resolve => server.listen(port, host, resolve));
  const url = `http://${host}:${server.address().port}`;

  return {
    url,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

export default serveCatalog;
