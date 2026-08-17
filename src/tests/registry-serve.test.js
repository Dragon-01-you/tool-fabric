/**
 * Registry Serving + Install Tests
 *
 * Verifies:
 *   - serveCatalog() starts an HTTP host for a catalog
 *   - syncRemote() / installFromRemote() consume the hosted catalog
 *   - install-from-registry execution flow: fetch schema -> register
 *     -> call (marketplace prototype)
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';

import { serveCatalog } from '../registry/serve.js';
import { ToolRegistry } from '../registry/tool-registry.js';
import { Connector } from '../connectors/connector.js';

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
      name: 'math_add',
      description: 'Add two numbers',
      source: 'mcp',
      tags: ['math', 'demo'],
      installs: 512,
      rating: 4.9,
      idempotent: true,
      schema: {
        name: 'math_add',
        description: 'Add two numbers',
        inputSchema: {
          type: 'object',
          properties: { a: { type: 'number' }, b: { type: 'number' } },
          required: ['a', 'b']
        }
      }
    },
    {
      name: 'cli_echo',
      description: 'Echo a message via the connector CLI transport',
      source: 'cli',
      tags: ['demo', 'cli'],
      installs: 10,
      rating: 3.5,
      schema: {
        name: 'cli_echo',
        description: 'Echo a message',
        command: 'echo',
        args: 'message:str'
      }
    }
  ]
};

describe('serveCatalog', () => {
  const hosts = [];

  afterEach(async () => {
    while (hosts.length) {
      await hosts.pop().close();
    }
  });

  it('should serve a catalog and its health endpoint', async () => {
    const host = await serveCatalog(CATALOG);
    hosts.push(host);
    assert.match(host.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const catalog = await (await fetch(`${host.url}/catalog.json`)).json();
    assert.strictEqual(catalog.name, 'community');
    assert.strictEqual(catalog.tools.length, 3);

    const health = await (await fetch(`${host.url}/health`)).json();
    assert.strictEqual(health.ok, true);

    const missing = await fetch(`${host.url}/nope`);
    assert.strictEqual(missing.status, 404);
  });

  it('should reject a catalog without a tools array', async () => {
    await assert.rejects(serveCatalog({ name: 'bad' }), /tools array/);
  });

  it('should support a custom catalog path', async () => {
    const host = await serveCatalog(CATALOG, { catalogPath: '/tools.json' });
    hosts.push(host);
    const catalog = await (await fetch(`${host.url}/tools.json`)).json();
    assert.strictEqual(catalog.tools.length, 3);
  });
});

describe('installFromRemote (marketplace install flow)', () => {
  let host;
  let tempDir;

  afterEach(async () => {
    if (host) await host.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it('should sync, install a named tool, and register it for execution', async () => {
    host = await serveCatalog(CATALOG);
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-install-'));

    const registry = new ToolRegistry({
      filePath: path.join(tempDir, 'registry.json'),
      persist: true
    });

    // Marketplace install: fetch schema -> register locally
    const installed = await registry.installFromRemote(
      `${host.url}/catalog.json`,
      'cli_echo'
    );
    assert.strictEqual(installed.name, 'cli_echo');
    assert.strictEqual(installed.source, 'cli');
    assert.strictEqual(installed.installs, 11); // 10 + 1 install
    assert.ok(installed.schema.command);

    // Execute the installed tool through a fresh Connector
    const connector = new Connector();
    try {
      await connector.connect('custom', { tools: [] });
      await connector.registerTool(installed.schema, installed.source);
      assert.ok(connector.getToolNames().includes('cli_echo'));

      connector.execOptions.spawnImpl = (command, argv) => {
        connector._lastSpawn = { command, argv };
        const child = {
          stdin: { write: () => {} },
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          _callbacks: {},
          on(event, cb) { this._callbacks[event] = cb; return this; },
          kill() {}
        };
        child.stdout.setEncoding = () => {};
        child.stderr.setEncoding = () => {};
        setImmediate(() => {
          child.stdout.emit('data', 'hello from cli_echo');
          setImmediate(() => child._callbacks.close && child._callbacks.close(0, null));
        });
        return child;
      };

      const result = await connector.call('cli_echo', { message: 'hi' });
      assert.strictEqual(result.success, true);
      assert.deepStrictEqual(connector._lastSpawn, { command: 'echo', argv: ['--message', 'hi'] });
    } finally {
      connector.disconnect();
    }
  });

  it('should throw when the tool is not in the remote catalog', async () => {
    host = await serveCatalog(CATALOG);
    const registry = new ToolRegistry({ persist: false });
    await assert.rejects(
      registry.installFromRemote(`${host.url}/catalog.json`, 'ghost_tool'),
      /not found in registry/
    );
  });

  it('should carry the catalog idempotent hint into the installed schema', async () => {
    host = await serveCatalog(CATALOG);
    const registry = new ToolRegistry({ persist: false });

    const installed = await registry.installFromRemote(
      `${host.url}/catalog.json`,
      'math_add'
    );
    // The reconnect-safety hint is injected into the raw schema so
    // registerTool(schema) preserves it automatically.
    assert.strictEqual(installed.idempotent, true);
    assert.strictEqual(installed.schema.idempotent, true);

    const connector = new Connector();
    try {
      await connector.connect('mcp', { tools: [] });
      const registered = await connector.registerTool(installed.schema, installed.source);
      assert.strictEqual(registered.idempotent, true);
    } finally {
      connector.disconnect();
    }
  });
});
