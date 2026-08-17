/**
 * MCP (Model Context Protocol) Parser
 * 
 * Parses MCP tool schemas and converts them to unified format.
 * MCP tools typically have:
 * - name: string
 * - description: string
 * - inputSchema: JSON Schema object
 */

export class MCPParser {
  /**
   * Parse MCP tool schema
   * 
   * @param {object} mcpSchema - MCP tool schema
   * @returns {object} - Parsed tool definition
   * 
   * @example
   * const mcpSchema = {
   *   name: "github_create_pr",
   *   description: "Create a pull request",
   *   inputSchema: {
   *     type: "object",
   *     properties: {
   *       repo: { type: "string", description: "Repository name" },
   *       title: { type: "string", description: "PR title" }
   *     },
   *     required: ["repo", "title"]
   *   }
   * };
   * 
   * const parsed = parser.parse(mcpSchema);
   * // Returns:
   * // {
   * //   name: "github_create_pr",
   * //   description: "Create a pull request",
   * //   parameters: [
   * //     { name: "repo", type: "string", required: true, description: "Repository name" },
   * //     { name: "title", type: "string", required: true, description: "PR title" }
   * //   ]
   * // }
   */
  parse(mcpSchema) {
    if (!mcpSchema || typeof mcpSchema !== 'object') {
      throw new Error('Invalid MCP schema: must be an object');
    }

    const { name, description, inputSchema } = mcpSchema;

    if (!name || typeof name !== 'string') {
      throw new Error('Invalid MCP schema: missing or invalid name');
    }

    // Parse input schema
    const parameters = this._parseInputSchema(inputSchema || {});

    return {
      name,
      description: description || '',
      parameters,
      source: 'mcp',
      raw: mcpSchema
    };
  }

  /**
   * Parse MCP input schema
   * 
   * @param {object} inputSchema - JSON Schema object
   * @returns {Array} - Array of parameter definitions
   */
  _parseInputSchema(inputSchema) {
    if (!inputSchema || typeof inputSchema !== 'object') {
      return [];
    }

    const { properties, required = [] } = inputSchema;

    if (!properties || typeof properties !== 'object') {
      return [];
    }

    return Object.entries(properties).map(([name, schema]) => ({
      name,
      type: schema.type || 'any',
      required: required.includes(name),
      description: schema.description || '',
      default: schema.default,
      enum: schema.enum,
      items: schema.items,
      properties: schema.properties
    }));
  }

  /**
   * Parse multiple MCP tools
   * 
   * @param {Array} mcpTools - Array of MCP tool schemas
   * @returns {Array} - Array of parsed tool definitions
   */
  parseMultiple(mcpTools) {
    if (!Array.isArray(mcpTools)) {
      throw new Error('Invalid input: must be an array');
    }

    return mcpTools.map(tool => this.parse(tool));
  }

  /**
   * Parse MCP server configuration
   * 
   * @param {object} config - MCP server configuration
   * @returns {Array} - Array of parsed tool definitions
   */
  parseServerConfig(config) {
    if (!config || typeof config !== 'object') {
      throw new Error('Invalid config: must be an object');
    }

    const { tools } = config;

    if (!Array.isArray(tools)) {
      throw new Error('Invalid config: missing tools array');
    }

    return this.parseMultiple(tools);
  }

  /**
   * Check if a schema is MCP format
   * 
   * @param {object} schema - Schema to check
   * @returns {boolean} - True if MCP format
   */
  isMCPFormat(schema) {
    if (!schema || typeof schema !== 'object') {
      return false;
    }

    return (
      typeof schema.name === 'string' &&
      (schema.inputSchema !== undefined || schema.description !== undefined)
    );
  }

  /**
   * Extract tool name from MCP schema
   * 
   * @param {object} mcpSchema - MCP tool schema
   * @returns {string} - Tool name
   */
  getToolName(mcpSchema) {
    if (!mcpSchema || typeof mcpSchema.name !== 'string') {
      throw new Error('Invalid MCP schema: missing name');
    }

    return mcpSchema.name;
  }

  /**
   * Get tool description from MCP schema
   * 
   * @param {object} mcpSchema - MCP tool schema
   * @returns {string} - Tool description
   */
  getToolDescription(mcpSchema) {
    if (!mcpSchema || typeof mcpSchema !== 'object') {
      return '';
    }

    return mcpSchema.description || '';
  }
}