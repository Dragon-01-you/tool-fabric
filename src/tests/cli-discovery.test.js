/**
 * CLI Tool Discovery Tests
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';

import { discoverCLITools, buildCLITool, isExecutable, KNOWN_CLI_TOOLS } from '../discovery/cli-scanner.js';
import { ToolDiscovery } from '../discovery/discovery.js';

describe('CLI Tool Discovery', () => {
  let tempDir;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-cli-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('should build unified CLI tool definitions', () => {
    const tool = buildCLITool('git', '/usr/bin/git');
    assert.strictEqual(tool.name, 'cli_git');
    assert.strictEqual(tool.source, 'cli');
    assert.strictEqual(tool.command, 'git');
    assert.strictEqual(tool.executablePath, '/usr/bin/git');
    assert.strictEqual(tool.discoveredFrom, 'path');
    assert.ok(tool.desc.length > 0);
  });

  it('should sanitize exotic executable names', () => {
    const tool = buildCLITool('my-tool.v1', '/bin/my-tool.v1');
    assert.strictEqual(tool.name, 'cli_my_tool_v1');
  });

  it('should discover known tools from PATH directories', async () => {
    // Create fake executables in the temp dir
    const gitPath = path.join(tempDir, process.platform === 'win32' ? 'git.exe' : 'git');
    await writeFile(gitPath, '#!/bin/sh\necho git');
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises');
      await chmod(gitPath, 0o755);
    }

    const nodePath = path.join(tempDir, process.platform === 'win32' ? 'node.exe' : 'node');
    await writeFile(nodePath, '#!/bin/sh\necho node');
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises');
      await chmod(nodePath, 0o755);
    }

    // A file that is NOT a known tool (should be ignored in curated mode)
    await writeFile(path.join(tempDir, process.platform === 'win32' ? 'random.exe' : 'random'), 'x');

    const tools = await discoverCLITools({ pathEnv: tempDir });
    const names = tools.map(t => t.name);

    assert.ok(names.includes('cli_git'));
    assert.ok(names.includes('cli_node'));
    assert.ok(!names.some(n => n.includes('random')), 'unknown tools should be excluded in curated mode');
  });

  it('should include all executables when includeAll is set', async () => {
    const exeName = process.platform === 'win32' ? 'randomtool.exe' : 'randomtool';
    await writeFile(path.join(tempDir, exeName), '#!/bin/sh\necho x');
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises');
      await chmod(path.join(tempDir, exeName), 0o755);
    }

    const tools = await discoverCLITools({ pathEnv: tempDir, includeAll: true });
    const names = tools.map(t => t.name);
    assert.ok(names.includes('cli_randomtool'));
  });

  it('should return empty when PATH is empty or unset', async () => {
    assert.deepStrictEqual(await discoverCLITools({ pathEnv: '' }), []);
  });

  it('should tolerate unreadable PATH directories', async () => {
    const missing = path.join(tempDir, 'does-not-exist');
    const tools = await discoverCLITools({ pathEnv: missing });
    assert.deepStrictEqual(tools, []);
  });

  it('should detect executability', async () => {
    const filePath = path.join(tempDir, 'probe');
    await writeFile(filePath, 'x');
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises');
      await chmod(filePath, 0o644); // not executable
      assert.strictEqual(await isExecutable(filePath), false);
      await chmod(filePath, 0o755);
    }
    // On Windows, a plain file without an executable extension is not a tool
    assert.strictEqual(await isExecutable(path.join(tempDir, 'nope')), false);
  });

  it('should expose the curated tool catalog', () => {
    assert.ok(KNOWN_CLI_TOOLS.git.length > 0);
    assert.ok(Object.keys(KNOWN_CLI_TOOLS).length >= 20);
  });
});

describe('ToolDiscovery CLI integration', () => {
  it('should discover CLI tools through ToolDiscovery.discover()', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-cli-disc-'));
    try {
      const gitPath = path.join(tempDir, process.platform === 'win32' ? 'git.exe' : 'git');
      await writeFile(gitPath, '#!/bin/sh\necho git');
      if (process.platform !== 'win32') {
        const { chmod } = await import('node:fs/promises');
        await chmod(gitPath, 0o755);
      }

      const discovery = new ToolDiscovery();
      const tools = await discovery.discover({
        sources: ['local'],
        pathEnv: tempDir,
        cwd: path.join(tempDir, '..')
      });

      const cliTools = tools.filter(t => t.source === 'cli');
      assert.ok(cliTools.some(t => t.command === 'git'));
      assert.ok(cliTools.every(t => t.discoveredFrom === 'path'));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
