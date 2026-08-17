/**
 * gRPC (Protocol Buffers) Parser
 *
 * Parses proto3 definitions into unified tool definitions. Each RPC
 * method of a service becomes a tool whose parameters are the fields of
 * the request message.
 *
 * Supported proto3 features:
 *   - service blocks with rpc methods (unary + streaming)
 *   - message definitions with scalar / repeated / map fields
 *   - nested message references (best-effort resolution)
 *   - oneof fields
 *   - comments as descriptions
 *
 * Example:
 *   service Greeter {
 *     rpc SayHello (HelloRequest) returns (HelloReply);
 *   }
 *   message HelloRequest {
 *     string name = 1;
 *     int32 age = 2;
 *   }
 */

export class GRPCParser {
  /**
   * Parse proto3 content into tool definitions.
   *
   * @param {string|object} proto - Proto3 content, or { content } / { proto } object
   * @param {object} options - Parser options
   * @param {boolean} [options.includeServerStreaming=true] - Include server-streaming RPCs
   * @returns {Array<object>} - Parsed tool definitions
   *
   * @example
   * const parser = new GRPCParser();
   * const tools = parser.parse(`
   *   service Greeter {
   *     rpc SayHello (HelloRequest) returns (HelloReply);
   *   }
   *   message HelloRequest { string name = 1; }
   * `);
   */
  parse(proto, options = {}) {
    const text = this._normalizeProto(proto);
    const messages = this._extractMessages(text);
    const services = this._extractServices(text);

    const tools = [];

    for (const service of services) {
      for (const rpc of service.rpcs) {
        if (rpc.serverStreaming && options.includeServerStreaming === false) {
          continue;
        }

        const requestMsg = messages.get(rpc.requestType);
        const parameters = requestMsg
          ? requestMsg.fields.map(field => ({
              name: field.name,
              type: field.type,
              required: field.required,
              description: field.description || ''
            }))
          : [];

        tools.push({
          name: `${service.name}_${rpc.name}`,
          description: rpc.description || `gRPC ${service.name}.${rpc.name}`,
          parameters,
          source: 'grpc',
          grpc: {
            service: service.name,
            method: rpc.name,
            requestType: rpc.requestType,
            responseType: rpc.responseType,
            clientStreaming: rpc.clientStreaming,
            serverStreaming: rpc.serverStreaming
          }
        });
      }
    }

    return tools;
  }

  /**
   * Parse multiple proto documents.
   *
   * @param {Array<string|object>} protoList - Array of proto documents
   * @returns {Array<object>} - Array of parsed tool definitions
   */
  parseMultiple(protoList) {
    if (!Array.isArray(protoList)) {
      throw new Error('Invalid input: must be an array');
    }
    return protoList.flatMap(doc => this.parse(doc));
  }

  /**
   * Check whether a schema is proto3 content.
   *
   * @param {any} schema - Schema to check
   * @returns {boolean} - True when it looks like protobuf definitions
   */
  isGRPCFormat(schema) {
    if (typeof schema !== 'string' && !(schema && typeof schema === 'object')) {
      return false;
    }
    const text = this._normalizeProto(schema);
    return /service\s+\w+\s*\{/.test(text) && /rpc\s+\w+/.test(text);
  }

  /**
   * Normalize the input into a plain proto string.
   *
   * @param {string|object} proto - Input proto
   * @returns {string} - Proto string
   * @private
   */
  _normalizeProto(proto) {
    let text = proto;
    if (proto && typeof proto === 'object') {
      text = proto.content || proto.proto || proto.source || '';
    }
    if (typeof text !== 'string') {
      throw new Error('Invalid proto: expected a string or { content } object');
    }
    return text;
  }

  /**
   * Extract message definitions into a map (name -> { fields }).
   *
   * @param {string} text - Proto text
   * @returns {Map<string, object>} - message name -> parsed message
   * @private
   */
  _extractMessages(text) {
    const messages = new Map();
    const msgRe = /message\s+(\w+)\s*\{/g;
    let match;

    while ((match = msgRe.exec(text)) !== null) {
      const name = match[1];
      const openBrace = match.index + match[0].length - 1;
      const body = this._readBalanced(text, openBrace);
      if (body === null) continue;

      messages.set(name, {
        name,
        fields: this._parseMessageFields(body)
      });
    }

    return messages;
  }

  /**
   * Extract service definitions with their RPC methods.
   *
   * @param {string} text - Proto text
   * @returns {Array<object>} - Parsed services
   * @private
   */
  _extractServices(text) {
    const services = [];
    const svcRe = /service\s+(\w+)\s*\{/g;
    let match;

    while ((match = svcRe.exec(text)) !== null) {
      const name = match[1];
      const openBrace = match.index + match[0].length - 1;
      const body = this._readBalanced(text, openBrace);
      if (body === null) continue;

      services.push({
        name,
        rpcs: this._parseRPCs(body)
      });
    }

    return services;
  }

  /**
   * Read the balanced brace block starting at `openIndex`.
   *
   * @param {string} text - Full text
   * @param {number} openIndex - Index of the opening brace
   * @returns {string|null} - Block content or null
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
   * Parse RPC method definitions from a service body.
   *
   * @param {string} body - Service body
   * @returns {Array<object>} - Parsed RPC methods
   * @private
   */
  _parseRPCs(body) {
    const rpcs = [];
    const lines = body.split(/\r?\n/);
    let pendingDescription = '';

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (line.startsWith('//')) {
        pendingDescription = line.replace(/^\/\/\s*/, '').trim();
        continue;
      }
      if (line.startsWith('rpc ')) {
        const rpc = this._parseRPCLine(line, pendingDescription);
        if (rpc) {
          rpcs.push(rpc);
        }
        pendingDescription = '';
        continue;
      }
      if (line.startsWith('option')) {
        // ignore service options
        continue;
      }
    }

    return rpcs;
  }

  /**
   * Parse a single rpc line:
   *   `rpc SayHello (HelloRequest) returns (HelloReply);`
   *   `rpc Chat (stream Message) returns (stream Message);`
   *
   * @param {string} line - RPC line
   * @param {string} description - Pending description
   * @returns {object|null} - Parsed RPC or null
   * @private
   */
  _parseRPCLine(line, description = '') {
    // name (stream Req) returns (stream Res);
    const m = line.match(/^rpc\s+(\w+)\s*\(\s*(?:stream\s+)?(\w+)\s*\)\s*returns\s*\(\s*(?:stream\s+)?(\w+)\s*\)/);
    if (!m) {
      return null;
    }

    const [, name, requestType, responseType] = m;
    return {
      name,
      requestType,
      responseType,
      clientStreaming: /rpc\s+\w+\s*\(\s*stream/.test(line),
      serverStreaming: /returns\s*\(\s*stream/.test(line),
      description
    };
  }

  /**
   * Parse message field definitions from a message body.
   *
   * @param {string} body - Message body
   * @returns {Array<object>} - Parsed fields
   * @private
   */
  _parseMessageFields(body) {
    const fields = [];
    const lines = body.split(/\r?\n/);
    let pendingDescription = '';
    let inOneof = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (line.startsWith('//')) {
        pendingDescription = line.replace(/^\/\/\s*/, '').trim();
        continue;
      }
      if (line === '' || line.startsWith('option ') || line.startsWith('option(') || line.startsWith('reserved')) {
        continue;
      }

      // Enter / exit oneof blocks; members are alternatives, not
      // independent request fields, so they are skipped.
      if (line.startsWith('oneof ')) {
        inOneof = true;
        pendingDescription = '';
        continue;
      }
      if (line === '}') {
        inOneof = false;
        continue;
      }
      if (inOneof) {
        pendingDescription = '';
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
   * Parse a single message field line like `string name = 1;`.
   *
   * @param {string} line - Field line
   * @param {string} description - Pending description
   * @returns {object|null} - Parsed field or null
   * @private
   */
  _parseFieldLine(line, description = '') {
    // oneof keyword starts a block, not a field
    if (line.startsWith('oneof')) {
      return null;
    }

    // map<K, V> fields: `map<string, string> labels = 1;`
    const mapMatch = line.match(/^map<([\w.]+)\s*,\s*([\w.]+)>\s+(\w+)\s*=\s*\d+/);
    if (mapMatch) {
      const [, keyType, valueType, name] = mapMatch;
      return {
        name,
        type: 'obj',
        required: true,
        description,
        repeated: false,
        rawType: `map<${keyType}, ${valueType}>`
      };
    }

    const m = line.match(/^(?:repeated\s+|optional\s+)?([\w.]+)\s+(\w+)\s*=\s*\d+/);
    if (!m) {
      return null;
    }

    const [, rawType, name] = m;
    const required = /^optional\s+/.test(line) ? false : true;
    const repeated = /^repeated\s+/.test(line);

    const type = this._mapType(rawType, repeated);

    return {
      name,
      type,
      required,
      description,
      repeated,
      rawType
    };
  }

  /**
   * Map a proto scalar/type to the simplified unified type name.
   *
   * @param {string} type - Proto type
   * @param {boolean} repeated - Whether the field is repeated
   * @returns {string} - Simplified type
   * @private
   */
  _mapType(type, repeated = false) {
    if (repeated) {
      return 'arr';
    }

    switch (type) {
      case 'string': return 'str';
      case 'bytes': return 'str';
      case 'bool': return 'bool';
      case 'int32': return 'int';
      case 'int64': return 'int';
      case 'uint32': return 'int';
      case 'uint64': return 'int';
      case 'sint32': return 'int';
      case 'sint64': return 'int';
      case 'fixed32': return 'int';
      case 'fixed64': return 'int';
      case 'float': return 'num';
      case 'double': return 'num';
      case 'google.protobuf.Timestamp': return 'str';
      case 'google.protobuf.Duration': return 'str';
      default: return 'obj';
    }
  }
}

export default GRPCParser;
