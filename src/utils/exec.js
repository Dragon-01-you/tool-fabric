/**
 * CLI Execution utilities
 *
 * Turns a unified CLI tool definition + arguments object into a real
 * child-process invocation:
 *
 *   1. parse the compact args spec (`name:type, other?:type`)
 *   2. map the args object to command-line flags
 *   3. spawn the command (injectable, for tests) and capture output
 *
 * Flag mapping conventions (kept deterministic and shell-safe):
 *   - str/num/int  -> `--name value`
 *   - bool         -> `--name` when true, omitted when false
 *   - arr          -> repeated `--name value` per element
 *
 * `shell: true` is supported for pipelines/globs but is OFF by default
 * for safety; arguments are never interpreted by a shell otherwise.
 */

import { spawn } from 'node:child_process';

// Cap captured output so a runaway command cannot exhaust memory
const MAX_OUTPUT_CAPTURE = 1 * 1024 * 1024; // 1 MiB per stream

/**
 * Parse a compact args spec string into parameter definitions.
 *
 * @param {string} argsSpec - e.g. "message:str, count?:int, verbose?:bool"
 * @returns {Array<{ name: string, type: string, required: boolean }>}
 *
 * @example
 * parseArgSpec('name:str, age?:int, verbose?:bool')
 * // [{ name: 'name', type: 'str', required: true },
 * //  { name: 'age', type: 'int', required: false },
 * //  { name: 'verbose', type: 'bool', required: false }]
 */
export function parseArgSpec(argsSpec) {
  if (!argsSpec || typeof argsSpec !== 'string') {
    return [];
  }

  const params = [];
  const parts = argsSpec.split(',');

  for (let part of parts) {
    part = part.trim();
    if (!part) continue;

    // name?:type | name:type | name
    const match = part.match(/^([a-zA-Z_][a-zA-Z0-9_]*)(\?)?(?::([a-zA-Z]+))?$/);
    if (!match) continue;

    const [, name, optional, type] = match;
    params.push({
      name,
      type: type || 'str',
      required: optional === undefined
    });
  }

  return params;
}

/**
 * Build an argv array for a command from an args object.
 *
 * @param {string} argsSpec - Unified args spec string
 * @param {object} args - Arguments object
 * @param {object} options - Mapping options
 * @param {boolean} [options.shell=false] - Whether a shell will interpret argv
 * @returns {Array<string>} - Flag array
 *
 * @example
 * buildArgv('name:str, verbose?:bool', { name: 'hi', verbose: true })
 * // ['--name', 'hi', '--verbose']
 */
export function buildArgv(argsSpec, args = {}, options = {}) {
  const { shell = false } = options;
  const params = parseArgSpec(argsSpec);
  const argv = [];

  for (const param of params) {
    const value = args[param.name];
    if (value === undefined || value === null) {
      continue;
    }

    const flag = `--${param.name}`;

    switch (param.type) {
      case 'bool':
        // Boolean flags are present when truthy, absent when falsy
        if (value) {
          argv.push(flag);
        }
        break;
      case 'arr': {
        const items = Array.isArray(value) ? value : [value];
        for (const item of items) {
          if (shell) {
            // shell mode: single token, caller owns quoting
            argv.push(`${flag}=${String(item)}`);
          } else {
            argv.push(flag, String(item));
          }
        }
        break;
      }
      default:
        if (shell) {
          argv.push(`${flag}=${String(value)}`);
        } else {
          argv.push(flag, String(value));
        }
    }
  }

  return argv;
}

/**
 * Run a command in a child process and capture its output.
 *
 * The spawn implementation is injectable so tests can substitute a
 * fake process; by default it uses node:child_process spawn.
 *
 * @param {string} command - Executable (or shell expression when shell: true)
 * @param {Array<string>} [argv=[]] - Arguments
 * @param {object} options - Run options
 * @param {boolean} [options.shell=false] - Run through a shell
 * @param {string} [options.cwd] - Working directory
 * @param {object} [options.env] - Extra environment variables
 * @param {number} [options.timeoutMs=30000] - Kill the child after this long
 * @param {Function} [options.spawnImpl] - Injectable spawn
 * @returns {Promise<{ exitCode: number|null, signal: string|null, stdout: string, stderr: string }>}
 *
 * @example
 * const res = await runCommand('node', ['-e', 'console.log("hi")']);
 * // { exitCode: 0, stdout: 'hi\n', stderr: '' }
 */
export function runCommand(command, argv = [], options = {}) {
  const {
    shell = false,
    cwd,
    env,
    timeoutMs = 30000,
    spawnImpl = spawn
  } = options;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(command, argv, {
        shell,
        cwd,
        env: env ? { ...process.env, ...env } : undefined,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // best effort
      }
      finish(reject, new Error(`Command timed out after ${timeoutMs}ms: ${command}`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', chunk => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT_CAPTURE);
    });
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT_CAPTURE);
    });

    child.on('error', error => {
      finish(reject, error);
    });

    child.on('close', (exitCode, signal) => {
      finish(resolve, { exitCode, signal, stdout, stderr });
    });
  });
}

/**
 * Decide whether a CLI command may be executed under a security policy.
 *
 * Deny-list rules always win; when an allow-list is present, the
 * command (exact token or its basename) must match at least one entry.
 * This is the guard the Connector applies before any child process is
 * spawned for CLI tools — important for agent contexts where untrusted
 * tool definitions must not be able to execute arbitrary commands.
 *
 * @param {string} command - Command token to check
 * @param {object} options - Policy options
 * @param {Array<string>} [options.allowedCommands=null] - Allow-list
 *   (null/empty = allow all unless denied)
 * @param {Array<string>} [options.deniedCommands=null] - Deny-list
 * @returns {boolean} - True when the command may run
 *
 * @example
 * isCommandAllowed('rm', { deniedCommands: ['rm'] })        // false
 * isCommandAllowed('git', { allowedCommands: ['git', 'ls'] }) // true
 * isCommandAllowed('rm', { allowedCommands: ['git'] })      // false
 */
export function isCommandAllowed(command, options = {}) {
  const { allowedCommands = null, deniedCommands = null } = options;
  if (typeof command !== 'string' || command.trim() === '') {
    return false;
  }

  const token = command.trim();
  const base = token.split(/[\\/]/).pop() || token;

  const denied = Array.isArray(deniedCommands) ? deniedCommands : null;
  if (denied && denied.some(d => d === token || d === base)) {
    return false;
  }

  const allowed = Array.isArray(allowedCommands) ? allowedCommands : null;
  if (allowed && allowed.length > 0) {
    return allowed.some(a => a === token || a === base);
  }

  return true;
}

export default { parseArgSpec, buildArgv, runCommand, isCommandAllowed };
