/**
 * Local MCP Configuration Scanner
 *
 * Discovers MCP servers and tools from standard configuration files
 * found on the local machine. This is the foundation of Tool Fabric's
 * "smart connectivity" — agents can automatically find and load tools
 * that are already configured for other MCP clients (Claude Desktop,
 * VS Code, Cursor, generic .mcp.json, etc.).
 *
 * Supported config file locations:
 *   - ./.mcp.json                         (project-scoped, MCP standard)
 *   - ./mcp.json / ./mcp-config.json      (project-scoped, common variants)
 *   - ~/.mcp.json                         (user-scoped)
 *   - ~/.config/mcp/*.json                (user-scoped, config dir)
 *   - ~/.config/Claude/claude_desktop_config.json
 *   - %APPDATA%/Claude/claude_desktop_config.json
 *   - ~/Library/Application Support/Claude/claude_desktop_config.json
 */

import { readFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Well-known config file names (in priority order)
const CONFIG_FILE_NAMES = [
  '.mcp.json',
  'mcp.json',
  'mcp-config.json',
  'mcp-servers.json',
  'claude_desktop_config.json'
];

/**
 * Get platform-specific config directories
 *
 * @param {object} options - Scan options
 * @param {string} [options.cwd] - Project directory (defaults to process.cwd())
 * @param {boolean} [options.includeHome=true] - Include user-scoped home configs
 * @returns {Array<string>} - Candidate directories to scan
 */
export function getCandidateDirs(options = {}) {
  const cwd = options.cwd || process.cwd();
  const home = os.homedir();
  const dirs = [cwd];
  const includeHome = options.includeHome !== false;

  // Platform-specific MCP client config dirs
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA;
    if (appData) {
      dirs.push(path.join(appData, 'Claude'));
      dirs.push(path.join(appData, 'Code'));
      dirs.push(path.join(appData, 'Cursor'));
    }
  } else if (process.platform === 'darwin') {
    dirs.push(path.join(home, 'Library', 'Application Support', 'Claude'));
    dirs.push(path.join(home, 'Library', 'Application Support', 'Code'));
    dirs.push(path.join(home, 'Library', 'Application Support', 'Cursor'));
  } else {
    // Linux / others
    dirs.push(path.join(home, '.config', 'Claude'));
    dirs.push(path.join(home, '.config', 'code'));
    dirs.push(path.join(home, '.config', 'cursor'));
    dirs.push(path.join(home, '.config', 'mcp'));
  }

  // User-scoped dotfiles
  if (includeHome) {
    dirs.push(home);
  }

  return [...new Set(dirs)];
}

/**
 * Build the list of candidate config file paths
 *
 * @param {object} options - Scan options
 * @returns {Array<string>} - Candidate config file paths
 */
export function getCandidateFiles(options = {}) {
  const dirs = getCandidateDirs(options);
  const files = [];

  for (const dir of dirs) {
    for (const name of CONFIG_FILE_NAMES) {
      files.push(path.join(dir, name));
    }
  }

  return [...new Set(files)];
}

/**
 * Check whether a file exists
 *
 * @param {string} filePath - Path to check
 * @returns {Promise<boolean>} - True if the file exists
 */
async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read and parse a JSON config file
 *
 * @param {string} filePath - Path to the config file
 * @returns {Promise<object|null>} - Parsed config or null on failure
 */
export async function parseConfigFile(filePath) {
  try {
    const content = await readFile(filePath, 'utf8');
    return JSON.parse(content);
  } catch (error) {
    // Return null for missing or malformed files; callers log at debug level
    if (error.code !== 'ENOENT') {
      console.warn(`[tool-fabric] Skipping unparseable config ${filePath}: ${error.message}`);
    }
    return null;
  }
}

/**
 * Extract MCP servers from a parsed config object
 *
 * Handles the common shapes:
 *   { mcpServers: { name: {...} } }   (MCP standard / Claude Desktop)
 *   { servers: [ {...}, ... ] }       (array form)
 *   { tools: [ {...}, ... ] }         (inline tool definitions)
 *
 * @param {object} config - Parsed config object
 * @param {string} sourceFile - Config file path (for provenance)
 * @returns {Array<object>} - Normalized server/tool entries
 */
export function extractServers(config, sourceFile = '') {
  if (!config || typeof config !== 'object') {
    return [];
  }

  const entries = [];

  // Shape 1: mcpServers map (MCP standard)
  if (config.mcpServers && typeof config.mcpServers === 'object') {
    for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
      if (serverConfig && typeof serverConfig === 'object') {
        entries.push({
          name,
          command: serverConfig.command || '',
          args: Array.isArray(serverConfig.args) ? serverConfig.args : [],
          env: serverConfig.env || {},
          url: serverConfig.url || '',
          transport: serverConfig.transport || (serverConfig.url ? 'http' : 'stdio'),
          sourceFile,
          raw: serverConfig
        });
      }
    }
  }

  // Shape 2: servers array
  if (Array.isArray(config.servers)) {
    for (const serverConfig of config.servers) {
      if (serverConfig && typeof serverConfig === 'object') {
        entries.push({
          name: serverConfig.name || 'unnamed_server',
          command: serverConfig.command || '',
          args: Array.isArray(serverConfig.args) ? serverConfig.args : [],
          env: serverConfig.env || {},
          url: serverConfig.url || '',
          transport: serverConfig.transport || (serverConfig.url ? 'http' : 'stdio'),
          sourceFile,
          raw: serverConfig
        });
      }
    }
  }

  // Shape 3: inline tools array (already-unified definitions)
  if (Array.isArray(config.tools)) {
    for (const tool of config.tools) {
      if (tool && typeof tool === 'object' && tool.name) {
        entries.push({
          name: tool.name,
          kind: 'tool',
          tool,
          sourceFile
        });
      }
    }
  }

  return entries;
}

/**
 * Scan the local machine for MCP configuration files
 *
 * @param {object} options - Scan options
 * @param {string} [options.cwd] - Project directory to scan
 * @param {Array<string>} [options.dirs] - Extra directories to scan
 * @param {boolean} [options.includeTools=false] - Also inline tool entries
 * @returns {Promise<object>} - Scan result with servers, tools and files
 *
 * @example
 * const scan = await scanMCPConfigs();
 * console.log(scan.servers); // [{ name: 'github', command: 'npx', ... }]
 */
export async function scanMCPConfigs(options = {}) {
  const files = getCandidateFiles(options);
  const result = {
    servers: [],
    tools: [],
    files: [],
    errors: []
  };

  for (const filePath of files) {
    if (!(await fileExists(filePath))) {
      continue;
    }

    const config = await parseConfigFile(filePath);
    if (!config) {
      continue;
    }

    result.files.push(filePath);

    try {
      const entries = extractServers(config, filePath);
      for (const entry of entries) {
        if (entry.kind === 'tool') {
          result.tools.push(entry.tool);
        } else {
          result.servers.push(entry);
        }
      }
    } catch (error) {
      result.errors.push({ file: filePath, error: error.message });
    }
  }

  return result;
}

/**
 * Load tool definitions directly from an .mcp.json-style file
 *
 * @param {string} configPath - Path to a config file
 * @returns {Promise<Array<object>>} - Array of tool definitions found
 */
export async function loadToolsFromConfigFile(configPath) {
  const config = await parseConfigFile(configPath);
  if (!config) {
    return [];
  }

  const entries = extractServers(config, configPath);
  return entries
    .filter(entry => entry.kind === 'tool')
    .map(entry => entry.tool);
}

/**
 * Find a single MCP config file (first match in priority order)
 *
 * @param {object} options - Scan options
 * @returns {Promise<string|null>} - Config file path or null
 */
export async function findMCPConfigFile(options = {}) {
  const files = getCandidateFiles(options);
  for (const filePath of files) {
    if (await fileExists(filePath)) {
      return filePath;
    }
  }
  return null;
}

export default {
  scanMCPConfigs,
  findMCPConfigFile,
  loadToolsFromConfigFile,
  parseConfigFile,
  extractServers,
  getCandidateFiles,
  getCandidateDirs
};
