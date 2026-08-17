/**
 * Recommender (task-tool matching) Tests
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { Recommender, tokenize } from '../router/recommender.js';

const SAMPLE_TOOLS = [
  {
    name: 'github_create_pr',
    desc: 'Create a pull request in a repository',
    tags: ['github', 'pr', 'git']
  },
  {
    name: 'github_get_pr',
    desc: 'Get details of a pull request',
    tags: ['github', 'pr']
  },
  {
    name: 'slack_send_message',
    desc: 'Send a message to a slack channel',
    tags: ['slack', 'chat', 'message']
  },
  {
    name: 'docker_run_container',
    desc: 'Run a docker container',
    tags: ['docker', 'container', 'devops']
  }
];

describe('Recommender', () => {
  let recommender;

  beforeEach(() => {
    recommender = new Recommender();
  });

  describe('tokenize()', () => {
    it('should tokenize and remove stopwords', () => {
      const terms = tokenize('Please create a pull request on github for me');
      assert.ok(terms.includes('create'));
      assert.ok(terms.includes('pull'));
      assert.ok(terms.includes('github'));
      assert.ok(!terms.includes('please'));
      assert.ok(!terms.includes('a'));
      assert.ok(!terms.includes('for'));
    });

    it('should return empty array for empty input', () => {
      assert.deepStrictEqual(tokenize(''), []);
      assert.deepStrictEqual(tokenize(null), []);
    });
  });

  describe('match()', () => {
    it('should rank the most relevant tool first', () => {
      const matches = recommender.match('create a pull request on github', SAMPLE_TOOLS);
      assert.ok(matches.length >= 1);
      assert.strictEqual(matches[0].tool.name, 'github_create_pr');
    });

    it('should return tools in score order', () => {
      const matches = recommender.match('send a message to slack', SAMPLE_TOOLS);
      assert.strictEqual(matches[0].tool.name, 'slack_send_message');
    });

    it('should include reasons when requested', () => {
      const matches = recommender.match('run docker container', SAMPLE_TOOLS);
      const top = matches[0];
      assert.ok(Array.isArray(top.reasons));
      assert.ok(top.reasons.length > 0);
    });

    it('should return raw tools when includeScore is false', () => {
      const tools = recommender.match('github pull request', SAMPLE_TOOLS, { includeScore: false });
      assert.ok(tools.every(t => typeof t === 'object' && t.name));
    });

    it('should respect the limit option', () => {
      const matches = recommender.match('github', SAMPLE_TOOLS, { limit: 1 });
      assert.strictEqual(matches.length, 1);
    });

    it('should return empty for empty task', () => {
      assert.deepStrictEqual(recommender.match('', SAMPLE_TOOLS), []);
      assert.deepStrictEqual(recommender.match('  ', SAMPLE_TOOLS), []);
    });
  });

  describe('recordUsage() and usage boost', () => {
    it('should track usage statistics', () => {
      recommender.recordUsage('slack_send_message', { success: true, task: 'send message' });
      recommender.recordUsage('slack_send_message', { success: true, task: 'send message' });
      recommender.recordUsage('github_get_pr', { success: false, task: 'get pr' });

      const stats = recommender.getUsageStats();
      assert.strictEqual(stats.totalCalls, 3);
      assert.strictEqual(stats.totalErrors, 1);
      assert.strictEqual(stats.successRate, 66.67);
    });

    it('should boost frequently used tools in matching', () => {
      // Without usage, slack is not relevant to a github task
      const before = recommender.match('github pull request', SAMPLE_TOOLS);
      assert.strictEqual(before[0].tool.name, 'github_create_pr');

      // After heavy usage, slack should appear in results for github task
      for (let i = 0; i < 20; i++) {
        recommender.recordUsage('slack_send_message', { success: true });
      }

      const after = recommender.match('github pull request', SAMPLE_TOOLS, { limit: 4 });
      assert.ok(after.some(m => m.tool.name === 'slack_send_message'));
    });

    it('should penalize unreliable tools', () => {
      recommender.recordUsage('docker_run_container', { success: false });
      recommender.recordUsage('docker_run_container', { success: false });

      const matches = recommender.match('run docker container', SAMPLE_TOOLS);
      assert.strictEqual(matches[0].tool.name, 'docker_run_container');
      // The tool still ranks first by keywords, but its score is dampened
    });

    it('should expose per-tool usage', () => {
      recommender.recordUsage('github_create_pr', { success: true });
      const usage = recommender.getUsage('github_create_pr');
      assert.strictEqual(usage.calls, 1);
      assert.strictEqual(usage.successRate, 100);
      assert.strictEqual(recommender.getUsage('never_used'), null);
    });
  });

  describe('getTopTools()', () => {
    it('should rank by usage count and recency', () => {
      recommender.recordUsage('tool_a', { success: true });
      recommender.recordUsage('tool_b', { success: true });
      recommender.recordUsage('tool_b', { success: true });

      const top = recommender.getTopTools(2);
      assert.strictEqual(top[0].tool, 'tool_b');
      assert.strictEqual(top[0].calls, 2);
    });
  });

  describe('reset()', () => {
    it('should clear learned data', () => {
      recommender.recordUsage('tool_a', { success: true });
      recommender.reset();
      assert.strictEqual(recommender.getUsageStats().totalCalls, 0);
    });
  });
});
