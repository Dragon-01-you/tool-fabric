/**
 * Unified Format Converter
 * 
 * Converts various tool formats (MCP, OpenAPI, etc.) to a unified,
 * lightweight format that reduces token consumption by 90%+.
 * 
 * Unified format:
 * {
 *   name: "tool_name",
 *   desc: "Short description",
 *   args: "param1:type, param2?:type, param3:type",
 *   source: "mcp|openapi|cli",
 *   endpoint: { path, method, baseUrl } // optional
 * }
 */

export class UnifiedConverter {
  constructor(options = {}) {
    this.options = {
      maxDescriptionLength: 50,
      includeRaw: false,
      ...options
    };
  }

  /**
   * Convert tool schema to unified format
   * 
   * @param {string} format - Source format (mcp, openapi, etc.)
   * @param {object} schema - Tool schema
   * @returns {object} - Unified tool schema
   * 
   * @example
   * // MCP format (before: ~1000 tokens)
   * const mcpSchema = {
   *   name: "github_create_pr",
   *   description: "Create a pull request in a GitHub repository",
   *   inputSchema: {
   *     type: "object",
   *     properties: {
   *       repo: { type: "string", description: "Repository name" },
   *       title: { type: "string", description: "PR title" },
   *       body: { type: "string", description: "PR body" }
   *     },
   *     required: ["repo", "title"]
   *   }
   * };
   * 
   * // Unified format (after: ~100 tokens)
   * // {
   * //   name: "github_create_pr",
   * //   desc: "Create a pull request in a GitHub repository",
   * //   args: "repo:str, title:str, body?:str",
   * //   source: "mcp"
   * // }
   */
  convert(format, schema) {
    if (!schema || typeof schema !== 'object') {
      throw new Error('Invalid schema: must be an object');
    }

    switch (format.toLowerCase()) {
      case 'mcp':
        return this._convertMCP(schema);
      case 'openapi':
        return this._convertOpenAPI(schema);
      case 'cli':
        return this._convertCLI(schema);
      default:
        return this._convertGeneric(schema);
    }
  }

  /**
   * Convert multiple schemas
   * 
   * @param {string} format - Source format
   * @param {Array} schemas - Array of schemas
   * @returns {Array} - Array of unified schemas
   */
  convertMultiple(format, schemas) {
    if (!Array.isArray(schemas)) {
      throw new Error('Invalid input: must be an array');
    }

    return schemas.map(schema => this.convert(format, schema));
  }

  /**
   * Convert MCP schema to unified format
   * 
   * @param {object} mcpSchema - MCP tool schema
   * @returns {object} - Unified tool schema
   */
  _convertMCP(mcpSchema) {
    const { name, description, inputSchema, parameters } = mcpSchema;

    if (!name) {
      throw new Error('Invalid MCP schema: missing name');
    }

    // Support both raw MCP schemas (inputSchema: JSON Schema) and
    // pre-parsed definitions (parameters: array produced by MCPParser).
    const parsedParameters = Array.isArray(parameters)
      ? parameters
      : this._extractParameters(inputSchema);
    const argsString = this._buildArgsString(parsedParameters);

    // Only include parameters if includeRaw is true (for debugging)
    // Otherwise, use the compact args string
    const result = {
      name,
      desc: this._truncateDescription(description || ''),
      args: argsString,
      source: 'mcp'
    };

    if (this.options.includeRaw) {
      result.parameters = parsedParameters;
      result.raw = mcpSchema;
    }

    return result;
  }

  /**
   * Convert OpenAPI schema to unified format
   * 
   * @param {object} openapiSchema - OpenAPI tool schema
   * @returns {object} - Unified tool schema
   */
  _convertOpenAPI(openapiSchema) {
    const { name, description, parameters, endpoint } = openapiSchema;

    if (!name) {
      throw new Error('Invalid OpenAPI schema: missing name');
    }

    const argsString = this._buildArgsString(parameters || []);

    const result = {
      name,
      desc: this._truncateDescription(description || ''),
      args: argsString,
      source: 'openapi',
      endpoint: endpoint || null
    };

    if (this.options.includeRaw) {
      result.parameters = parameters || [];
      result.raw = openapiSchema;
    }

    return result;
  }

  /**
   * Convert CLI schema to unified format
   * 
   * @param {object} cliSchema - CLI tool schema
   * @returns {object} - Unified tool schema
   */
  _convertCLI(cliSchema) {
    const { name, description, command, args } = cliSchema;

    if (!name) {
      throw new Error('Invalid CLI schema: missing name');
    }

    return {
      name,
      desc: this._truncateDescription(description || ''),
      args: args || '',
      source: 'cli',
      command: command || '',
      ...(this.options.includeRaw ? { raw: cliSchema } : {})
    };
  }

  /**
   * Convert generic schema to unified format
   * 
   * @param {object} schema - Generic tool schema
   * @returns {object} - Unified tool schema
   */
  _convertGeneric(schema) {
    const { name, description, parameters } = schema;

    if (!name) {
      throw new Error('Invalid schema: missing name');
    }

    const argsString = this._buildArgsString(parameters || []);

    const result = {
      name,
      desc: this._truncateDescription(description || ''),
      args: argsString,
      source: 'generic'
    };

    if (this.options.includeRaw) {
      result.parameters = parameters || [];
      result.raw = schema;
    }

    return result;
  }

  /**
   * Extract parameters from JSON Schema
   * 
   * @param {object} inputSchema - JSON Schema
   * @returns {Array} - Array of parameter definitions
   */
  _extractParameters(inputSchema) {
    if (!inputSchema || typeof inputSchema !== 'object') {
      return [];
    }

    const { properties, required = [] } = inputSchema;

    if (!properties || typeof properties !== 'object') {
      return [];
    }

    return Object.entries(properties).map(([name, schema]) => ({
      name,
      type: this._mapType(schema.type),
      required: required.includes(name),
      description: schema.description || '',
      default: schema.default,
      enum: schema.enum
    }));
  }

  /**
   * Map JSON Schema type to simplified type
   * 
   * @param {string} type - JSON Schema type
   * @returns {string} - Simplified type
   */
  _mapType(type) {
    const typeMap = {
      'string': 'str',
      'str': 'str',
      'number': 'num',
      'num': 'num',
      'integer': 'int',
      'int': 'int',
      'boolean': 'bool',
      'bool': 'bool',
      'array': 'arr',
      'arr': 'arr',
      'object': 'obj',
      'obj': 'obj',
      'null': 'null'
    };

    return typeMap[type] || 'any';
  }

  /**
   * Build arguments string from parameters
   * 
   * @param {Array} parameters - Array of parameter definitions
   * @returns {string} - Arguments string
   * 
   * @example
   * // Input: [{ name: 'repo', type: 'str', required: true }, { name: 'body', type: 'str', required: false }]
   * // Output: "repo:str, body?:str"
   */
  _buildArgsString(parameters) {
    if (!Array.isArray(parameters) || parameters.length === 0) {
      return '';
    }

    return parameters
      .map(param => {
        const requiredMark = param.required ? '' : '?';
        // Normalize to compact types (string -> str, number -> num, ...)
        const type = this._mapType(param.type);
        return `${param.name}${requiredMark}:${type}`;
      })
      .join(', ');
  }

  /**
   * Truncate description to max length
   * 
   * @param {string} description - Description text
   * @returns {string} - Truncated description
   */
  _truncateDescription(description) {
    if (!description) {
      return '';
    }

    const maxLength = this.options.maxDescriptionLength;

    if (description.length <= maxLength) {
      return description;
    }

    return description.substring(0, maxLength - 3) + '...';
  }

  /**
   * Calculate token savings
   * 
   * @param {object} originalSchema - Original schema
   * @param {object} unifiedSchema - Unified schema
   * @returns {object} - Token savings statistics
   */
  calculateTokenSavings(originalSchema, unifiedSchema) {
    const originalTokens = this._estimateTokens(JSON.stringify(originalSchema));
    const unifiedTokens = this._estimateTokens(JSON.stringify(unifiedSchema));
    const savings = originalTokens - unifiedTokens;
    const savingsPercent = (savings / originalTokens) * 100;

    return {
      originalTokens,
      unifiedTokens,
      savings,
      savingsPercent: Math.round(savingsPercent * 100) / 100
    };
  }

  /**
   * Estimate token count for a string
   * 
   * @param {string} text - Text to estimate
   * @returns {number} - Estimated token count
   */
  _estimateTokens(text) {
    if (!text) {
      return 0;
    }

    // Rough estimation: 1 token ≈ 4 characters for English
    // This is a simplified estimation
    return Math.ceil(text.length / 4);
  }

  /**
   * Check if schema is already in unified format
   * 
   * @param {object} schema - Schema to check
   * @returns {boolean} - True if unified format
   */
  isUnifiedFormat(schema) {
    if (!schema || typeof schema !== 'object') {
      return false;
    }

    return (
      typeof schema.name === 'string' &&
      typeof schema.desc === 'string' &&
      typeof schema.args === 'string' &&
      typeof schema.source === 'string'
    );
  }

  /**
   * Get format statistics
   * 
   * @param {Array} schemas - Array of schemas
   * @returns {object} - Format statistics
   */
  getFormatStatistics(schemas) {
    if (!Array.isArray(schemas)) {
      return {};
    }

    const stats = {
      total: schemas.length,
      bySource: {},
      totalTokens: 0,
      averageTokens: 0
    };

    for (const schema of schemas) {
      const source = schema.source || 'unknown';
      stats.bySource[source] = (stats.bySource[source] || 0) + 1;
      stats.totalTokens += this._estimateTokens(JSON.stringify(schema));
    }

    stats.averageTokens = Math.round(stats.totalTokens / stats.total);

    return stats;
  }
}