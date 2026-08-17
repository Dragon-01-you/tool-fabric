/**
 * CLI Execution Tests
 *
 * Verifies:
 *   - parseArgSpec / buildArgv argument mapping
 *   - runCommand child-process execution (fake + real, injectable spawn)
 *   - Connector._executeCLI real execution through the unified pipeline
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';

import { parseArgSpec, buildArgv, runCommand, isCommandAllowed } from '../utils/exec.js';
import { Connector } from '../connectors/connector.js';

describe('parseArgSpec', () => {
  it('should parse required and optional params', () => {
    const params = parseArgSpec('message:str, count?:int, verbose?:bool');
    assert.deepStrictEqual(params, [
      { name: 'message', type: 'str', required: true },
      { name: 'count', type: 'int', required: false },
      { name: 'verbose', type: 'bool', required: false }
    ]);
  });

  it('should default missing types to str', () => {
    const params = parseArgSpec('name');
    assert.deepStrictEqual(params, [{ name: 'name', type: 'str', required: true }]);
  });

  it('should ignore malformed tokens and empty input', () => {
    assert.deepStrictEqual(parseArgSpec(''), []);
    assert.deepStrictEqual(parseArgSpec(null), []);
    // 'a:b:c' (double colon), '!!!' and '1x:num' (bad name) are skipped;
    // only the well-formed token survives
    assert.deepStrictEqual(parseArgSpec('a:b:c, , !!!, ok:num, 1x:num'), [
      { name: 'ok', type: 'num', required: true }
    ]);
  });
});

describe('buildArgv', () => {
  it('should map scalar args to --flag value pairs', () => {
    const argv = buildArgv('name:str, age:int', { name: 'hi', age: 7 });
    assert.deepStrictEqual(argv, ['--name', 'hi', '--age', '7']);
  });

  it('should emit boolean flags only when truthy', () => {
    assert.deepStrictEqual(buildArgv('verbose?:bool', { verbose: true }), ['--verbose']);
    assert.deepStrictEqual(buildArgv('verbose?:bool', { verbose: false }), []);
    assert.deepStrictEqual(buildArgv('verbose?:bool', {}), []);
  });

  it('should skip undefined/null args', () => {
    const argv = buildArgv('a:str, b?:str', { a: 'x' });
    assert.deepStrictEqual(argv, ['--a', 'x']);
  });

  it('should repeat array args', () => {
    const argv = buildArgv('tags:arr', { tags: ['a', 'b'] });
    assert.deepStrictEqual(argv, ['--tags', 'a', '--tags', 'b']);
  });

  it('should use --name=value form in shell mode', () => {
    const argv = buildArgv('name:str, verbose?:bool', { name: 'hi', verbose: true }, { shell: true });
    assert.deepStrictEqual(argv, ['--name=hi', '--verbose']);
  });
});

describe('runCommand (fake child)', () => {
  /**
   * Build a fake spawn implementation that emits predetermined output.
   *
   * @param {object} options - Behavior
   * @param {string} [options.stdout=''] - Stdout to emit
   * @param {string} [options.stderr=''] - Stderr to emit
   * @param {number} [options.exitCode=0] - Exit code on close
   * @param {Error} [options.error] - Emit as spawn 'error'
   * @param {boolean} [options.neverClose=false] - Never close (for timeout)
   */
  function fakeSpawn(options = {}) {
    const { stdout = '', stderr = '', exitCode = 0, error, neverClose = false } = options;
    return () => {
      const child = {
        stdin: { write: () => {} },
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        killed: false,
        _callbacks: {},
        on(event, cb) { this._callbacks[event] = cb; return this; },
        kill() { this.killed = true; }
      };
      child.stdout.setEncoding = () => {};
      child.stderr.setEncoding = () => {};

      setImmediate(() => {
        if (error) {
          child._callbacks.error && child._callbacks.error(error);
          return;
        }
        if (stdout) child.stdout.emit('data', stdout);
        if (stderr) child.stderr.emit('data', stderr);
        if (!neverClose) {
          setImmediate(() => child._callbacks.close && child._callbacks.close(exitCode, null));
        }
      });

      return child;
    };
  }

  it('should capture stdout, stderr and exit code', async () => {
    const result = await runCommand('fake', ['--x'], {
      spawnImpl: fakeSpawn({ stdout: 'hello\n', stderr: 'warn\n', exitCode: 0 })
    });
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.stdout, 'hello\n');
    assert.strictEqual(result.stderr, 'warn\n');
  });

  it('should propagate spawn errors', async () => {
    await assert.rejects(
      runCommand('missing', [], { spawnImpl: fakeSpawn({ error: new Error('ENOENT') }) }),
      /ENOENT/
    );
  });

  it('should resolve with the exit code on failure', async () => {
    const result = await runCommand('fake', [], { spawnImpl: fakeSpawn({ exitCode: 2 }) });
    assert.strictEqual(result.exitCode, 2);
  });

  it('should reject when the command times out', async () => {
    await assert.rejects(
      runCommand('slow', [], {
        spawnImpl: fakeSpawn({ neverClose: true }),
        timeoutMs: 100
      }),
      /timed out/
    );
  });

  it('should reject on synchronous spawn throw', async () => {
    await assert.rejects(
      runCommand('boom', [], { spawnImpl: () => { throw new Error('sync boom'); } }),
      /sync boom/
    );
  });
});

describe('Connector CLI execution (fake child)', () => {
  let connector;

  beforeEach(() => {
    connector = new Connector();
  });

  afterEach(() => {
    connector.disconnect();
  });

  it('should run a CLI tool end-to-end and expose parsed stdout', async () => {
    const spawnImpl = (command, argv, options) => {
      // Record what was invoked for assertions
      const record = { command, argv };
      connector._lastSpawn = record;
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
        child.stdout.emit('data', JSON.stringify({ echo: argv[1] }));
        setImmediate(() => child._callbacks.close && child._callbacks.close(0, null));
      });
      return child;
    };

    await connector.connect('cli', {
      tools: [
        {
          name: 'echo_tool',
          description: 'Echo a message',
          command: 'echo',
          args: 'message:str'
        }
      ]
    });
    connector.execOptions.spawnImpl = spawnImpl;

    const result = await connector.call('echo_tool', { message: 'hi' });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.exitCode, 0);
    assert.deepStrictEqual(result.data, { echo: 'hi' });
    assert.deepStrictEqual(connector._lastSpawn.argv, ['--message', 'hi']);
  });

  it('should split multi-token commands without a shell', async () => {
    const spawnImpl = (command, argv) => {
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
        child.stdout.emit('data', 'ok');
        setImmediate(() => child._callbacks.close && child._callbacks.close(0, null));
      });
      return child;
    };

    await connector.connect('cli', {
      tools: [{ name: 'git_log', description: 'Log', command: 'git log', args: 'n?:int' }]
    });
    connector.execOptions.spawnImpl = spawnImpl;

    const result = await connector.call('git_log', { n: 5 });
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(connector._lastSpawn, {
      command: 'git',
      argv: ['log', '--n', '5']
    });
  });

  it('should report non-zero exit as failure', async () => {
    const spawnImpl = () => {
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
        child.stderr.emit('data', 'bad thing');
        setImmediate(() => child._callbacks.close && child._callbacks.close(3, null));
      });
      return child;
    };

    await connector.connect('cli', {
      tools: [{ name: 'failing', description: 'Fails', command: 'false', args: '' }]
    });
    connector.execOptions.spawnImpl = spawnImpl;

    const result = await connector.call('failing', {});
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.exitCode, 3);
    assert.strictEqual(result.stderr, 'bad thing');
  });

  it('should surface missing command errors', async () => {
    await connector.connect('cli', {
      tools: [{ name: 'ghost', description: 'No command' }]
    });
    const result = await connector.call('ghost', {});
    assert.strictEqual(result.success, false);
    assert.match(result.error, /missing a command/);
  });

  it('should catch synchronous spawn throws and report them', async () => {
    await connector.connect('cli', {
      tools: [{ name: 'boom', description: 'Boom', command: 'explode', args: 'x:str' }]
    });
    connector.execOptions.spawnImpl = () => { throw new Error('sync spawn failure'); };

    const result = await connector.call('boom', { x: 'y' });
    assert.strictEqual(result.success, false);
    assert.match(result.error, /sync spawn failure/);
  });
});

describe('isCommandAllowed', () => {
  it('should deny listed commands (deny-list wins)', () => {
    assert.strictEqual(isCommandAllowed('rm', { deniedCommands: ['rm'] }), false);
    assert.strictEqual(isCommandAllowed('git', { deniedCommands: ['rm'] }), true);
  });

  it('should match by basename for path commands', () => {
    assert.strictEqual(
      isCommandAllowed('/usr/bin/rm', { deniedCommands: ['rm'] }),
      false
    );
  });

  it('should enforce an allow-list when present', () => {
    assert.strictEqual(isCommandAllowed('git', { allowedCommands: ['git', 'ls'] }), true);
    assert.strictEqual(isCommandAllowed('ls', { allowedCommands: ['git'] }), false);
  });

  it('should allow everything when no policy is configured', () => {
    assert.strictEqual(isCommandAllowed('anything', {}), true);
    assert.strictEqual(isCommandAllowed('anything', { allowedCommands: null, deniedCommands: null }), true);
  });

  it('should reject empty or non-string commands', () => {
    assert.strictEqual(isCommandAllowed('', {}), false);
    assert.strictEqual(isCommandAllowed('   ', {}), false);
    assert.strictEqual(isCommandAllowed(null, {}), false);
  });
});

describe('Connector CLI security policy', () => {
  let connector;

  afterEach(() => {
    connector && connector.disconnect();
  });

  it('should block commands on the deny-list before spawning', async () => {
    let spawned = false;
    connector = new Connector({ deniedCommands: ['rm'] });
    await connector.connect('cli', {
      tools: [{ name: 'danger', description: 'Danger', command: 'rm', args: 'path:str' }]
    });
    connector.execOptions.spawnImpl = () => { spawned = true; throw new Error('should not spawn'); };

    const result = await connector.call('danger', { path: '/tmp/x' });
    assert.strictEqual(result.success, false);
    assert.match(result.error, /not allowed by connector security policy/);
    assert.strictEqual(spawned, false);
  });

  it('should only allow commands on the allow-list', async () => {
    let spawnedCmd = null;
    connector = new Connector({ allowedCommands: ['git'] });
    await connector.connect('cli', {
      tools: [
        { name: 'git_ok', description: 'OK', command: 'git', args: '' },
        { name: 'curl_no', description: 'No', command: 'curl', args: '' }
      ]
    });
    connector.execOptions.spawnImpl = (command) => {
      spawnedCmd = command;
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
        child.stdout.emit('data', 'ok');
        setImmediate(() => child._callbacks.close && child._callbacks.close(0, null));
      });
      return child;
    };

    const ok = await connector.call('git_ok', {});
    assert.strictEqual(ok.success, true);
    assert.strictEqual(spawnedCmd, 'git');

    const no = await connector.call('curl_no', {});
    assert.strictEqual(no.success, false);
    assert.match(no.error, /not allowed by connector security policy/);
  });

  it('should warn once when shell mode is enabled', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = msg => warnings.push(msg);

    try {
      connector = new Connector({ shell: true });
      await connector.connect('cli', {
        tools: [{ name: 'pipe_tool', description: 'Pipe', command: 'echo hi | wc -c', args: '' }]
      });
      connector.execOptions.spawnImpl = () => {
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
          child.stdout.emit('data', '5');
          setImmediate(() => child._callbacks.close && child._callbacks.close(0, null));
        });
        return child;
      };

      await connector.call('pipe_tool', {});
      await connector.call('pipe_tool', {});
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0], /shell mode enabled/i);
    } finally {
      console.warn = originalWarn;
    }
  });

  it('should not warn when warnShellMode is disabled', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = msg => warnings.push(msg);

    try {
      connector = new Connector({ shell: true, warnShellMode: false });
      await connector.connect('cli', {
        tools: [{ name: 'pipe_tool', description: 'Pipe', command: 'echo hi', args: '' }]
      });
      connector.execOptions.spawnImpl = () => {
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
          child.stdout.emit('data', '5');
          setImmediate(() => child._callbacks.close && child._callbacks.close(0, null));
        });
        return child;
      };

      await connector.call('pipe_tool', {});
      assert.strictEqual(warnings.length, 0);
    } finally {
      console.warn = originalWarn;
    }
  });
});

describe('Connector stdio MCP (fake child)', () => {
  let connector;

  beforeEach(() => {
    connector = new Connector();
  });

  afterEach(() => {
    connector.disconnect();
  });

  /**
   * Minimal fake stdio MCP server reusable at connector level.
   */
  function mcpFakeSpawn() {
    return (command, args) => {
      const child = {
        stdin: { write: () => {} },
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        killed: false,
        _callbacks: {},
        on(event, cb) { this._callbacks[event] = cb; return this; },
        kill() { this.killed = true; }
      };
      child.stdin.setEncoding = () => {};
      child.stdout.setEncoding = () => {};
      child.stderr.setEncoding = () => {};

      child.stdin.write = (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          setImmediate(() => {
            if (msg.id === undefined) return;
            let result;
            if (msg.method === 'initialize') {
              result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-mcp' } };
            } else if (msg.method === 'tools/list') {
              result = {
                tools: [{
                  name: 'greet',
                  description: 'Greet someone',
                  inputSchema: {
                    type: 'object',
                    properties: { name: { type: 'string' } },
                    required: ['name']
                  }
                }]
              };
            } else if (msg.method === 'tools/call') {
              result = {
                content: [{ type: 'text', text: JSON.stringify({ hello: msg.params.arguments.name }) }]
              };
            }
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
          });
        }
        return true;
      };
      return child;
    };
  }

  it('should connect to a command-based MCP server and call a tool', async () => {
    await connector.connect('mcp', {
      command: 'npx',
      args: ['-y', '@fake/server'],
      spawnImpl: mcpFakeSpawn()
    });

    assert.strictEqual(connector.isConnected(), true);
    assert.ok(connector.getToolNames().includes('server_greet'));

    const result = await connector.call('server_greet', { name: 'World' });
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.data, { hello: 'World' });
  });

  it('should connect from a discovered server descriptor', async () => {
    await connector.connectMCPServer({
      name: 'disc',
      command: 'npx',
      args: ['-y', '@fake/disc'],
      env: { FOO: '1' }
    }, { spawnImpl: mcpFakeSpawn() });

    assert.ok(connector.getToolNames().includes('disc_greet'));
    const result = await connector.call('disc_greet', { name: 'X' });
    assert.strictEqual(result.success, true);
  });

  it('should reject descriptors with neither url nor command', async () => {
    await assert.rejects(
      connector.connectMCPServer({ name: 'bad' }),
      /neither url nor command/
    );
  });

  it('should fail cleanly when the stdio command cannot start', async () => {
    await assert.rejects(
      connector.connect('mcp', {
        command: 'no-such-command-xyz',
        spawnImpl: () => { throw new Error('ENOENT'); }
      }),
      /ENOENT/
    );
  });

  it('should stream progress notifications through callStreaming', async () => {
    // Fake stdio MCP server that emits progress notifications before
    // answering tools/call.
    const progress = [];
    const spawnImpl = (command, args) => {
      const child = mcpFakeSpawn()(command, args);
      const realWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk) => {
        // Emit progress BEFORE realWrite so it arrives before the response
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.method === 'tools/call' && msg.params._meta) {
            const token = msg.params._meta.progressToken;
            setImmediate(() => {
              child.stdout.emit('data', `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: { progressToken: token, progress: 25, total: 100 }
              })}\n`);
            });
          }
        }
        realWrite(chunk);
        return true;
      };
      return child;
    };

    await connector.connect('mcp', {
      command: 'npx',
      args: ['-y', '@fake/stream'],
      spawnImpl
    });

    const result = await connector.callStreaming('stream_greet', { name: 'Stream' }, {
      onProgress: p => progress.push(p)
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.streamed, true);
    assert.deepStrictEqual(result.data, { hello: 'Stream' });
    assert.strictEqual(progress.length, 1);
    assert.strictEqual(progress[0].progress, 25);
  });

  it('should auto-reconnect an idempotent tool and report telemetry', async () => {
    // Server that dies on the first tools/call, then works
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      const child = mcpFakeSpawn()(command, args);
      if (spawnCount === 1) {
        const realWrite = child.stdin.write.bind(child.stdin);
        child.stdin.write = (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.method === 'tools/call') {
              setImmediate(() => {
                child._callbacks.close && child._callbacks.close(1, null);
              });
              return true;
            }
          }
          realWrite(chunk);
          return true;
        };
      }
      return child;
    };

    await connector.connect('mcp', {
      command: 'npx',
      args: ['-y', '@fake/flaky'],
      spawnImpl,
      maxRetries: 2,
      retryDelayMs: 5
    });

    // Mark the tool idempotent -> the tools/call may be re-issued
    connector.getTool('flaky_greet').idempotent = true;

    const result = await connector.call('flaky_greet', { name: 'Retry' });
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.data, { hello: 'Retry' });
    assert.strictEqual(spawnCount, 2);

    const usage = connector.getUsageStats();
    assert.strictEqual(usage.reconnects, 1);
    assert.strictEqual(usage.reconnectAttempts, 1);

    const perf = connector.getPerfReport();
    assert.strictEqual(perf.reconnects, 1);
  });

  it('should NOT auto-reconnect a non-idempotent tool by default', async () => {
    let spawnCount = 0;
    const spawnImpl = (command, args) => {
      spawnCount += 1;
      const child = mcpFakeSpawn()(command, args);
      const realWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.method === 'tools/call') {
            setImmediate(() => {
              child._callbacks.close && child._callbacks.close(1, null);
            });
            return true;
          }
        }
        realWrite(chunk);
        return true;
      };
      return child;
    };

    await connector.connect('mcp', {
      command: 'npx',
      args: ['-y', '@fake/flaky2'],
      spawnImpl,
      maxRetries: 3,
      retryDelayMs: 5
    });

    // No idempotent hint: the call fails instead of double-executing
    await assert.rejects(
      connector.call('flaky2_greet', { name: 'NoRetry' }),
      /exited with code 1/
    );
    assert.strictEqual(spawnCount, 1);
    const usage = connector.getUsageStats();
    assert.strictEqual(usage.reconnectAttempts, 0);
    assert.strictEqual(usage.errors, 1);
  });

  it('should fall back to plain call for non-stdio tools', async () => {
    await connector.connect('cli', {
      tools: [{ name: 'plain_echo', description: 'Echo', command: 'echo', args: 'msg:str' }]
    });
    connector.execOptions.spawnImpl = () => {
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
        child.stdout.emit('data', 'plain');
        setImmediate(() => child._callbacks.close && child._callbacks.close(0, null));
      });
      return child;
    };

    const result = await connector.callStreaming('plain_echo', { msg: 'hi' });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.streamed, undefined);
  });

  it('should lazily create a stdio client when a stdio tool is registered after connect', async () => {
    // Register a unified stdio tool directly (bypassing connect) — the
    // client must be created on first call.
    connector.execOptions.spawnImpl = mcpFakeSpawn();
    await connector.connect('custom', { tools: [] });
    await connector.registerTool({
      name: 'lazy_echo',
      desc: 'Lazy stdio tool',
      args: 'name:str',
      source: 'mcp',
      serverCommand: 'npx',
      serverArgs: ['-y', '@fake/lazy'],
      remoteName: 'echo'
    }, 'mcp');

    const result = await connector.call('lazy_echo', { name: 'late' });
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.data, { hello: 'late' });
  });

  it('should lazily create an HTTP client when a serverUrl tool is registered after connect', async () => {
    // A real (fake) MCP HTTP server
    const { default: http } = await import('node:http');
    const mcpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        let result;
        if (payload.method === 'initialize') {
          result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'lazy-http' } };
        } else if (payload.method === 'tools/list') {
          result = { tools: [{ name: 'probe', description: 'Probe', inputSchema: { type: 'object', properties: {} } }] };
        } else if (payload.method === 'tools/call') {
          result = { content: [{ type: 'text', text: 'http-ok' }] };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
      });
    });
    await new Promise(resolve => mcpServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${mcpServer.address().port}`;

    try {
      // Mark connected (empty generic connect) so call() is permitted
      await connector.connect('custom', { tools: [] });

      // Register a unified remote tool without connecting first
      await connector.registerTool({
        name: 'lazy_http_probe',
        desc: 'Lazy HTTP tool',
        args: '',
        source: 'mcp',
        serverUrl: url,
        remoteName: 'probe'
      }, 'mcp');

      const result = await connector.call('lazy_http_probe', {});
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.text, 'http-ok');
    } finally {
      await new Promise(resolve => mcpServer.close(resolve));
    }
  });
});

// ---------------------------------------------------------------------------
// Real-process integration (auto-skipped when child pipes are blocked)
// ---------------------------------------------------------------------------

async function canSpawnWithPipes() {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch {
      resolve(false);
      return;
    }
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
    setTimeout(() => resolve(false), 3000).unref?.();
  });
}

describe('CLI execution (real spawn)', { skip: !(await canSpawnWithPipes()) }, () => {
  it('runCommand should execute a real node process', async () => {
    const result = await runCommand(process.execPath, ['-e', 'console.log("real-out")']);
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.stdout, 'real-out\n');
  });

  it('Connector should execute a real CLI tool', async () => {
    const connector = new Connector();
    try {
      await connector.connect('cli', {
        tools: [
          {
            name: 'node_echo',
            description: 'Echo via node',
            command: process.execPath,
            args: 'msg:str'
          }
        ]
      });
      const result = await connector.call('node_echo', { msg: 'hi' });
      assert.strictEqual(result.success, true);
      assert.ok(result.stdout.length > 0);
    } finally {
      connector.disconnect();
    }
  });

  it('Connector stdio MCP should round-trip with a real spawned server', async () => {
    const script = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.id === undefined) return;
        let result;
        if (msg.method === 'initialize') {
          result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'real-mcp' } };
        } else if (msg.method === 'tools/list') {
          result = { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] };
        } else if (msg.method === 'tools/call') {
          result = { content: [{ type: 'text', text: 'pong' }] };
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
      });
    `;

    const connector = new Connector();
    try {
      await connector.connect('mcp', {
        command: process.execPath,
        args: ['-e', script]
      });
      assert.ok(connector.getToolNames().includes('node_ping'));
      const result = await connector.call('node_ping', {});
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.text, 'pong');
    } finally {
      connector.disconnect();
    }
  });
});
