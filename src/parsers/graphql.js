/**
 * GraphQL Parser
 *
 * Parses GraphQL SDL (Schema Definition Language) into unified tool
 * definitions. Each field of the Query / Mutation root types becomes a
 * tool whose parameters are the field's arguments.
 *
 * Supported SDL features:
 *   - type Query / type Mutation root blocks
 *   - field arguments with scalar + input object types
 *   - descriptions (""" ... """ or # comments) for fields
 *   - optionality via `!` (non-null => required)
 *   - list types `[T]`
 *
 * Example:
 *   type Query {
 *     user(id: ID!): User
 *     search(q: String!, limit: Int = 10): [User]
 *   }
 */

export class GraphQLParser {
  /**
   * Parse GraphQL SDL into tool definitions.
   *
   * @param {string|object} sdl - SDL string, or { typeDefs } object
   * @returns {Array<object>} - Parsed tool definitions
   *
   * @example
   * const parser = new GraphQLParser();
   * const tools = parser.parse(`
   *   type Query {
   *     "Get a user by id"
   *     user(id: ID!): User
   *   }
   * `);
   */
  parse(sdl) {
    const text = this._normalizeSDL(sdl);
    const roots = this._extractRootTypes(text);

    const tools = [];

    for (const root of roots) {
      const fields = this._parseFields(root.body);
      for (const field of fields) {
        const parameters = (field.args || []).map(arg => ({
          name: arg.name,
          type: this._mapType(arg.type),
          required: arg.required,
          description: arg.description || '',
          default: arg.default
        }));

        tools.push({
          name: field.name,
          description: field.description || `${root.kind} field: ${field.name}`,
          parameters,
          source: 'graphql',
          graphql: {
            operation: root.kind.toLowerCase(),
            field: field.name,
            returnType: field.returnType
          }
        });
      }
    }

    return tools;
  }

  /**
   * Parse multiple SDL documents.
   *
   * @param {Array<string|object>} sdlList - Array of SDL documents
   * @returns {Array<object>} - Array of parsed tool definitions
   */
  parseMultiple(sdlList) {
    if (!Array.isArray(sdlList)) {
      throw new Error('Invalid input: must be an array');
    }
    return sdlList.flatMap(doc => this.parse(doc));
  }

  /**
   * Check whether a schema is GraphQL SDL.
   *
   * @param {any} schema - Schema to check
   * @returns {boolean} - True when it looks like GraphQL SDL
   */
  isGraphQLFormat(schema) {
    if (typeof schema === 'string') {
      return /type\s+(Query|Mutation)\s*\{/.test(schema);
    }
    if (schema && typeof schema === 'object') {
      return typeof schema.typeDefs === 'string' && /type\s+(Query|Mutation)\s*\{/.test(schema.typeDefs);
    }
    return false;
  }

  /**
   * Normalize the input into a plain SDL string.
   *
   * @param {string|object} sdl - Input SDL
   * @returns {string} - SDL string
   * @private
   */
  _normalizeSDL(sdl) {
    let text = sdl;
    if (sdl && typeof sdl === 'object') {
      text = sdl.typeDefs || sdl.sdl || sdl.schema || '';
    }
    if (typeof text !== 'string') {
      throw new Error('Invalid GraphQL SDL: expected a string or { typeDefs } object');
    }
    return text;
  }

  /**
   * Extract the Query / Mutation root type blocks.
   *
   * @param {string} text - SDL text
   * @returns {Array<{kind: string, body: string}>} - Root blocks
   * @private
   */
  _extractRootTypes(text) {
    const roots = [];
    // Tolerate directives between the type name and the brace
    // (e.g. `type Query @cacheControl(maxAge: 60) {`), and never match
    // `extend type Query` / `input Query` blocks.
    const rootRe = /(?<!extend\s)(?<!input\s)type\s+(Query|Mutation|Subscription)\b[^{]*\{/g;
    let match;

    while ((match = rootRe.exec(text)) !== null) {
      const kind = match[1];
      const openBrace = match.index + match[0].length - 1; // position of '{'
      const body = this._readBalanced(text, openBrace);
      if (body !== null) {
        roots.push({ kind, body });
      }
    }

    return roots;
  }

  /**
   * Read the balanced brace block starting at `openIndex` (the '{').
   *
   * @param {string} text - Full text
   * @param {number} openIndex - Index of the opening brace
   * @returns {string|null} - Block content (without braces) or null
   * @private
   */
  _readBalanced(text, openIndex) {
    let depth = 0;
    for (let i = openIndex; i < text.length; i++) {
      const ch = text[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          return text.slice(openIndex + 1, i);
        }
      }
    }
    return null;
  }

  /**
   * Parse field definitions out of a root block body.
   *
   * @param {string} body - Block body (e.g. fields of `type Query`)
   * @returns {Array<object>} - Parsed fields
   * @private
   */
  _parseFields(body) {
    const fields = [];
    const lines = body.split(/\r?\n/);

    let pendingDescription = '';

    for (const rawLine of lines) {
      const line = rawLine.trim();

      // Description comment (block, quoted, or line comment)
      if (line.startsWith('"""')) {
        pendingDescription = line.replace(/^"""|"""$/g, '').trim();
        continue;
      }
      if (line.startsWith('"') && line.endsWith('"') && line.length > 1) {
        pendingDescription = line.replace(/^"|"$/g, '').trim();
        continue;
      }
      if (line.startsWith('#')) {
        pendingDescription = line.slice(1).trim();
        continue;
      }
      if (line === '') {
        continue;
      }

      // Skip non-field lines (e.g. "extend", directives)
      if (line.startsWith('extend') || line.startsWith('@') || line.startsWith('schema')) {
        continue;
      }

      const field = this._parseFieldLine(line, pendingDescription);
      if (field) {
        fields.push(field);
      }
      pendingDescription = '';
    }

    return fields;
  }

  /**
   * Parse a single field line like `user(id: ID!, limit: Int = 10): User`.
   *
   * @param {string} line - Field line
   * @param {string} description - Pending description
   * @returns {object|null} - Parsed field or null
   * @private
   */
  _parseFieldLine(line, description = '') {
    // Split off the return type at the top-level `:` (outside parens)
    const colonIdx = this._findTopLevel(line, ':');
    if (colonIdx === -1) {
      return null;
    }

    const left = line.slice(0, colonIdx).trim();
    const returnType = line.slice(colonIdx + 1).trim().replace(/!$/, '');

    // left = "fieldName(args)" or "fieldName"
    const parenIdx = left.indexOf('(');
    const name = (parenIdx === -1 ? left : left.slice(0, parenIdx)).trim();
    if (!name || !/^[_A-Za-z][_0-9A-Za-z]*$/.test(name)) {
      return null;
    }

    let args = [];
    if (parenIdx !== -1 && left.endsWith(')')) {
      const argsText = left.slice(parenIdx + 1, -1);
      args = this._parseArgs(argsText);
    }

    return {
      name,
      description,
      args,
      returnType: returnType || ''
    };
  }

  /**
   * Parse argument definitions from the text inside parentheses.
   *
   * @param {string} argsText - e.g. `id: ID!, limit: Int = 10`
   * @returns {Array<object>} - Parsed arguments
   * @private
   */
  _parseArgs(argsText) {
    if (!argsText.trim()) {
      return [];
    }

    const args = [];
    // Split on commas at depth 0 (handles nested [T!]! types)
    const parts = this._splitTopLevel(argsText, ',');

    for (const part of parts) {
      const arg = this._parseArg(part.trim());
      if (arg) {
        args.push(arg);
      }
    }

    return args;
  }

  /**
   * Parse a single argument like `id: ID! = 5`.
   *
   * @param {string} text - Argument text
   * @returns {object|null} - Parsed argument or null
   * @private
   */
  _parseArg(text) {
    if (!text) {
      return null;
    }

    // Default value: `name: Type = value`
    let defaultVal;
    let typePart = text;
    const eqIdx = this._findTopLevel(text, '=');
    if (eqIdx !== -1) {
      defaultVal = text.slice(eqIdx + 1).trim();
      typePart = text.slice(0, eqIdx).trim();
    }

    const colonIdx = typePart.indexOf(':');
    if (colonIdx === -1) {
      return null;
    }

    const name = typePart.slice(0, colonIdx).trim();
    let type = typePart.slice(colonIdx + 1).trim();

    const required = type.endsWith('!');
    if (required) {
      type = type.slice(0, -1);
    }

    if (!name || !type) {
      return null;
    }

    return {
      name,
      type,
      required,
      default: defaultVal !== undefined ? defaultVal : undefined
    };
  }

  /**
   * Split text on a separator character at brace/bracket depth 0.
   *
   * @param {string} text - Text to split
   * @param {string} sep - Separator character
   * @returns {Array<string>} - Parts
   * @private
   */
  _splitTopLevel(text, sep) {
    const parts = [];
    let depth = 0;
    let current = '';

    for (const ch of text) {
      if (ch === '[' || ch === '{' || ch === '(') depth += 1;
      else if (ch === ']' || ch === '}' || ch === ')') depth -= 1;

      if (ch === sep && depth === 0) {
        parts.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) {
      parts.push(current);
    }
    return parts;
  }

  /**
   * Find a character at depth 0.
   *
   * @param {string} text - Text to search
   * @param {string} target - Target character
   * @returns {number} - Index or -1
   * @private
   */
  _findTopLevel(text, target) {
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '[' || ch === '{' || ch === '(') depth += 1;
      else if (ch === ']' || ch === '}' || ch === ')') depth -= 1;
      else if (ch === target && depth === 0) return i;
    }
    return -1;
  }

  /**
   * Map a GraphQL type to the simplified unified type name.
   *
   * @param {string} type - GraphQL type (possibly [List])
   * @returns {string} - Simplified type
   * @private
   */
  _mapType(type) {
    if (!type) return 'any';

    // List type [T]
    if (type.startsWith('[') && type.endsWith(']')) {
      return 'arr';
    }

    switch (type) {
      case 'String': return 'str';
      case 'ID': return 'str';
      case 'Int': return 'int';
      case 'Float': return 'num';
      case 'Boolean': return 'bool';
      default: return 'obj';
    }
  }
}

export default GraphQLParser;
