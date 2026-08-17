/**
 * Tool Fabric - Universal Tool Adapter Layer
 * 
 * Connect any tool with one line of code.
 * Supports MCP, OpenAPI, CLI, and more.
 * 
 * Version 1.0 adds:
 *   - Smart connectivity (local MCP config scanning, remote registry,
 *     auto tool registration and dynamic loading)
 *   - Performance (schema cache, batch calls, monitoring)
 *   - Smart routing (task-tool matching, recommendations, usage stats)
 *   - Tool marketplace prototype (registry, search, install)
 */

import { UnifiedConverter } from './converters/unified.js';
import { Connector } from './connectors/connector.js';
import { ToolDiscovery } from './discovery/discovery.js';
import { ToolRegistry } from './registry/tool-registry.js';
import { Recommender } from './router/recommender.js';

// Export main components
export { MCPParser } from './parsers/mcp.js';
export { OpenAPIParser } from './parsers/openapi.js';
export { GraphQLParser } from './parsers/graphql.js';
export { GRPCParser } from './parsers/grpc.js';
export { UnifiedConverter } from './converters/unified.js';
export { Connector } from './connectors/connector.js';
export { ToolDiscovery } from './discovery/discovery.js';
export { SchemaCache, computeSchemaKey, hashString } from './cache/schema-cache.js';
export { PerformanceMonitor } from './performance/monitor.js';
export { TokenUsageTracker, estimateTokens } from './performance/token-usage.js';
export { ToolRegistry } from './registry/tool-registry.js';
export { Recommender, tokenize } from './router/recommender.js';
export { scanMCPConfigs, findMCPConfigFile, loadToolsFromConfigFile } from './discovery/mcp-config-scanner.js';
export { MCPClient } from './mcp/mcp-client.js';
export { MCPStdioClient, normalizeSpawnCommand } from './mcp/mcp-stdio-client.js';
export { discoverCLITools, KNOWN_CLI_TOOLS, isExecutable } from './discovery/cli-scanner.js';
export { parseArgSpec, buildArgv, runCommand, isCommandAllowed } from './utils/exec.js';
export { serveCatalog } from './registry/serve.js';
export { validateCatalog, validateCatalogEntry, compareVersions } from './registry/validate.js';

/**
 * Main connect function - the primary API for users
 * 
 * @param {string} toolType - Type of tool (mcp, openapi, cli, etc.)
 * @param {object} config - Configuration for the tool
 * @returns {Promise<Connector>} - Connected tool instance
 * 
 * @example
 * // Connect to MCP tool
 * const github = await connect('github', { token: 'xxx' });
 * 
 * // Connect to OpenAPI tool
 * const jira = await connect('jira', { 
 *   url: 'https://jira.example.com',
 *   token: 'xxx' 
 * });
 * 
 * // Use the tool
 * await github.create_pr({
 *   repo: 'my-repo',
 *   title: 'New PR',
 *   body: 'PR description'
 * });
 */
export async function connect(toolType, config = {}) {
  const connector = new Connector(config.connector || {});
  await connector.connect(toolType, config);
  return connector;
}

/**
 * Discover available tools
 * 
 * @param {object} options - Discovery options
 * @param {Array<string>} [options.sources=['local']] - Sources: local, registry, mcp
 * @param {string} [options.registryUrl] - Remote registry URL
 * @returns {Promise<Array>} - List of discovered tools
 * 
 * @example
 * const tools = await discoverTools({
 *   sources: ['local', 'registry'],
 *   registryUrl: 'https://registry.toolfabric.dev'
 * });
 */
export async function discoverTools(options = {}) {
  const discovery = new ToolDiscovery();
  return await discovery.discover(options);
}

/**
 * Convert tool schema to unified format
 * 
 * @param {string} format - Source format (mcp, openapi, etc.)
 * @param {object} schema - Tool schema
 * @returns {object} - Unified tool schema
 */
export function convertSchema(format, schema) {
  const converter = new UnifiedConverter();
  return converter.convert(format, schema);
}

/**
 * Create a tool registry (local + remote)
 * 
 * @param {object} options - Registry options
 * @returns {ToolRegistry} - Tool registry instance
 * 
 * @example
 * const registry = createRegistry();
 * await registry.register({ name: 'my_tool', description: '...' });
 */
export function createRegistry(options = {}) {
  return new ToolRegistry(options);
}

/**
 * Recommend tools for a task
 * 
 * @param {string} task - Natural-language task description
 * @param {Array<object>} tools - Candidate tools
 * @param {object} options - Recommendation options
 * @returns {Array<object>} - Ranked recommendations
 * 
 * @example
 * const picks = recommendTools('create a pull request on github', tools);
 */
export function recommendTools(task, tools, options = {}) {
  const recommender = new Recommender();
  return recommender.recommend(task, tools, options);
}

// Version
export const VERSION = '1.0.0';
