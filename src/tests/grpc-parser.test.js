/**
 * gRPC (proto3) Parser Tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import { GRPCParser } from '../parsers/grpc.js';

const SAMPLE_PROTO = `
syntax = "proto3";

package hello;

// The greeting service definition.
service Greeter {
  // Sends a greeting
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc SayHelloStream (stream HelloRequest) returns (stream HelloReply);
}

// The request message containing the user's name.
message HelloRequest {
  string name = 1;
  int32 age = 2;
  repeated string tags = 3;
  bool active = 4;
}

message HelloReply {
  string message = 1;
}
`;

describe('GRPCParser', () => {
  const parser = new GRPCParser();

  it('should parse rpc methods into tools', () => {
    const tools = parser.parse(SAMPLE_PROTO);
    const names = tools.map(t => t.name);

    assert.ok(names.includes('Greeter_SayHello'));
    assert.ok(names.includes('Greeter_SayHelloStream'));
  });

  it('should map request message fields to parameters', () => {
    const tools = parser.parse(SAMPLE_PROTO);
    const sayHello = tools.find(t => t.name === 'Greeter_SayHello');

    assert.strictEqual(sayHello.parameters.length, 4);

    const name = sayHello.parameters.find(p => p.name === 'name');
    assert.strictEqual(name.type, 'str');
    assert.strictEqual(name.required, true);

    const age = sayHello.parameters.find(p => p.name === 'age');
    assert.strictEqual(age.type, 'int');

    const tags = sayHello.parameters.find(p => p.name === 'tags');
    assert.strictEqual(tags.type, 'arr');

    const active = sayHello.parameters.find(p => p.name === 'active');
    assert.strictEqual(active.type, 'bool');
  });

  it('should capture rpc metadata', () => {
    const tools = parser.parse(SAMPLE_PROTO);
    const sayHello = tools.find(t => t.name === 'Greeter_SayHello');

    assert.strictEqual(sayHello.source, 'grpc');
    assert.strictEqual(sayHello.grpc.service, 'Greeter');
    assert.strictEqual(sayHello.grpc.method, 'SayHello');
    assert.strictEqual(sayHello.grpc.requestType, 'HelloRequest');
    assert.strictEqual(sayHello.grpc.responseType, 'HelloReply');
    assert.strictEqual(sayHello.grpc.serverStreaming, false);
    assert.strictEqual(sayHello.description, 'Sends a greeting');
  });

  it('should detect streaming rpcs', () => {
    const tools = parser.parse(SAMPLE_PROTO);
    const stream = tools.find(t => t.name === 'Greeter_SayHelloStream');
    assert.strictEqual(stream.grpc.clientStreaming, true);
    assert.strictEqual(stream.grpc.serverStreaming, true);
  });

  it('should return empty for non-service protos', () => {
    assert.deepStrictEqual(parser.parse('syntax = "proto3";'), []);
    assert.deepStrictEqual(parser.parse('message Foo { string a = 1; }'), []);
  });

  it('should handle invalid input', () => {
    assert.throws(() => parser.parse(42), /Invalid proto/);
    assert.throws(() => parser.parseMultiple('nope'), /must be an array/);
  });

  it('should parse object-form protos', () => {
    const tools = parser.parse({
      content: 'service Svc { rpc Ping (Empty) returns (Empty); } message Empty {}'
    });
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].name, 'Svc_Ping');
  });

  it('isGRPCFormat should detect proto content', () => {
    assert.strictEqual(parser.isGRPCFormat('service A { rpc B (C) returns (D); }'), true);
    assert.strictEqual(parser.isGRPCFormat('message A { string b = 1; }'), false);
    assert.strictEqual(parser.isGRPCFormat({ content: 'service A { rpc B (C) returns (D); }' }), true);
    assert.strictEqual(parser.isGRPCFormat(42), false);
  });

  it('should handle map, optional, and oneof fields', () => {
    const proto = `
      service Store {
        rpc Save (SaveRequest) returns (Empty);
      }
      message SaveRequest {
        map<string, string> labels = 1;
        optional string note = 2;
        oneof payload {
          string text = 3;
          int32 code = 4;
        }
      }
      message Empty {}
    `;

    const tools = parser.parse(proto);
    const save = tools.find(t => t.name === 'Store_Save');

    const labels = save.parameters.find(p => p.name === 'labels');
    assert.strictEqual(labels.type, 'obj');
    assert.strictEqual(labels.required, true);

    const note = save.parameters.find(p => p.name === 'note');
    assert.strictEqual(note.type, 'str');
    assert.strictEqual(note.required, false);
  });

  it('should return parameters from request message fields only', () => {
    const proto = `
      service Svc { rpc Do (Req) returns (Empty); }
      message Req { string x = 1; }
      message Empty {}
      message Unrelated { bool z = 1; }
    `;
    const tools = parser.parse(proto);
    assert.strictEqual(tools.length, 1);
    assert.deepStrictEqual(tools[0].parameters.map(p => p.name), ['x']);
  });

  it('should skip malformed rpc lines gracefully', () => {
    const proto = `
      service Bad {
        rpc malformed no parens
        rpc AlsoBad (A returns B);
        rpc Good (Req) returns (Empty);
      }
      message Req { string a = 1; }
      message Empty {}
    `;
    const tools = parser.parse(proto);
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].name, 'Bad_Good');
  });

  it('should respect includeServerStreaming: false', () => {
    const tools = parser.parse(SAMPLE_PROTO, { includeServerStreaming: false });
    const names = tools.map(t => t.name);
    assert.ok(names.includes('Greeter_SayHello'));
    assert.ok(!names.includes('Greeter_SayHelloStream'));
  });

  it('should map google.protobuf well-known types', () => {
    const proto = `
      service T { rpc F (Req) returns (Empty); }
      message Req {
        google.protobuf.Timestamp created_at = 1;
        google.protobuf.Duration ttl = 2;
        repeated int32 ids = 3;
        double score = 4;
      }
      message Empty {}
    `;
    const tools = parser.parse(proto);
    const params = tools[0].parameters;
    assert.strictEqual(params.find(p => p.name === 'created_at').type, 'str');
    assert.strictEqual(params.find(p => p.name === 'ttl').type, 'str');
    assert.strictEqual(params.find(p => p.name === 'ids').type, 'arr');
    assert.strictEqual(params.find(p => p.name === 'score').type, 'num');
  });
});
