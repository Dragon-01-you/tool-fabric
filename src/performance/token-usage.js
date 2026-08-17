/**
 * Token Usage Tracker
 *
 * Session-level token accounting for AI agent flows. Tracks estimated
 * input/output tokens per tool call across named sessions, so agents
 * can report how many tokens a conversation consumed and which tools
 * were the biggest contributors.
 *
 * Token counts are *estimates* (chars/4 heuristic, same estimator used
 * by UnifiedConverter) — exact tokenization is model-specific. An
 * injectable estimator is supported for calibration.
 *
 * Typical usage:
 *   const tracker = new TokenUsageTracker();
 *   const session = tracker.startSession('agent-run-42');
 *   tracker.recordCall('github_create_pr', { repo: 'a' }, result, { sessionId });
 *   const report = tracker.getSessionReport(sessionId);
 */

import { generateId } from '../utils/helpers.js';

/**
 * Estimate the token count of a value (string or JSON-serializable).
 *
 * @param {any} value - Value to estimate
 * @returns {number} - Estimated tokens
 */
export function estimateTokens(value) {
  if (value === undefined || value === null) {
    return 0;
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(text.length / 4);
}

export class TokenUsageTracker {
  constructor(options = {}) {
    this.estimator = options.estimator || estimateTokens;
    /** @type {Map<string, object>} sessionId -> session stats */
    this.sessions = new Map();
    this.defaultSessionId = null;
  }

  /**
   * Start a named session and return its id.
   *
   * @param {string} [sessionId] - Explicit session id (auto-generated when omitted)
   * @returns {string} - Session id
   *
   * @example
   * const sessionId = tracker.startSession('demo');
   */
  startSession(sessionId) {
    const id = sessionId || `session_${generateId()}`;
    if (!this.sessions.has(id)) {
      this.sessions.set(id, {
        sessionId: id,
        calls: 0,
        streamedCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        errors: 0,
        progressEvents: 0,
        progressTokens: 0,
        byTool: new Map(),
        startedAt: new Date().toISOString(),
        lastCallAt: null
      });
    }
    if (!this.defaultSessionId) {
      this.defaultSessionId = id;
    }
    return id;
  }

  /**
   * Record a tool call against a session.
   *
   * @param {string} toolName - Name of the tool invoked
   * @param {any} input - Input payload (args) used for input-token estimate
   * @param {any} output - Output payload (result) used for output-token estimate
   * @param {object} options - Recording options
   * @param {string} [options.sessionId] - Session to attribute (default session)
   * @param {boolean} [options.success=true] - Whether the call succeeded
   * @param {boolean} [options.streamed=false] - Whether the call consumed a
   *   streaming (SSE) response with in-flight progress notifications
   * @returns {object} - Updated per-call stats
   *
   * @example
   * tracker.recordCall('github_get_pr', { repo: 'a' }, result, { sessionId });
   */
  recordCall(toolName, input, output, options = {}) {
    const sessionId = options.sessionId || this.defaultSessionId;
    if (!sessionId) {
      throw new Error('No session started: call startSession() first or pass sessionId');
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${sessionId}`);
    }

    const inputTokens = this.estimator(input);
    const outputTokens = this.estimator(output);
    const success = options.success !== false;
    const streamed = options.streamed === true;

    session.calls += 1;
    if (streamed) {
      session.streamedCalls += 1;
    }
    session.inputTokens += inputTokens;
    session.outputTokens += outputTokens;
    session.totalTokens += inputTokens + outputTokens;
    if (!success) {
      session.errors += 1;
    }
    session.lastCallAt = new Date().toISOString();

    let tool = session.byTool.get(toolName);
    if (!tool) {
      tool = { calls: 0, streamedCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, errors: 0, progressEvents: 0, progressTokens: 0 };
      session.byTool.set(toolName, tool);
    }
    tool.calls += 1;
    if (streamed) {
      tool.streamedCalls += 1;
    }
    tool.inputTokens += inputTokens;
    tool.outputTokens += outputTokens;
    tool.totalTokens += inputTokens + outputTokens;
    if (!success) {
      tool.errors += 1;
    }

    return { sessionId, toolName, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, streamed };
  }

  /**
   * Record a streaming progress notification against a session.
   *
   * Progress events arrive *before* the final call result and represent
   * partial in-flight activity (server-to-client notifications). They are
   * accounted separately from completed calls so reports can distinguish
   * "call completed" from "call streamed with N progress events".
   *
   * @param {string} toolName - Name of the tool that emitted the event
   * @param {any} message - Progress payload ({ progress, total, message? })
   * @param {object} [options={}] - Recording options
   * @param {string} [options.sessionId] - Session to attribute (default session)
   * @returns {object|null} - { sessionId, toolName, progressTokens } or null
   *   when no session is available (progress tracking is best-effort)
   *
   * @example
   * tracker.recordProgress('slow_task', { progress: 50, total: 100 });
   */
  recordProgress(toolName, message, options = {}) {
    const sessionId = options.sessionId || this.defaultSessionId;
    if (!sessionId) {
      return null;
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const progressTokens = this.estimator(message);

    session.progressEvents += 1;
    session.progressTokens += progressTokens;

    let tool = session.byTool.get(toolName);
    if (!tool) {
      tool = { calls: 0, streamedCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, errors: 0, progressEvents: 0, progressTokens: 0 };
      session.byTool.set(toolName, tool);
    }
    tool.progressEvents += 1;
    tool.progressTokens += progressTokens;

    return { sessionId, toolName, progressTokens };
  }

  /**
   * End a session, returning its final report.
   *
   * @param {string} [sessionId] - Session to end (default session)
   * @returns {object} - Session report (see getSessionReport)
   */
  endSession(sessionId) {
    const id = sessionId || this.defaultSessionId;
    const report = this.getSessionReport(id);
    if (id && this.sessions.has(id)) {
      this.sessions.delete(id);
      if (this.defaultSessionId === id) {
        this.defaultSessionId = null;
      }
    }
    return report;
  }

  /**
   * Get a session's aggregate report.
   *
   * @param {string} [sessionId] - Session id (default session)
   * @returns {object} - Session report
   */
  getSessionReport(sessionId) {
    const id = sessionId || this.defaultSessionId;
    const session = this.sessions.get(id);
    if (!session) {
      return null;
    }

    const byTool = {};
    for (const [name, stat] of session.byTool.entries()) {
      byTool[name] = {
        calls: stat.calls,
        streamedCalls: stat.streamedCalls,
        errors: stat.errors,
        inputTokens: stat.inputTokens,
        outputTokens: stat.outputTokens,
        totalTokens: stat.totalTokens,
        progressEvents: stat.progressEvents,
        progressTokens: stat.progressTokens,
        tokenSharePercent: session.totalTokens > 0
          ? Math.round((stat.totalTokens / session.totalTokens) * 1000) / 10
          : 0
      };
    }

    return {
      sessionId: session.sessionId,
      calls: session.calls,
      streamedCalls: session.streamedCalls,
      errors: session.errors,
      errorRate: session.calls > 0
        ? Math.round((session.errors / session.calls) * 10000) / 100
        : 0,
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      totalTokens: session.totalTokens,
      progressEvents: session.progressEvents,
      progressTokens: session.progressTokens,
      startedAt: session.startedAt,
      lastCallAt: session.lastCallAt,
      byTool
    };
  }

  /**
   * Get reports for all sessions.
   *
   * @returns {Array<object>} - Array of session reports
   */
  getAllReports() {
    return Array.from(this.sessions.keys())
      .map(id => this.getSessionReport(id));
  }

  /**
   * Get aggregate statistics across all sessions.
   *
   * @returns {object} - Global statistics
   */
  getAggregate() {
    const sessions = this.getAllReports();
    return {
      sessions: sessions.length,
      calls: sessions.reduce((sum, s) => sum + s.calls, 0),
      streamedCalls: sessions.reduce((sum, s) => sum + (s.streamedCalls || 0), 0),
      errors: sessions.reduce((sum, s) => sum + s.errors, 0),
      inputTokens: sessions.reduce((sum, s) => sum + s.inputTokens, 0),
      outputTokens: sessions.reduce((sum, s) => sum + s.outputTokens, 0),
      totalTokens: sessions.reduce((sum, s) => sum + s.totalTokens, 0),
      progressEvents: sessions.reduce((sum, s) => sum + (s.progressEvents || 0), 0),
      progressTokens: sessions.reduce((sum, s) => sum + (s.progressTokens || 0), 0)
    };
  }

  /**
   * Reset all tracking data.
   */
  reset() {
    this.sessions.clear();
    this.defaultSessionId = null;
  }
}

export default TokenUsageTracker;
