/**
 * Token Savings Demo
 * 
 * Demonstrates the token savings achieved by Tool Fabric.
 */

import { convertSchema } from '../src/index.js';

// Simulate real-world MCP tools
const mcpTools = [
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

console.log('🎯 Tool Fabric Token Savings Demo\n');
console.log('Simulating 5 real-world MCP tools...\n');

let totalOriginalTokens = 0;
let totalUnifiedTokens = 0;

for (const tool of mcpTools) {
  const unified = convertSchema('mcp', tool);
  
  const originalTokens = Math.ceil(JSON.stringify(tool).length / 4);
  const unifiedTokens = Math.ceil(JSON.stringify(unified).length / 4);
  const savings = originalTokens - unifiedTokens;
  const savingsPercent = (savings / originalTokens) * 100;

  totalOriginalTokens += originalTokens;
  totalUnifiedTokens += unifiedTokens;

  console.log(`📦 ${tool.name}`);
  console.log(`   Original: ~${originalTokens} tokens`);
  console.log(`   Unified:  ~${unifiedTokens} tokens`);
  console.log(`   Savings:  ~${savings} tokens (${savingsPercent.toFixed(1)}%)`);
  console.log('');
}

const totalSavings = totalOriginalTokens - totalUnifiedTokens;
const totalSavingsPercent = (totalSavings / totalOriginalTokens) * 100;

console.log('='.repeat(50));
console.log('📊 Summary');
console.log('='.repeat(50));
console.log(`Total tools: ${mcpTools.length}`);
console.log(`Total original tokens: ~${totalOriginalTokens}`);
console.log(`Total unified tokens: ~${totalUnifiedTokens}`);
console.log(`Total savings: ~${totalSavings} tokens (${totalSavingsPercent.toFixed(1)}%)`);
console.log('');

console.log('💡 Impact:');
console.log(`- If you use 10 tools per session: ~${totalSavings * 2} tokens saved`);
console.log(`- If you use 20 tools per session: ~${totalSavings * 4} tokens saved`);
console.log(`- At $0.01/1K tokens, that's $${(totalSavings * 4 / 1000 * 0.01).toFixed(2)} saved per session`);
console.log('');

console.log('✅ Demo completed!');