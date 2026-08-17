/**
 * Integration Tests
 * 
 * Tests the complete flow from parsing to execution.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { connect, convertSchema, discoverTools } from '../index.js';
import { MCPParser } from '../parsers/mcp.js';
import { OpenAPIParser } from '../parsers/openapi.js';
import { UnifiedConverter } from '../converters/unified.js';

describe('Integration', () => {
  describe('Full MCP Flow', () => {
    it('should parse, convert, and connect MCP tools', async () => {
      // 1. Parse MCP schema
      const parser = new MCPParser();
      const mcpSchema = {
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
      };

      const parsed = parser.parse(mcpSchema);
      assert.strictEqual(parsed.name, 'github_create_pr');
      assert.strictEqual(parsed.parameters.length, 5);

      // 2. Convert to unified format
      const converter = new UnifiedConverter();
      const unified = converter.convert('mcp', parsed);
      assert.strictEqual(unified.name, 'github_create_pr');
      assert.strictEqual(unified.source, 'mcp');
      assert.strictEqual(unified.args, 'repo:str, title:str, body?:str, head:str, base:str');

      // 3. Calculate token savings
      const savings = converter.calculateTokenSavings(mcpSchema, unified);
      console.log(`Token savings: ${savings.savingsPercent}%`);
      assert.ok(savings.savingsPercent > 60); // Acceptance: keep 60%+ savings

      // 4. Connect and use
      const connector = await connect('mcp', {
        tools: [mcpSchema]
      });

      assert.strictEqual(connector.isConnected(), true);
      assert.strictEqual(connector.getToolCount(), 1);
      assert.deepStrictEqual(connector.getToolNames(), ['github_create_pr']);

      // 5. Call tool
      const result = await connector.call('github_create_pr', {
        repo: 'my-repo',
        title: 'New PR',
        head: 'feature',
        base: 'main'
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.tool, 'github_create_pr');
    });
  });

  describe('Full OpenAPI Flow', () => {
    it('should parse, convert, and connect OpenAPI tools', async () => {
      // Stub fetch so the test is hermetic (no real network dependency)
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(
        JSON.stringify({ id: 101, key: 'PROJ-1' }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );

      try {
        // 1. Parse OpenAPI spec
        const parser = new OpenAPIParser();
        const spec = {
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
      };

      const parsed = parser.parse(spec);
      assert.strictEqual(parsed.length, 1);
      assert.strictEqual(parsed[0].name, 'createIssue');

      // 2. Convert to unified format
      const converter = new UnifiedConverter();
      const unified = converter.convert('openapi', parsed[0]);
      assert.strictEqual(unified.name, 'createIssue');
      assert.strictEqual(unified.source, 'openapi');
      assert.strictEqual(unified.args, 'project:str, title:str, description?:str, priority?:str');

      // 3. Connect and use
      const connector = await connect('openapi', {
        spec,
        baseUrl: 'https://jira.example.com'
      });

      assert.strictEqual(connector.isConnected(), true);
      assert.strictEqual(connector.getToolCount(), 1);

      // 4. Call tool
      const result = await connector.call('createIssue', {
        project: 'PROJ',
        title: 'New Issue'
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.tool, 'createIssue');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('Multi-Tool Connection', () => {
    it('should connect to multiple tools of different types', async () => {
      const connector = await connect('mcp', {
        tools: [
          {
            name: 'github_create_pr',
            description: 'Create a pull request',
            inputSchema: {
              type: 'object',
              properties: {
                repo: { type: 'string' },
                title: { type: 'string' }
              },
              required: ['repo', 'title']
            }
          },
          {
            name: 'github_get_pr',
            description: 'Get a pull request',
            inputSchema: {
              type: 'object',
              properties: {
                repo: { type: 'string' },
                pr_number: { type: 'number' }
              },
              required: ['repo', 'pr_number']
            }
          },
          {
            name: 'jira_create_issue',
            description: 'Create a Jira issue',
            inputSchema: {
              type: 'object',
              properties: {
                project: { type: 'string' },
                title: { type: 'string' }
              },
              required: ['project', 'title']
            }
          }
        ]
      });

      assert.strictEqual(connector.getToolCount(), 3);
      assert.deepStrictEqual(connector.getToolNames(), [
        'github_create_pr',
        'github_get_pr',
        'jira_create_issue'
      ]);

      // Call different tools
      const prResult = await connector.call('github_create_pr', {
        repo: 'my-repo',
        title: 'New PR'
      });
      assert.strictEqual(prResult.success, true);

      const getPrResult = await connector.call('github_get_pr', {
        repo: 'my-repo',
        pr_number: 123
      });
      assert.strictEqual(getPrResult.success, true);

      const issueResult = await connector.call('jira_create_issue', {
        project: 'PROJ',
        title: 'New Issue'
      });
      assert.strictEqual(issueResult.success, true);
    });
  });

  describe('Token Efficiency', () => {
    it('should demonstrate token savings', () => {
      const converter = new UnifiedConverter();

      // Simulate 10 tools with realistic MCP format (verbose descriptions)
      const mcpTools = Array.from({ length: 10 }, (_, i) => ({
        name: `tool_${i}`,
        description: `This is tool ${i} that performs a specific operation for the AI agent with detailed parameter information`,
        inputSchema: {
          type: 'object',
          properties: {
            param1: { type: 'string', description: 'First parameter for the operation' },
            param2: { type: 'number', description: 'Second parameter controlling the behavior' },
            param3: { type: 'boolean', description: 'Third parameter toggling an optional feature' }
          },
          required: ['param1']
        }
      }));

      // Convert all tools
      const unifiedTools = converter.convertMultiple('mcp', mcpTools);

      // Calculate total savings
      let totalOriginalTokens = 0;
      let totalUnifiedTokens = 0;

      for (let i = 0; i < mcpTools.length; i++) {
        const savings = converter.calculateTokenSavings(mcpTools[i], unifiedTools[i]);
        totalOriginalTokens += savings.originalTokens;
        totalUnifiedTokens += savings.unifiedTokens;
      }

      const totalSavings = totalOriginalTokens - totalUnifiedTokens;
      const savingsPercent = (totalSavings / totalOriginalTokens) * 100;

      console.log(`\nToken Efficiency Report:`);
      console.log(`- Tools: ${mcpTools.length}`);
      console.log(`- Original tokens: ${totalOriginalTokens}`);
      console.log(`- Unified tokens: ${totalUnifiedTokens}`);
      console.log(`- Savings: ${totalSavings} tokens (${savingsPercent.toFixed(1)}%)`);

      assert.ok(savingsPercent > 60); // Acceptance: keep 60%+ savings
    });
  });

  describe('Token Efficiency (realistic verbose schemas)', () => {
    it('should keep 60%+ savings on realistic MCP schemas', () => {
      const converter = new UnifiedConverter();

      // Realistic verbose MCP tool schemas with property descriptions
      const tools = [
        {
          name: 'github_create_pull_request',
          description: 'Create a pull request in a GitHub repository with the specified title and description',
          inputSchema: {
            type: 'object',
            properties: {
              owner: { type: 'string', description: 'The owner of the repository, e.g. octocat' },
              repo: { type: 'string', description: 'The name of the repository' },
              title: { type: 'string', description: 'The title of the pull request' },
              body: { type: 'string', description: 'The body text of the pull request' },
              head: { type: 'string', description: 'The name of the branch to merge into' },
              base: { type: 'string', description: 'The name of the branch to merge from' },
              draft: { type: 'boolean', description: 'Whether to create the pull request as a draft' }
            },
            required: ['owner', 'repo', 'title', 'head', 'base']
          }
        },
        {
          name: 'jira_create_issue',
          description: 'Create a new issue in a Jira project with summary, description and priority',
          inputSchema: {
            type: 'object',
            properties: {
              projectKey: { type: 'string', description: 'The key of the Jira project' },
              summary: { type: 'string', description: 'A one-line summary of the issue' },
              description: { type: 'string', description: 'A detailed description of the issue' },
              issueType: { type: 'string', description: 'The issue type, e.g. Bug, Task, Story' },
              priority: { type: 'string', description: 'The priority of the issue' },
              labels: { type: 'array', description: 'List of labels to apply to the issue' }
            },
            required: ['projectKey', 'summary', 'issueType']
          }
        },
        {
          name: 'slack_post_message',
          description: 'Post a message to a Slack channel with optional attachments and threading',
          inputSchema: {
            type: 'object',
            properties: {
              channel: { type: 'string', description: 'The channel to post the message to' },
              text: { type: 'string', description: 'The text of the message' },
              threadTs: { type: 'string', description: 'The timestamp of the parent message for threading' },
              attachments: { type: 'array', description: 'Rich message attachments' },
              unfurlLinks: { type: 'boolean', description: 'Whether to enable link unfurling' }
            },
            required: ['channel', 'text']
          }
        },
        {
          name: 'aws_list_ec2_instances',
          description: 'List EC2 instances in an AWS region with optional filters and pagination',
          inputSchema: {
            type: 'object',
            properties: {
              region: { type: 'string', description: 'The AWS region, e.g. us-east-1' },
              instanceIds: { type: 'array', description: 'Optional list of instance IDs to filter by' },
              maxResults: { type: 'integer', description: 'Maximum number of results to return' },
              nextToken: { type: 'string', description: 'Pagination token for the next page' },
              filters: { type: 'object', description: 'Tag filters to apply to the query' }
            },
            required: ['region']
          }
        },
        {
          name: 'stripe_create_payment_intent',
          description: 'Create a payment intent for a Stripe customer with amount, currency and metadata',
          inputSchema: {
            type: 'object',
            properties: {
              amount: { type: 'integer', description: 'The amount in the smallest currency unit' },
              currency: { type: 'string', description: 'The three-letter ISO currency code' },
              customer: { type: 'string', description: 'The Stripe customer ID' },
              description: { type: 'string', description: 'A description of the payment' },
              metadata: { type: 'object', description: 'Key-value metadata for the payment' },
              paymentMethod: { type: 'string', description: 'The payment method to charge' }
            },
            required: ['amount', 'currency']
          }
        }
      ];

      const unifiedTools = converter.convertMultiple('mcp', tools);

      let totalOriginalTokens = 0;
      let totalUnifiedTokens = 0;

      for (let i = 0; i < tools.length; i++) {
        const savings = converter.calculateTokenSavings(tools[i], unifiedTools[i]);
        totalOriginalTokens += savings.originalTokens;
        totalUnifiedTokens += savings.unifiedTokens;
      }

      const savingsPercent = ((totalOriginalTokens - totalUnifiedTokens) / totalOriginalTokens) * 100;

      console.log(`\nRealistic Schema Token Efficiency:`);
      console.log(`- Tools: ${tools.length}`);
      console.log(`- Original tokens: ${totalOriginalTokens}`);
      console.log(`- Unified tokens: ${totalUnifiedTokens}`);
      console.log(`- Savings: ${savingsPercent.toFixed(1)}%`);

      // Acceptance criterion: 60%+ token savings
      assert.ok(savingsPercent > 60);
    });
  });
});