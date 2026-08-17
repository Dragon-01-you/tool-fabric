/**
 * OpenAPI Parser Tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { OpenAPIParser } from '../parsers/openapi.js';

describe('OpenAPIParser', () => {
  const parser = new OpenAPIParser();

  describe('parse()', () => {
    it('should parse valid OpenAPI spec', () => {
      const spec = {
        openapi: '3.0.0',
        info: { title: 'Test API', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/users': {
            post: {
              operationId: 'createUser',
              summary: 'Create a new user',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        name: { type: 'string', description: 'User name' },
                        email: { type: 'string', description: 'User email' }
                      },
                      required: ['name', 'email']
                    }
                  }
                }
              }
            }
          }
        }
      };

      const result = parser.parse(spec);

      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].name, 'createUser');
      assert.strictEqual(result[0].description, 'Create a new user');
      assert.strictEqual(result[0].source, 'openapi');
      assert.strictEqual(result[0].endpoint.path, '/users');
      assert.strictEqual(result[0].endpoint.method, 'POST');
      assert.strictEqual(result[0].parameters.length, 2);
    });

    it('should parse OpenAPI spec with path parameters', () => {
      const spec = {
        openapi: '3.0.0',
        paths: {
          '/users/{id}': {
            get: {
              operationId: 'getUser',
              summary: 'Get user by ID',
              parameters: [
                {
                  name: 'id',
                  in: 'path',
                  required: true,
                  schema: { type: 'string' },
                  description: 'User ID'
                }
              ]
            }
          }
        }
      };

      const result = parser.parse(spec);

      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].name, 'getUser');
      assert.strictEqual(result[0].parameters.length, 1);
      assert.strictEqual(result[0].parameters[0].name, 'id');
      assert.strictEqual(result[0].parameters[0].in, 'path');
      assert.strictEqual(result[0].parameters[0].required, true);
    });

    it('should generate operation ID if missing', () => {
      const spec = {
        openapi: '3.0.0',
        paths: {
          '/users': {
            post: {
              summary: 'Create user'
            }
          }
        }
      };

      const result = parser.parse(spec);

      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].name, 'post_users');
    });

    it('should throw error for invalid spec', () => {
      assert.throws(() => parser.parse(null), /Invalid OpenAPI spec/);
      assert.throws(() => parser.parse('invalid'), /unable to parse/);
    });
  });

  describe('isOpenAPIFormat()', () => {
    it('should identify OpenAPI format', () => {
      assert.strictEqual(parser.isOpenAPIFormat({ openapi: '3.0.0' }), true);
      assert.strictEqual(parser.isOpenAPIFormat({ swagger: '2.0' }), true);
      assert.strictEqual(parser.isOpenAPIFormat({ paths: {} }), true);
      assert.strictEqual(parser.isOpenAPIFormat({}), false);
      assert.strictEqual(parser.isOpenAPIFormat(null), false);
    });
  });

  describe('getVersion()', () => {
    it('should get spec version', () => {
      assert.strictEqual(parser.getVersion({ openapi: '3.0.0' }), '3.0.0');
      assert.strictEqual(parser.getVersion({ swagger: '2.0' }), '2.0');
      assert.strictEqual(parser.getVersion({}), 'unknown');
    });
  });

  describe('getInfo()', () => {
    it('should get spec info', () => {
      const info = { title: 'Test API', version: '1.0.0' };
      assert.deepStrictEqual(parser.getInfo({ info }), info);
      assert.deepStrictEqual(parser.getInfo({}), {});
    });
  });
});