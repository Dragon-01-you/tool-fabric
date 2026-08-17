/**
 * CLI Tool Discovery
 *
 * Scans the system PATH for executables and turns them into unified
 * CLI tool definitions that can be registered in a Connector.
 *
 * By default only a curated allow-list of developer-friendly tools is
 * returned so discovery stays fast and meaningful. Pass
 * `includeAll: true` to discover every executable found on PATH.
 */

import { access, stat } from 'node:fs/promises';
import path from 'node:path';

// Curated list of common, useful CLI tools (name -> description).
// These are the ones most AI agents actually call.
export const KNOWN_CLI_TOOLS = {
  git: 'Distributed version control system',
  node: 'JavaScript runtime',
  npm: 'Node package manager',
  npx: 'Node package runner',
  python: 'Python interpreter',
  python3: 'Python 3 interpreter',
  pip: 'Python package installer',
  pip3: 'Python 3 package installer',
  curl: 'Transfer data from or to a server',
  wget: 'Download files from the web',
  jq: 'Lightweight JSON processor',
  docker: 'Container platform',
  'docker-compose': 'Multi-container orchestration',
  kubectl: 'Kubernetes command-line tool',
  helm: 'Kubernetes package manager',
  gh: 'GitHub command-line tool',
  aws: 'Amazon Web Services CLI',
  gcloud: 'Google Cloud CLI',
  terraform: 'Infrastructure as code tool',
  ansible: 'IT automation tool',
  rg: 'ripgrep: fast recursive search',
  fd: 'Simple, fast alternative to find',
  fzf: 'Command-line fuzzy finder',
  tmux: 'Terminal multiplexer',
  make: 'Build automation tool',
  cargo: 'Rust package manager',
  go: 'Go programming language toolchain',
  rustc: 'Rust compiler',
  java: 'Java runtime',
  mvn: 'Maven build tool',
  gradle: 'Gradle build tool',
  sqlite3: 'SQLite database shell',
  psql: 'PostgreSQL interactive terminal',
  mysql: 'MySQL client',
  'redis-cli': 'Redis command-line client',
  ffmpeg: 'Multimedia framework',
  convert: 'ImageMagick image converter',
  zip: 'Package and compress files',
  unzip: 'Extract compressed archives',
  tar: 'Archive utility',
  grep: 'Search text with patterns',
  sed: 'Stream editor for text',
  awk: 'Pattern scanning and processing language',
  cat: 'Concatenate and print files',
  ls: 'List directory contents',
  echo: 'Print text to stdout'
};

/**
 * Check whether a file is executable on this platform.
 *
 * On Windows, executability is implied by the extension (.exe/.cmd/.bat)
 * since the X_OK mode bit is unreliable; elsewhere we require the
 * executable bit to be set.
 *
 * @param {string} filePath - Full path to the candidate file
 * @returns {Promise<boolean>} - True when executable
 */
export async function isExecutable(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      return false;
    }

    if (process.platform === 'win32') {
      const ext = path.extname(filePath).toLowerCase();
      const pathext = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').toLowerCase().split(';');
      // Windows: only treat known executable extensions as tools to
      // avoid picking up random DLLs/scripts.
      return pathext.includes(ext);
    }

    await access(filePath, 0o111);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a unified CLI tool definition from an executable name.
 *
 * @param {string} name - Executable name
 * @param {string} fullPath - Absolute path to the executable
 * @returns {object} - Unified CLI tool definition
 */
export function buildCLITool(name, fullPath) {
  return {
    // Normalize to a safe identifier: alphanumerics + underscore
    name: `cli_${name.replace(/[^a-zA-Z0-9]/g, '_')}`,
    desc: KNOWN_CLI_TOOLS[name] || `Command-line tool: ${name}`,
    args: '',
    source: 'cli',
    command: name,
    executablePath: fullPath,
    discoveredFrom: 'path'
  };
}

/**
 * Discover CLI tools on the system PATH.
 *
 * @param {object} options - Discovery options
 * @param {string} [options.pathEnv] - PATH value to scan (defaults to process.env.PATH)
 * @param {boolean} [options.includeAll=false] - Include every executable, not just the curated list
 * @param {object} [options.knownTools=KNOWN_CLI_TOOLS] - Allow-list override
 * @returns {Promise<Array<object>>} - Unified CLI tool definitions
 *
 * @example
 * const tools = await discoverCLITools();
 * // [{ name: 'cli_git', desc: 'Distributed version control system', command: 'git', ... }]
 */
export async function discoverCLITools(options = {}) {
  const pathEnv = options.pathEnv ?? process.env.PATH;
  const knownTools = options.knownTools || KNOWN_CLI_TOOLS;
  const includeAll = options.includeAll === true;

  if (!pathEnv) {
    return [];
  }

  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const found = new Map(); // name -> first executable path

  for (const dir of dirs) {
    if (!dir) continue;
    try {
      const entries = await import('node:fs/promises').then(fs => fs.readdir(dir, { withFileTypes: true }));
      for (const entry of entries) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const name = entry.name;
        const baseName = path.basename(name, path.extname(name));

        // On Windows executables carry an extension; strip it for matching
        const matchName = process.platform === 'win32' ? baseName : name;

        if (includeAll) {
          if (!found.has(matchName)) {
            found.set(matchName, path.join(dir, name));
          }
          continue;
        }

        if (matchName in knownTools && !found.has(matchName)) {
          const fullPath = path.join(dir, name);
          if (await isExecutable(fullPath)) {
            found.set(matchName, fullPath);
          }
        }
      }
    } catch {
      // Unreadable/unreachable PATH dir: skip silently
    }
  }

  const tools = [];
  for (const [name, fullPath] of found.entries()) {
    tools.push(buildCLITool(name, fullPath));
  }

  // Deterministic ordering for tests and stable registration
  tools.sort((a, b) => a.name.localeCompare(b.name));
  return tools;
}

export default discoverCLITools;
