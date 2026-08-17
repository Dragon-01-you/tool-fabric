/**
 * OpenAPI Parser
 * 
 * Parses OpenAPI/Swagger specifications and extracts tool definitions.
 * Supports OpenAPI 3.0 and Swagger 2.0.
 */

export class OpenAPIParser {
  constructor() {
    this.spec = null;
    this.baseUrl = '';
  }

  /**
   * Parse OpenAPI specification
   * 
   * @param {object|string} spec - OpenAPI spec (object or YAML/JSON string)
   * @returns {Array} - Array of parsed tool definitions
   * 
   * @example
   * const spec = {
   *   openapi: '3.0.0',
   *   info: { title: 'My API', version: '1.0.0' },
   *   servers: [{ url: 'https://api.example.com' }],
   *   paths: {
   *     '/users': {
   *       post: {
   *         operationId: 'createUser',
   *         summary: 'Create a new user',
   *         requestBody: {
   *           content: {
   *             'application/json': {
   *               schema: {
   *                 type: 'object',
   *                 properties: {
   *                   name: { type: 'string' },
   *                   email: { type: 'string' }
   *                 },
   *                 required: ['name', 'email']
   *               }
   *             }
   *           }
   *         }
   *       }
   *     }
   *   }
   * };
   * 
   * const parser = new OpenAPIParser();
   * const tools = parser.parse(spec);
   */
  parse(spec) {
    if (typeof spec === 'string') {
      spec = this._parseSpecString(spec);
    }

    if (!spec || typeof spec !== 'object') {
      throw new Error('Invalid OpenAPI spec: must be an object or JSON/YAML string');
    }

    this.spec = spec;
    this.baseUrl = this._extractBaseUrl(spec);

    return this._extractTools(spec);
  }

  /**
   * Parse spec string (JSON or YAML)
   * 
   * @param {string} specString - JSON or YAML string
   * @returns {object} - Parsed spec object
   */
  _parseSpecString(specString) {
    try {
      // Try JSON first
      return JSON.parse(specString);
    } catch {
      // Try YAML
      try {
        // Simple YAML parser for basic specs
        // For production, use a proper YAML parser
        const parsed = this._parseSimpleYAML(specString);
        if (parsed === null || Object.keys(parsed).length === 0) {
          throw new Error('empty spec');
        }
        return parsed;
      } catch {
        throw new Error('Invalid spec: unable to parse as JSON or YAML');
      }
    }
  }

  /**
   * Simple YAML parser for basic specs
   * 
   * @param {string} yaml - YAML string
   * @returns {object} - Parsed object
   */
  _parseSimpleYAML(yaml) {
    // This is a simplified YAML parser
    // For production, use a proper YAML parser library
    const lines = yaml.split('\n');
    const result = {};

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const match = trimmed.match(/^(\w+):\s*(.*)$/);
      if (match) {
        const [, key, value] = match;
        if (value) {
          result[key] = value;
        }
      }
    }

    return result;
  }

  /**
   * Extract base URL from spec
   * 
   * @param {object} spec - OpenAPI spec
   * @returns {string} - Base URL
   */
  _extractBaseUrl(spec) {
    // OpenAPI 3.0
    if (spec.servers && spec.servers.length > 0) {
      return spec.servers[0].url || '';
    }

    // Swagger 2.0
    if (spec.host) {
      const scheme = (spec.schemes && spec.schemes[0]) || 'https';
      const basePath = spec.basePath || '';
      return `${scheme}://${spec.host}${basePath}`;
    }

    return '';
  }

  /**
   * Extract tools from spec
   * 
   * @param {object} spec - OpenAPI spec
   * @returns {Array} - Array of parsed tool definitions
   */
  _extractTools(spec) {
    const tools = [];
    const paths = spec.paths || {};

    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (this._isOperation(method)) {
          const tool = this._parseOperation(path, method, operation);
          if (tool) {
            tools.push(tool);
          }
        }
      }
    }

    return tools;
  }

  /**
   * Check if method is an operation
   * 
   * @param {string} method - HTTP method
   * @returns {boolean} - True if operation
   */
  _isOperation(method) {
    const operations = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];
    return operations.includes(method.toLowerCase());
  }

  /**
   * Parse operation to tool definition
   * 
   * @param {string} path - API path
   * @param {string} method - HTTP method
   * @param {object} operation - Operation object
   * @returns {object|null} - Parsed tool definition or null
   */
  _parseOperation(path, method, operation) {
    if (!operation || typeof operation !== 'object') {
      return null;
    }

    const name = operation.operationId || this._generateOperationId(path, method);
    const description = operation.summary || operation.description || '';
    const parameters = this._extractParameters(operation);
    const requestBody = this._extractRequestBody(operation);

    return {
      name,
      description,
      parameters: [...parameters, ...requestBody],
      endpoint: {
        path,
        method: method.toUpperCase(),
        baseUrl: this.baseUrl
      },
      source: 'openapi',
      raw: operation
    };
  }

  /**
   * Generate operation ID from path and method
   * 
   * @param {string} path - API path
   * @param {string} method - HTTP method
   * @returns {string} - Generated operation ID
   */
  _generateOperationId(path, method) {
    // Convert /users/{id} to users_id
    const cleanPath = path
      .replace(/^\//, '')
      .replace(/\{([^}]+)\}/g, '$1')
      .replace(/\//g, '_');

    return `${method}_${cleanPath}`;
  }

  /**
   * Extract parameters from operation
   * 
   * @param {object} operation - Operation object
   * @returns {Array} - Array of parameter definitions
   */
  _extractParameters(operation) {
    const parameters = operation.parameters || [];

    return parameters
      .filter(param => param.in === 'query' || param.in === 'path' || param.in === 'header')
      .map(param => ({
        name: param.name,
        type: param.schema?.type || 'string',
        required: param.required || false,
        description: param.description || '',
        in: param.in,
        default: param.schema?.default,
        enum: param.schema?.enum
      }));
  }

  /**
   * Extract request body parameters
   * 
   * @param {object} operation - Operation object
   * @returns {Array} - Array of parameter definitions
   */
  _extractRequestBody(operation) {
    const requestBody = operation.requestBody;
    if (!requestBody || !requestBody.content) {
      return [];
    }

    const content = requestBody.content;
    const jsonContent = content['application/json'] || content['*/*'];

    if (!jsonContent || !jsonContent.schema) {
      return [];
    }

    return this._parseSchema(jsonContent.schema, requestBody.required || false);
  }

  /**
   * Parse JSON Schema to parameter definitions
   * 
   * @param {object} schema - JSON Schema
   * @param {boolean} parentRequired - Whether parent is required
   * @returns {Array} - Array of parameter definitions
   */
  _parseSchema(schema, parentRequired = false) {
    if (!schema || typeof schema !== 'object') {
      return [];
    }

    const { type, properties, required = [], items, oneOf, anyOf, allOf } = schema;

    // Handle object type
    if (type === 'object' && properties) {
      return Object.entries(properties).map(([name, propSchema]) => ({
        name,
        type: propSchema.type || 'any',
        required: required.includes(name) || parentRequired,
        description: propSchema.description || '',
        default: propSchema.default,
        enum: propSchema.enum,
        items: propSchema.items,
        properties: propSchema.properties
      }));
    }

    // Handle array type
    if (type === 'array' && items) {
      return [{
        name: 'items',
        type: 'array',
        required: parentRequired,
        description: schema.description || '',
        items: items
      }];
    }

    // Handle oneOf, anyOf, allOf
    if (oneOf || anyOf || allOf) {
      const schemas = oneOf || anyOf || allOf;
      return schemas.flatMap(s => this._parseSchema(s, parentRequired));
    }

    return [];
  }

  /**
   * Check if spec is OpenAPI format
   * 
   * @param {object} spec - Spec to check
   * @returns {boolean} - True if OpenAPI format
   */
  isOpenAPIFormat(spec) {
    if (!spec || typeof spec !== 'object') {
      return false;
    }

    return (
      spec.openapi !== undefined ||
      spec.swagger !== undefined ||
      (spec.paths !== undefined && typeof spec.paths === 'object')
    );
  }

  /**
   * Get spec version
   * 
   * @param {object} spec - OpenAPI spec
   * @returns {string} - Spec version
   */
  getVersion(spec) {
    if (!spec || typeof spec !== 'object') {
      return 'unknown';
    }

    return spec.openapi || spec.swagger || 'unknown';
  }

  /**
   * Get spec info
   * 
   * @param {object} spec - OpenAPI spec
   * @returns {object} - Spec info
   */
  getInfo(spec) {
    if (!spec || typeof spec !== 'object') {
      return {};
    }

    return spec.info || {};
  }
}