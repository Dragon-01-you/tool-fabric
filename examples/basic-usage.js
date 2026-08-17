/**
 * Basic Usage Example
 * 
 * Demonstrates how to use Tool Fabric to connect to various tools.
 */

import { connect, convertSchema } from '../src/index.js';

async function main() {
  console.log('🚀 Tool Fabric Basic Usage Example\n');

  // Example 1: Connect to MCP tools
  console.log('📦 Example 1: MCP Tools');
  console.log('='.repeat(50));

  const github = await connect('mcp', {
    tools: [
      {
        name: 'github_create_pr',
        description: 'Create a pull request in a GitHub repository',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Repository name' },
            title: { type: 'string', description: 'PR title' },
            body: { type: 'string', description: 'PR body' },
            head: { type: 'string', description: 'Head branch' },
            base: { type: 'string', description: 'Base branch' }
          },
          required: ['repo', 'title', 'head', 'base']
        }
      },
      {
        name: 'github_get_pr',
        description: 'Get a pull request by number',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Repository name' },
            pr_number: { type: 'number', description: 'PR number' }
          },
          required: ['repo', 'pr_number']
        }
      }
    ]
  });

  console.log('Connected tools:', github.getToolNames());
  console.log('Tool count:', github.getToolCount());

  // Call a tool
  const prResult = await github.call('github_create_pr', {
    repo: 'my-repo',
    title: 'New Feature',
    head: 'feature-branch',
    base: 'main'
  });
  console.log('Create PR result:', prResult);

  // Example 2: Connect to OpenAPI tools
  console.log('\n📦 Example 2: OpenAPI Tools');
  console.log('='.repeat(50));

  const jira = await connect('openapi', {
    spec: {
      openapi: '3.0.0',
      info: { title: 'Jira API', version: '1.0.0' },
      servers: [{ url: 'https://jira.example.com' }],
      paths: {
        '/issues': {
          post: {
            operationId: 'createIssue',
            summary: 'Create a new issue',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      project: { type: 'string', description: 'Project key' },
                      title: { type: 'string', description: 'Issue title' },
                      description: { type: 'string', description: 'Issue description' },
                      priority: { type: 'string', description: 'Issue priority' }
                    },
                    required: ['project', 'title']
                  }
                }
              }
            }
          }
        }
      }
    },
    baseUrl: 'https://jira.example.com'
  });

  console.log('Connected tools:', jira.getToolNames());

  // Call a tool
  const issueResult = await jira.call('createIssue', {
    project: 'PROJ',
    title: 'New Issue',
    description: 'This is a new issue'
  });
  console.log('Create issue result:', issueResult);

  // Example 3: Token savings demonstration
  console.log('\n📊 Example 3: Token Savings');
  console.log('='.repeat(50));

  const mcpSchema = {
    name: 'complex_tool',
    description: 'A complex tool with many parameters',
    inputSchema: {
      type: 'object',
      properties: {
        param1: { type: 'string', description: 'First parameter' },
        param2: { type: 'number', description: 'Second parameter' },
        param3: { type: 'boolean', description: 'Third parameter' },
        param4: { type: 'array', description: 'Fourth parameter' },
        param5: { type: 'object', description: 'Fifth parameter' }
      },
      required: ['param1', 'param2']
    }
  };

  const unified = convertSchema('mcp', mcpSchema);
  console.log('Original MCP schema:', JSON.stringify(mcpSchema, null, 2));
  console.log('\nUnified schema:', JSON.stringify(unified, null, 2));

  // Calculate token savings
  const originalTokens = Math.ceil(JSON.stringify(mcpSchema).length / 4);
  const unifiedTokens = Math.ceil(JSON.stringify(unified).length / 4);
  const savings = originalTokens - unifiedTokens;
  const savingsPercent = (savings / originalTokens) * 100;

  console.log(`\nToken savings:`);
  console.log(`- Original: ~${originalTokens} tokens`);
  console.log(`- Unified: ~${unifiedTokens} tokens`);
  console.log(`- Savings: ~${savings} tokens (${savingsPercent.toFixed(1)}%)`);

  // Example 4: Multiple tools
  console.log('\n📦 Example 4: Multiple Tools');
  console.log('='.repeat(50));

  const multiTool = await connect('mcp', {
    tools: [
      {
        name: 'tool_a',
        description: 'Tool A',
        inputSchema: {
          type: 'object',
          properties: {
            input: { type: 'string' }
          }
        }
      },
      {
        name: 'tool_b',
        description: 'Tool B',
        inputSchema: {
          type: 'object',
          properties: {
            value: { type: 'number' }
          }
        }
      },
      {
        name: 'tool_c',
        description: 'Tool C',
        inputSchema: {
          type: 'object',
          properties: {
            flag: { type: 'boolean' }
          }
        }
      }
    ]
  });

  console.log('All tools:', multiTool.getAllTools().map(t => ({
    name: t.name,
    desc: t.desc,
    args: t.args
  })));

  console.log('\n✅ All examples completed!');
}

main().catch(console.error);