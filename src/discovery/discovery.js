/**
 * Tool Discovery
 *
 * Discovers and catalogs available tools from various sources:
 *   - local: MCP config files on the machine + inline tool definitions
 *   - registry: local persisted registry + remote registry catalogs
 *   - mcp: MCP servers found in local configs
 *
 * Also supports dynamic tool loading from config files and registries.
 */

import { scanMCPConfigs, loadToolsFromConfigFile, findMCPConfigFile } from './mcp-config-scanner.js';
import { ToolRegistry } from '../registry/tool-registry.js';
import { discoverCLITools } from './cli-scanner.js';

export class ToolDiscovery {
  constructor(options = {}) {
    this.tools = new Map();
    this.sources = new Map();
    this.registry = options.registry || new ToolRegistry(options.registryOptions || {});
    this.options = options;
  }

  /**
   * Discover tools from various sources
   *
   * @param {object} options - Discovery options
   * @param {Array<string>} [options.sources=['local']] - Sources to scan
   * @param {string} [options.registryUrl] - Remote registry URL
   * @param {string} [options.cwd] - Directory to scan for MCP configs
   * @returns {Promise<Array>} - List of discovered tools
   *
   * @example
   * const discovery = new ToolDiscovery();
   * const tools = await discovery.discover({
   *   sources: ['local', 'registry', 'mcp'],
   *   registryUrl: 'https://registry.toolfabric.dev'
   * });
   */
  async discover(options = {}) {
    const { sources = ['local'], registryUrl } = options;
    const discoveredTools = [];

    for (const source of sources) {
      try {
        let tools = [];

        switch (source) {
          case 'local':
            tools = await this._discoverLocal(options);
            break;
          case 'registry':
            tools = await this._discoverRegistry(registryUrl);
            break;
          case 'mcp':
            tools = await this._discoverMCP(options);
            break;
          default:
            console.warn(`Unknown discovery source: ${source}`);
        }

        discoveredTools.push(...tools);
      } catch (error) {
        console.error(`Error discovering from ${source}:`, error.message);
      }
    }

    // Deduplicate by name
    const uniqueTools = this._deduplicateTools(discoveredTools);

    // Cache discovered tools
    for (const tool of uniqueTools) {
      this.tools.set(tool.name, tool);
      this.sources.set(tool.name, tool.source || 'unknown');
    }

    return uniqueTools;
  }

  /**
   * Discover local tools
   *
   * @param {object} options - Discovery options
   * @returns {Promise<Array>} - List of local tools
   */
  async _discoverLocal(options = {}) {
    const tools = [];

    // Discover MCP tools from config files
    const mcpTools = await this._discoverMCPConfig(options);
    tools.push(...mcpTools);

    // Discover CLI tools from PATH
    const cliTools = await this._discoverCLITools(options);
    tools.push(...cliTools);

    return tools;
  }

  /**
   * Discover MCP tools from local config files
   *
   * Scans well-known MCP config locations (.mcp.json, Claude Desktop
   * config, etc.) and returns any inline tool definitions found.
   *
   * @param {object} options - Discovery options
   * @returns {Promise<Array>} - List of MCP tools
   */
  async _discoverMCPConfig(options = {}) {
    const scan = await scanMCPConfigs({
      cwd: options.cwd,
      dirs: options.dirs
    });

    // Inline tool definitions from config files
    const tools = scan.tools.map(tool => ({
      ...tool,
      source: tool.source || 'mcp',
      discoveredFrom: 'mcp-config'
    }));

    // Register discovered servers in the source map for later use
    for (const server of scan.servers) {
      this.sources.set(`server:${server.name}`, server);
    }

    return tools;
  }

  /**
   * Discover CLI tools from PATH
   *
   * Scans the system PATH for executables (curated allow-list by
   * default) and returns unified CLI tool definitions.
   *
   * @param {object} options - Discovery options
   * @returns {Promise<Array>} - List of CLI tools
   */
  async _discoverCLITools(options = {}) {
    return discoverCLITools({
      pathEnv: options.pathEnv,
      includeAll: options.includeAllCLI,
      knownTools: options.knownCLITools
    });
  }

  /**
   * Discover tools from registry (local + remote)
   *
   * @param {string} registryUrl - Remote registry URL (optional)
   * @returns {Promise<Array>} - List of registry tools
   */
  async _discoverRegistry(registryUrl) {
    const tools = [];

    // Local persisted registry
    try {
      const localTools = await this.registry.list();
      for (const tool of localTools) {
        tools.push({
          name: tool.name,
          desc: tool.description || tool.desc || '',
          args: tool.args || '',
          source: tool.source || 'registry',
          endpoint: tool.endpoint || null,
          tags: tool.tags || [],
          registry: 'local'
        });
      }
    } catch (error) {
      console.error('Error loading local registry:', error.message);
    }

    // Remote registry catalog
    if (registryUrl) {
      try {
        const syncResult = await this.registry.syncRemote(registryUrl);
        const remoteTools = await this.registry.list();

        for (const tool of remoteTools) {
          if (tool.registry !== 'local') {
            tools.push({
              name: tool.name,
              desc: tool.description || tool.desc || '',
              args: tool.args || '',
              source: tool.source || 'registry',
              endpoint: tool.endpoint || null,
              tags: tool.tags || [],
              registry: tool.registry || registryUrl
            });
          }
        }

        // Track sync result on the instance for inspection
        this.lastSync = syncResult;
      } catch (error) {
        console.error('Error syncing remote registry:', error.message);
      }
    }

    return tools;
  }

  /**
   * Discover MCP servers and their tools
   *
   * Scans local MCP config files for configured servers. Server-side
   * tool listing requires a running MCP server; for stdio servers we
   * return the server descriptor, for URL-based servers we attempt a
   * lightweight HTTP listing when the server supports it.
   *
   * @param {object} options - Discovery options
   * @returns {Promise<Array>} - List of MCP servers/tools
   */
  async _discoverMCP(options = {}) {
    const scan = await scanMCPConfigs({
      cwd: options.cwd,
      dirs: options.dirs
    });

    const result = [];

    for (const server of scan.servers) {
      result.push({
        name: server.name,
        desc: `MCP server: ${server.name}`,
        args: '',
        source: 'mcp',
        server: {
          command: server.command,
          args: server.args,
          env: server.env,
          url: server.url,
          transport: server.transport
        },
        configFile: server.sourceFile
      });
    }

    return result;
  }

  /**
   * Dynamically load tools from an MCP config file
   *
   * @param {string} configPath - Path to config file
   * @returns {Promise<Array>} - Loaded tool definitions
   */
  async loadToolsFromConfig(configPath) {
    const tools = await loadToolsFromConfigFile(configPath);
    const loaded = tools.map(tool => ({
      ...tool,
      source: tool.source || 'mcp'
    }));

    for (const tool of loaded) {
      this.tools.set(tool.name, tool);
      this.sources.set(tool.name, 'mcp-config');
    }

    return loaded;
  }

  /**
   * Dynamically load tools from the registry
   *
   * @param {string} name - Tool name in the registry
   * @returns {Promise<object|null>} - Loaded tool or null
   */
  async loadToolFromRegistry(name) {
    const entry = await this.registry.get(name);
    if (!entry) {
      return null;
    }

    const tool = {
      name: entry.name,
      desc: entry.description || entry.desc || '',
      args: entry.args || '',
      source: entry.source || 'registry',
      endpoint: entry.endpoint || null,
      tags: entry.tags || []
    };

    this.tools.set(tool.name, tool);
    this.sources.set(tool.name, 'registry');
    return tool;
  }

  /**
   * Find the primary MCP config file
   *
   * @param {object} options - Search options
   * @returns {Promise<string|null>} - Config file path or null
   */
  async findConfigFile(options = {}) {
    return findMCPConfigFile(options);
  }

  /**
   * Deduplicate tools by name
   *
   * @param {Array} tools - List of tools
   * @returns {Array} - Deduplicated tools
   */
  _deduplicateTools(tools) {
    const seen = new Set();
    const unique = [];

    for (const tool of tools) {
      if (!seen.has(tool.name)) {
        seen.add(tool.name);
        unique.push(tool);
      }
    }

    return unique;
  }

  /**
   * Get all discovered tools
   *
   * @returns {Array} - List of all tools
   */
  getAllTools() {
    return Array.from(this.tools.values());
  }

  /**
   * Get tool by name
   *
   * @param {string} name - Tool name
   * @returns {object|null} - Tool definition or null
   */
  getTool(name) {
    return this.tools.get(name) || null;
  }

  /**
   * Search tools by keyword
   *
   * @param {string} keyword - Search keyword
   * @returns {Array} - Matching tools
   */
  searchTools(keyword) {
    const lowerKeyword = keyword.toLowerCase();
    const results = [];

    for (const tool of this.tools.values()) {
      const desc = tool.desc || tool.description || '';
      if (
        tool.name.toLowerCase().includes(lowerKeyword) ||
        desc.toLowerCase().includes(lowerKeyword)
      ) {
        results.push(tool);
      }
    }

    return results;
  }

  /**
   * Get tools by source
   *
   * @param {string} source - Tool source
   * @returns {Array} - Tools from source
   */
  getToolsBySource(source) {
    return Array.from(this.tools.values()).filter(t => t.source === source);
  }

  /**
   * Get discovery statistics
   *
   * @returns {object} - Statistics
   */
  getStatistics() {
    const tools = this.getAllTools();
    const bySource = {};

    for (const tool of tools) {
      bySource[tool.source] = (bySource[tool.source] || 0) + 1;
    }

    return {
      total: tools.length,
      bySource,
      sources: Object.keys(bySource),
      mcpServers: Array.from(this.sources.keys())
        .filter(key => key.startsWith('server:'))
        .length,
      lastSync: this.lastSync || null
    };
  }

  /**
   * Clear discovered tools
   */
  clear() {
    this.tools.clear();
    this.sources.clear();
    this.lastSync = null;
  }
}

export default ToolDiscovery;
