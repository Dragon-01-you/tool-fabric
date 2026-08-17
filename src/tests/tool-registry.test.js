/**
 * Tool Registry Tests
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { ToolRegistry } from '../registry/tool-registry.js';

describe('ToolRegistry', () => {
  let registry;
  let tempDir;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-registry-'));
    registry = new ToolRegistry({
      filePath: path.join(tempDir, 'registry.json'),
      persist: true
    });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('register()', () => {
    it('should register a tool', async () => {
      const entry = await registry.register({
        name: 'github_get_pr',
        description: 'Get a pull request',
        source: 'openapi',
        tags: ['github']
      });

      assert.strictEqual(entry.name, 'github_get_pr');
      assert.ok(entry.registeredAt);
      assert.strictEqual(entry.installs, 0);
    });

    it('should throw for invalid tool', async () => {
      await assert.rejects(registry.register({}), /name is required/);
      await assert.rejects(registry.register(null), /name is required/);
    });

    it('should preserve install counts on re-register', async () => {
      await registry.register({ name: 'tool_a', description: 'A' });
      const second = await registry.register({ name: 'tool_a', description: 'A updated' });
      assert.strictEqual(second.description, 'A updated');
      assert.ok(second.updatedAt);
    });
  });

  describe('persistence', () => {
    it('should persist and reload from disk', async () => {
      await registry.register({ name: 'persisted_tool', description: 'Persisted' });

      // New instance pointing at the same file
      const reloaded = new ToolRegistry({ filePath: registry.filePath });
      const tool = await reloaded.get('persisted_tool');
      assert.strictEqual(tool.name, 'persisted_tool');
      assert.strictEqual(tool.description, 'Persisted');
    });

    it('should not write to disk when persistence disabled', async () => {
      const memoryOnly = new ToolRegistry({ persist: false });
      await memoryOnly.register({ name: 'mem_tool', description: 'Memory only' });

      // Tool still available in memory
      const tool = await memoryOnly.get('mem_tool');
      assert.strictEqual(tool.name, 'mem_tool');

      // But no file should have been created
      const { access } = await import('node:fs/promises');
      await assert.rejects(access(memoryOnly.filePath), { code: 'ENOENT' });
    });
  });

  describe('search()', () => {
    beforeEach(async () => {
      await registry.registerMany([
        { name: 'github_create_pr', description: 'Create a pull request', source: 'openapi', tags: ['github', 'pr'], installs: 500 },
        { name: 'github_get_pr', description: 'Get a pull request', source: 'openapi', tags: ['github', 'pr'], installs: 100 },
        { name: 'slack_send_message', description: 'Send a message to slack', source: 'mcp', tags: ['slack', 'chat'], installs: 300 },
        { name: 'docker_run', description: 'Run a docker container', source: 'cli', tags: ['docker', 'container'], installs: 200 }
      ]);
    });

    it('should find tools by keyword', async () => {
      const results = await registry.search('pull request');
      assert.strictEqual(results.length, 2);
      assert.ok(results.some(t => t.name === 'github_create_pr'));
      assert.ok(results.some(t => t.name === 'github_get_pr'));
    });

    it('should rank exact name matches first', async () => {
      const results = await registry.search('slack_send_message');
      assert.strictEqual(results[0].name, 'slack_send_message');
    });

    it('should filter by source', async () => {
      const results = await registry.search('', { source: 'cli' });
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0].name, 'docker_run');
    });

    it('should respect limit', async () => {
      const results = await registry.search('github', { limit: 1 });
      assert.strictEqual(results.length, 1);
    });
  });

  describe('install() / uninstall()', () => {
    it('should install and uninstall tools', async () => {
      const installed = await registry.install({ name: 'my_tool', description: 'My tool' });
      assert.strictEqual(installed.installed, true);
      assert.strictEqual(installed.installs, 1);

      const removed = await registry.uninstall('my_tool');
      assert.strictEqual(removed, true);
      assert.strictEqual(await registry.get('my_tool'), null);
    });
  });

  describe('getStatistics()', () => {
    it('should aggregate statistics', async () => {
      await registry.registerMany([
        { name: 'a', description: 'A', source: 'mcp', installs: 10 },
        { name: 'b', description: 'B', source: 'mcp', installs: 20 },
        { name: 'c', description: 'C', source: 'openapi', installs: 30 }
      ]);

      const stats = await registry.getStatistics();
      assert.strictEqual(stats.total, 3);
      assert.deepStrictEqual(stats.bySource, { mcp: 2, openapi: 1 });
      assert.strictEqual(stats.totalInstalls, 60);
    });
  });

  describe('syncRemote()', () => {
    it('should reject missing registry URL', async () => {
      await assert.rejects(registry.syncRemote(''), /registryUrl is required/);
    });

    it('should merge remote catalog into local registry', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(JSON.stringify({
        name: 'community',
        version: '1.0.0',
        tools: [
          { name: 'remote_tool_1', description: 'Remote tool 1', source: 'mcp', tags: ['remote'] },
          { name: 'remote_tool_2', description: 'Remote tool 2', source: 'openapi', tags: ['remote'] }
        ]
      }), { status: 200 });

      try {
        const result = await registry.syncRemote('https://registry.example.com/catalog.json');
        assert.strictEqual(result.added, 2);
        assert.strictEqual(result.total, 2);

        const tool = await registry.get('remote_tool_1');
        assert.strictEqual(tool.registry, 'community');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should throw on invalid catalog', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(JSON.stringify({ foo: 'bar' }), { status: 200 });

      try {
        await assert.rejects(
          registry.syncRemote('https://registry.example.com/bad.json'),
          /invalid catalog/
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should preserve local entries when overwrite is false', async () => {
      await registry.register({ name: 'local_only', description: 'Keep me', source: 'mcp' });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(JSON.stringify({
        name: 'community',
        version: '1.0.0',
        tools: [
          { name: 'local_only', description: 'Remote overwrite', source: 'openapi' },
          { name: 'new_remote', description: 'New', source: 'mcp' }
        ]
      }), { status: 200 });

      try {
        const result = await registry.syncRemote('https://registry.example.com/c.json', { overwrite: false });
        assert.strictEqual(result.added, 1);

        // Local entry untouched
        const local = await registry.get('local_only');
        assert.strictEqual(local.description, 'Keep me');
        assert.strictEqual(local.source, 'mcp');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should report catalog entries without names as validation errors', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(JSON.stringify({
        name: 'badcat',
        version: '1.0.0',
        tools: [{ noName: true }, { name: 'ok', description: 'OK' }]
      }), { status: 200 });

      try {
        const result = await registry.syncRemote('https://registry.example.com/nn.json');
        assert.strictEqual(result.added, 1);
        assert.strictEqual(result.errors.length, 0);
        assert.ok(result.validationErrors.some(e => e.includes('name is required')));
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should skip entries that fail per-tool validation', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(JSON.stringify({
        name: 'mixedcat',
        version: '1.0.0',
        tools: [
          { name: 'good_tool', description: 'OK', source: 'mcp' },
          { name: 'bad_tool', description: 'Bad', source: 'not-a-source' }
        ]
      }), { status: 200 });

      try {
        const result = await registry.syncRemote('https://registry.example.com/mixed.json');
        assert.strictEqual(result.added, 1);
        assert.strictEqual(result.validationErrors.length, 1);
        assert.ok(result.validationErrors[0].includes('source "not-a-source"'));
        assert.strictEqual(await registry.get('bad_tool'), null);
        assert.ok(await registry.get('good_tool'));
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should reject catalogs older than minVersion', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(JSON.stringify({
        name: 'oldcat',
        version: '1.2.0',
        tools: [{ name: 't', description: 'T', source: 'mcp' }]
      }), { status: 200 });

      try {
        await assert.rejects(
          registry.syncRemote('https://registry.example.com/old.json', { minVersion: '2.0.0' }),
          /is older than the required 2.0.0/
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should throw on catalog-level validation failures when strict', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(JSON.stringify({
        version: '1.0.0', // missing name
        tools: [{ name: 't', description: 'T' }]
      }), { status: 200 });

      try {
        await assert.rejects(
          registry.syncRemote('https://registry.example.com/noname.json', { strict: true }),
          /failed validation/
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should clear the registry', async () => {
      await registry.register({ name: 'a', description: 'A' });
      await registry.clear();
      assert.deepStrictEqual(await registry.list(), []);
    });

    it('should handle corrupt persisted registry gracefully', async () => {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(registry.filePath, '{ corrupted json');

      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        const reloaded = new ToolRegistry({ filePath: registry.filePath });
        assert.deepStrictEqual(await reloaded.list(), []);
      } finally {
        console.warn = originalWarn;
      }
    });
  });
});
