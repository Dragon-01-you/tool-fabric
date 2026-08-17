/**
 * GraphQL Parser Tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import { GraphQLParser } from '../parsers/graphql.js';

const SAMPLE_SDL = `
  "Root query type"
  type Query {
    "Get a user by id"
    user(id: ID!): User

    # Search for users
    search(q: String!, limit: Int = 10, tags: [String!]): [User]
  }

  type Mutation {
    createUser(name: String!, email: String): User
  }

  type User {
    id: ID!
    name: String
  }
`;

describe('GraphQLParser', () => {
  const parser = new GraphQLParser();

  it('should parse Query and Mutation fields into tools', () => {
    const tools = parser.parse(SAMPLE_SDL);
    const names = tools.map(t => t.name);

    assert.ok(names.includes('user'));
    assert.ok(names.includes('search'));
    assert.ok(names.includes('createUser'));
  });

  it('should extract parameters with types and required flags', () => {
    const tools = parser.parse(SAMPLE_SDL);
    const search = tools.find(t => t.name === 'search');

    assert.strictEqual(search.parameters.length, 3);

    const q = search.parameters.find(p => p.name === 'q');
    assert.strictEqual(q.type, 'str');
    assert.strictEqual(q.required, true);

    const limit = search.parameters.find(p => p.name === 'limit');
    assert.strictEqual(limit.type, 'int');
    assert.strictEqual(limit.required, false);
    assert.strictEqual(limit.default, '10');

    const tags = search.parameters.find(p => p.name === 'tags');
    assert.strictEqual(tags.type, 'arr');
  });

  it('should capture field descriptions', () => {
    const tools = parser.parse(SAMPLE_SDL);
    const user = tools.find(t => t.name === 'user');
    assert.strictEqual(user.description, 'Get a user by id');
    assert.strictEqual(user.graphql.operation, 'query');
    assert.strictEqual(user.graphql.returnType, 'User');
  });

  it('should handle empty / invalid SDL', () => {
    assert.deepStrictEqual(parser.parse(''), []);
    assert.deepStrictEqual(parser.parse('type Foo { bar: Int }'), []);
    assert.throws(() => parser.parse(42), /Invalid GraphQL SDL/);
  });

  it('should parse object-form SDL ({ typeDefs })', () => {
    const tools = parser.parse({ typeDefs: 'type Query { ping: String }' });
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].name, 'ping');
  });

  it('parseMultiple should flatten documents', () => {
    const tools = parser.parseMultiple(['type Query { a: Int }', 'type Query { b: Int }']);
    assert.strictEqual(tools.length, 2);
    assert.throws(() => parser.parseMultiple('nope'), /must be an array/);
  });

  it('isGraphQLFormat should detect SDL', () => {
    assert.strictEqual(parser.isGraphQLFormat('type Query { a: Int }'), true);
    assert.strictEqual(parser.isGraphQLFormat('type Foo { a: Int }'), false);
    assert.strictEqual(parser.isGraphQLFormat({ typeDefs: 'type Mutation { b: Int }' }), true);
    assert.strictEqual(parser.isGraphQLFormat(42), false);
  });

  it('should handle fields without arguments', () => {
    const tools = parser.parse('type Query { ping: String }');
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].name, 'ping');
    assert.deepStrictEqual(tools[0].parameters, []);
    assert.strictEqual(tools[0].graphql.returnType, 'String');
  });

  it('should map list and float argument types', () => {
    const tools = parser.parse(`
      type Query {
        filter(ids: [Int!], ratio: Float, flag: Boolean, id: ID): Result
      }
    `);
    const filter = tools[0];
    const byName = Object.fromEntries(filter.parameters.map(p => [p.name, p]));
    assert.strictEqual(byName.ids.type, 'arr');
    assert.strictEqual(byName.ratio.type, 'num');
    assert.strictEqual(byName.flag.type, 'bool');
    assert.strictEqual(byName.id.type, 'str');
  });

  it('should handle schema directives and nested braces', () => {
    const tools = parser.parse(`
      schema { query: Query }
      type Query @cacheControl(maxAge: 60) {
        a: Int
      }
    `);
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].name, 'a');
  });

  it('should ignore extend blocks and non-root types', () => {
    const tools = parser.parse(`
      extend type Query { extra: String }
      type Admin { secret: String }
      type Query { visible: Int }
    `);
    const names = tools.map(t => t.name);
    assert.deepStrictEqual(names, ['visible']);
  });
});
