/**
 * Token Usage Tracker Tests
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';

import { TokenUsageTracker, estimateTokens } from '../performance/token-usage.js';
import { Connector } from '../connectors/connector.js';

describe('TokenUsageTracker', () => {
  let tracker;

  beforeEach(() => {
    tracker = new TokenUsageTracker();
  });

  it('estimateTokens should estimate by chars/4', () => {
    assert.strictEqual(estimateTokens(''), 0);
    assert.strictEqual(estimateTokens(null), 0);
    assert.strictEqual(estimateTokens('abcd'), 1);
    assert.strictEqual(estimateTokens({ a: 1 }), estimateTokens('{"a":1}'));
  });

  it('should start a session and record calls', () => {
    const sessionId = tracker.startSession('demo');
    assert.ok(sessionId);

    const stats = tracker.recordCall('tool_a', { x: 1 }, { ok: true }, { sessionId });
    assert.ok(stats.inputTokens > 0);
    assert.ok(stats.outputTokens > 0);

    const report = tracker.getSessionReport(sessionId);
    assert.strictEqual(report.calls, 1);
    assert.strictEqual(report.totalTokens, stats.totalTokens);
    assert.ok(report.byTool.tool_a);
    assert.strictEqual(report.byTool.tool_a.calls, 1);
  });

  it('should aggregate per-tool statistics', () => {
    const sessionId = tracker.startSession();
    tracker.recordCall('tool_a', { x: 1 }, { r: 'a'.repeat(40) }, { sessionId });
    tracker.recordCall('tool_a', { x: 2 }, { r: 'b' }, { sessionId });
    tracker.recordCall('tool_b', { y: 3 }, { r: 'c' }, { sessionId });

    const report = tracker.getSessionReport(sessionId);
    assert.strictEqual(report.calls, 3);
    assert.strictEqual(report.byTool.tool_a.calls, 2);
    assert.strictEqual(report.byTool.tool_b.calls, 1);

    // Shares sum to ~100
    const shareSum = report.byTool.tool_a.tokenSharePercent + report.byTool.tool_b.tokenSharePercent;
    assert.ok(Math.abs(shareSum - 100) < 0.01);
  });

  it('should track errors', () => {
    const sessionId = tracker.startSession();
    tracker.recordCall('tool_a', {}, {}, { sessionId, success: false });
    const report = tracker.getSessionReport(sessionId);
    assert.strictEqual(report.errors, 1);
    assert.strictEqual(report.errorRate, 100);
  });

  it('should end a session and delete it', () => {
    const sessionId = tracker.startSession('endme');
    tracker.recordCall('tool_a', {}, {}, { sessionId });
    const report = tracker.endSession(sessionId);
    assert.strictEqual(report.calls, 1);
    assert.strictEqual(tracker.getSessionReport(sessionId), null);
  });

  it('should throw when recording without a session', () => {
    assert.throws(() => tracker.recordCall('a', {}, {}), /No session started/);
  });

  it('should report all sessions and aggregate', () => {
    tracker.startSession('s1');
    tracker.recordCall('tool_a', { a: 1 }, { ok: true }, { sessionId: 's1' });
    tracker.startSession('s2');
    tracker.recordCall('tool_b', { b: 2 }, { ok: true }, { sessionId: 's2' });

    assert.strictEqual(tracker.getAllReports().length, 2);
    const agg = tracker.getAggregate();
    assert.strictEqual(agg.sessions, 2);
    assert.strictEqual(agg.calls, 2);
    assert.ok(agg.totalTokens > 0);
  });

  it('should use a custom estimator when provided', () => {
    const custom = new TokenUsageTracker({ estimator: () => 42 });
    custom.startSession('s');
    custom.recordCall('a', 'in', 'out', { sessionId: 's' });
    const report = custom.getSessionReport('s');
    assert.strictEqual(report.inputTokens, 42);
    assert.strictEqual(report.outputTokens, 42);
  });

  it('should reset all state', () => {
    const sessionId = tracker.startSession();
    tracker.recordCall('a', {}, {}, { sessionId });
    tracker.reset();
    assert.strictEqual(tracker.getAllReports().length, 0);
  });

  it('should count streamed calls separately', () => {
    const sessionId = tracker.startSession('stream');
    tracker.recordCall('tool_a', { x: 1 }, { ok: true }, { sessionId, streamed: true });
    tracker.recordCall('tool_a', { x: 2 }, { ok: true }, { sessionId });
    tracker.recordCall('tool_b', { y: 3 }, { ok: true }, { sessionId, streamed: true });

    const report = tracker.getSessionReport(sessionId);
    assert.strictEqual(report.calls, 3);
    assert.strictEqual(report.streamedCalls, 2);
    assert.strictEqual(report.byTool.tool_a.calls, 2);
    assert.strictEqual(report.byTool.tool_a.streamedCalls, 1);
    assert.strictEqual(report.byTool.tool_b.streamedCalls, 1);

    const agg = tracker.getAggregate();
    assert.strictEqual(agg.streamedCalls, 2);
  });

  it('should record streaming progress as partial token events', () => {
    const sessionId = tracker.startSession('progress');
    tracker.recordProgress('slow_tool', { progress: 50, total: 100, message: 'halfway' }, { sessionId });
    tracker.recordProgress('slow_tool', { progress: 100, total: 100 }, { sessionId });
    tracker.recordCall('slow_tool', { id: 1 }, { done: true }, { sessionId, streamed: true });

    const report = tracker.getSessionReport(sessionId);
    assert.strictEqual(report.progressEvents, 2);
    assert.ok(report.progressTokens > 0);
    assert.strictEqual(report.byTool.slow_tool.progressEvents, 2);
    assert.strictEqual(report.byTool.slow_tool.streamedCalls, 1);

    const agg = tracker.getAggregate();
    assert.strictEqual(agg.progressEvents, 2);
    assert.ok(agg.progressTokens > 0);
  });

  it('should return null from recordProgress without a session (best-effort)', () => {
    assert.strictEqual(tracker.recordProgress('a', { progress: 1 }), null);
    tracker.startSession('s');
    assert.strictEqual(tracker.recordProgress('a', { progress: 1 }, { sessionId: 'missing' }), null);
    assert.ok(tracker.recordProgress('a', { progress: 1 }, { sessionId: 's' }));
  });
});

describe('Connector token tracking', () => {
  it('should record token usage for every call', async () => {
    const connector = new Connector();
    await connector.connect('mcp', {
      tools: [
        {
          name: 'test_tool',
          description: 'Test tool',
          inputSchema: {
            type: 'object',
            properties: { param: { type: 'string' } },
            required: ['param']
          }
        }
      ]
    });

    await connector.call('test_tool', { param: 'value' });
    await connector.call('test_tool', { param: 'another value' });

    const report = connector.getTokenUsageReport();
    assert.strictEqual(report.calls, 2);
    assert.ok(report.totalTokens > 0);
    assert.strictEqual(report.byTool.test_tool.calls, 2);
    assert.ok(report.inputTokens > 0);
    assert.ok(report.outputTokens > 0);
  });

  it('should record failed calls as errors', async () => {
    const connector = new Connector({ mockInlineMCP: false });
    await connector.connect('mcp', {
      tools: [{ name: 'test_tool', description: 'Test' }]
    });

    await assert.rejects(
      connector.call('test_tool', {}),
      /no serverUrl/
    );

    const report = connector.getTokenUsageReport();
    assert.strictEqual(report.errors, 1);
    assert.strictEqual(report.calls, 1);
  });
});
