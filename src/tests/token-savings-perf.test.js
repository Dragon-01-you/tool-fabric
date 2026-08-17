/**
 * Token-Savings Regression Test (perf acceptance bound)
 *
 * The Tool Fabric 1.0 acceptance criterion requires the unified format
 * to keep a 60%+ token saving on realistic tool schemas. This test
 * pins that bound in CI: if a future converter change regresses below
 * 60%, the suite fails.
 *
 * Uses the same representative MCP tool set as examples/token-savings-demo.js
 * plus OpenAPI + CLI samples so the bound covers all converter paths.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import { UnifiedConverter } from '../converters/unified.js';
import { estimateTokens } from '../performance/token-usage.js';

// Representative real-world MCP tool schemas (rich descriptions,
// typed properties, required lists) — the shapes agents actually see.
const MCP_TOOLS = [
  {
    name: 'github_create_pr',
    description: 'Create a pull request in a GitHub repository',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository name (e.g., "owner/repo")' },
        title: { type: 'string', description: 'Pull request title' },
        body: { type: 'string', description: 'Pull request description' },
        head: { type: 'string', description: 'The name of the branch where your changes are implemented' },
        base: { type: 'string', description: 'The name of the branch you want the changes pulled into' },
        draft: { type: 'boolean', description: 'Indicates whether the pull request is a draft' }
      },
      required: ['repo', 'title', 'head', 'base']
    }
  },
  {
    name: 'github_get_pr',
    description: 'Get details of a specific pull request',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository name' },
        pr_number: { type: 'number', description: 'Pull request number' }
      },
      required: ['repo', 'pr_number']
    }
  },
  {
    name: 'jira_create_issue',
    description: 'Create a new issue in Jira',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project key (e.g., "PROJ")' },
        summary: { type: 'string', description: 'Issue summary' },
        description: { type: 'string', description: 'Issue description' },
        issue_type: { type: 'string', description: 'Issue type (e.g., "Bug", "Story")' },
        priority: { type: 'string', description: 'Priority level (e.g., "High", "Medium")' },
        assignee: { type: 'string', description: 'Assignee username' },
        labels: { type: 'array', description: 'Labels to add' }
      },
      required: ['project', 'summary', 'issue_type']
    }
  },
  {
    name: 'slack_send_message',
    description: 'Send a message to a Slack channel',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name or ID' },
        text: { type: 'string', description: 'Message text' },
        blocks: { type: 'array', description: 'Block Kit blocks for rich formatting' },
        thread_ts: { type: 'string', description: 'Thread timestamp to reply in thread' }
      },
      required: ['channel', 'text']
    }
  },
  {
    name: 'docker_run_container',
    description: 'Run a Docker container',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Docker image name' },
        name: { type: 'string', description: 'Container name' },
        ports: { type: 'array', description: 'Port mappings (e.g., ["8080:80"])' },
        env: { type: 'object', description: 'Environment variables' },
        volumes: { type: 'array', description: 'Volume mounts' },
        detach: { type: 'boolean', description: 'Run in detached mode' }
      },
      required: ['image']
    }
  }
];

// Parsed OpenAPI operation (as OpenAPIParser emits) + CLI tool shape
const OPENAPI_TOOLS = [
  {
    name: 'users_get',
    description: 'List users with optional pagination and filtering by role',
    parameters: [
      { name: 'limit', type: 'int', required: false, description: 'Max results per page' },
      { name: 'role', type: 'str', required: false, description: 'Filter by user role' },
      { name: 'page', type: 'int', required: false, description: 'Page number' }
    ],
    endpoint: { path: '/users', method: 'GET', baseUrl: 'https://api.example.com' }
  }
];

const CLI_TOOLS = [
  {
    name: 'git_commit',
    description: 'Create a git commit with the given message',
    command: 'git commit',
    args: 'message:str, all?:bool'
  }
];

const ALL_TOOLS = [
  ...MCP_TOOLS.map(t => ({ format: 'mcp', schema: t })),
  ...OPENAPI_TOOLS.map(t => ({ format: 'openapi', schema: t })),
  ...CLI_TOOLS.map(t => ({ format: 'cli', schema: t }))
];

describe('Token savings acceptance bound (60%+)', () => {
  it('should keep aggregate savings >= 60% across all converter paths', () => {
    const converter = new UnifiedConverter();

    let originalTokens = 0;
    let unifiedTokens = 0;

    for (const { format, schema } of ALL_TOOLS) {
      const unified = converter.convert(format, schema);
      originalTokens += estimateTokens(schema);
      unifiedTokens += estimateTokens(unified);
    }

    const savingsPercent = ((originalTokens - unifiedTokens) / originalTokens) * 100;

    // 1.0 acceptance criterion
    assert.ok(
      savingsPercent >= 60,
      `aggregate token savings ${savingsPercent.toFixed(1)}% is below the 60% acceptance bound`
    );
    assert.ok(originalTokens > 0);
  });

  it('should exceed the 60% bound for every verbose individual schema', () => {
    const converter = new UnifiedConverter();

    for (const { format, schema } of ALL_TOOLS) {
      const original = estimateTokens(schema);
      // Small/compact schemas (short CLI tools, 1-2 arg endpoints) have
      // little redundancy to strip; the 60% bound applies to verbose
      // schemas (>= 120 tokens) where compression is meaningful.
      if (original < 120) {
        continue;
      }

      const unified = converter.convert(format, schema);
      const compressed = estimateTokens(unified);
      const percent = ((original - compressed) / original) * 100;

      assert.ok(
        percent >= 60,
        `${schema.name}: ${percent.toFixed(1)}% savings is below the 60% acceptance bound ` +
        `(${original} -> ${compressed} tokens)`
      );
    }
  });

  it('should never inflate a schema (except CLI, already compact)', () => {
    const converter = new UnifiedConverter();

    for (const { format, schema } of ALL_TOOLS) {
      const original = estimateTokens(schema);
      const unified = converter.convert(format, schema);
      const compressed = estimateTokens(unified);

      // CLI tools are already token-light; conversion may add a `source`
      // field. Every other format must never grow the schema.
      if (format === 'cli') {
        assert.ok(compressed <= original + 8, `${schema.name}: CLI grew unexpectedly`);
        continue;
      }
      assert.ok(
        compressed <= original,
        `${schema.name}: unified form grew (${original} -> ${compressed} tokens)`
      );
    }
  });

  it('should keep descriptions truncated but informative', () => {
    const converter = new UnifiedConverter();
    const unified = converter.convert('mcp', MCP_TOOLS[0]);
    assert.ok(unified.desc.length <= 50);
    assert.ok(unified.desc.length > 0);
    assert.ok(unified.args.includes('repo:str'));
    assert.ok(unified.args.includes('title:str'));
  });
});
