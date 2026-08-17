/**
 * Task-Tool Recommender
 *
 * Smart routing for Tool Fabric: matches a natural-language task
 * description to the most relevant tools, tracks usage statistics,
 * and learns which tools are actually useful over time.
 *
 * Scoring model (per tool):
 *   - keyword overlap between the task text and tool name/description/tags
 *   - exact name match bonus
 *   - usage frequency boost (overall + recent) with exponential decay
 *   - success-rate weighting so unreliable tools rank lower
 */

import { hashString } from '../cache/schema-cache.js';

// Words that carry no routing signal
const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'with', 'and', 'or',
  'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'i',
  'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'this', 'that',
  'these', 'those', 'can', 'could', 'should', 'would', 'will', 'please',
  'help', 'need', 'want', 'use', 'using', 'get', 'make', 'new',
  '关于', '一个', '一些', '这个', '那个', '使用', '帮我', '需要', '请',
  '我们', '你们', '他们', '可以', '能够', '应该'
]);

// Recent-usage window (ms)
const RECENT_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Tokenize text into normalized routing terms
 *
 * @param {string} text - Input text
 * @returns {Array<string>} - Normalized terms
 */
export function tokenize(text) {
  if (!text || typeof text !== 'string') {
    return [];
  }

  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff_]+/)
    .filter(Boolean)
    .filter(term => !STOPWORDS.has(term));
}

/**
 * Extract routing features from a tool entry
 *
 * @param {object} tool - Tool definition (unified or catalog entry)
 * @returns {{ name: string, desc: string, tags: string }} - Features
 */
export function extractToolFeatures(tool) {
  return {
    name: (tool.name || '').toLowerCase(),
    desc: (tool.desc || tool.description || '').toLowerCase(),
    tags: (Array.isArray(tool.tags) ? tool.tags.join(' ') : tool.tags || '').toLowerCase()
  };
}

export class Recommender {
  /**
   * @param {object} options - Recommender options
   * @param {number} [options.recentWindowMs=1800000] - Recent-usage window
   */
  constructor(options = {}) {
    this.recentWindowMs = options.recentWindowMs || RECENT_WINDOW_MS;
    /** @type {Map<string, { count: number, errors: number, lastUsedAt: number }>} */
    this.usage = new Map();
    /** @type {Array<{ task: string, tool: string, at: number, success: boolean }>} */
    this.history = [];
    this.maxHistory = options.maxHistory || 500;
  }

  /**
   * Record a tool usage event
   *
   * @param {string} toolName - Tool name
   * @param {object} options - Usage details
   * @param {boolean} [options.success=true] - Whether the call succeeded
   * @param {string} [options.task] - Task text that triggered the call
   * @param {number} [options.at=Date.now()] - Event timestamp
   */
  recordUsage(toolName, options = {}) {
    const at = options.at ?? Date.now();
    const entry = this.usage.get(toolName) || { count: 0, errors: 0, lastUsedAt: 0 };
    entry.count += 1;
    entry.lastUsedAt = Math.max(entry.lastUsedAt, at);
    if (options.success === false) {
      entry.errors += 1;
    }
    this.usage.set(toolName, entry);

    if (options.task) {
      this.history.push({
        task: options.task,
        tool: toolName,
        at,
        success: options.success !== false
      });
      // Bound history size
      if (this.history.length > this.maxHistory) {
        this.history = this.history.slice(-this.maxHistory);
      }
    }
  }

  /**
   * Get usage statistics for a tool
   *
   * @param {string} toolName - Tool name
   * @returns {object|null} - Usage statistics or null
   */
  getUsage(toolName) {
    const entry = this.usage.get(toolName);
    if (!entry) {
      return null;
    }

    const now = Date.now();
    return {
      calls: entry.count,
      errors: entry.errors,
      successRate: entry.count > 0
        ? Math.round(((entry.count - entry.errors) / entry.count) * 10000) / 100
        : 100,
      lastUsedAt: entry.lastUsedAt,
      usedRecently: now - entry.lastUsedAt <= this.recentWindowMs
    };
  }

  /**
   * Rank tools by usage popularity
   *
   * @param {number} [limit=10] - Max results
   * @returns {Array<object>} - Top tools by usage
   */
  getTopTools(limit = 10) {
    const now = Date.now();

    return Array.from(this.usage.entries())
      .map(([tool, entry]) => ({
        tool,
        calls: entry.count,
        errors: entry.errors,
        successRate: entry.count > 0
          ? Math.round(((entry.count - entry.errors) / entry.count) * 10000) / 100
          : 100,
        // Recency score: 1.0 when used just now, decaying to 0 over the window
        recency: Math.max(0, 1 - (now - entry.lastUsedAt) / this.recentWindowMs)
      }))
      .sort((a, b) => (b.calls * 0.6 + b.recency * 0.4) - (a.calls * 0.6 + a.recency * 0.4))
      .slice(0, limit);
  }

  /**
   * Get aggregate usage statistics
   *
   * @returns {object} - Usage summary
   */
  getUsageStats() {
    let totalCalls = 0;
    let totalErrors = 0;

    for (const entry of this.usage.values()) {
      totalCalls += entry.count;
      totalErrors += entry.errors;
    }

    return {
      totalCalls,
      totalErrors,
      successRate: totalCalls > 0
        ? Math.round(((totalCalls - totalErrors) / totalCalls) * 10000) / 100
        : 100,
      toolsTracked: this.usage.size,
      historyLength: this.history.length
    };
  }

  /**
   * Match a task description against a list of tools
   *
   * @param {string} task - Natural-language task description
   * @param {Array<object>} tools - Candidate tools
   * @param {object} options - Matching options
   * @param {number} [options.limit=5] - Max recommendations
   * @param {boolean} [options.includeScore=true] - Include match scores
   * @returns {Array<object>} - Ranked tool matches
   *
   * @example
   * const matches = recommender.match(
   *   'Create a pull request on github',
   *   connector.getAllTools()
   * );
   */
  match(task, tools, options = {}) {
    const { limit = 5, includeScore = true } = options;
    const terms = tokenize(task);

    if (terms.length === 0 || !Array.isArray(tools) || tools.length === 0) {
      return [];
    }

    const now = Date.now();
    const scored = [];

    for (const tool of tools) {
      const features = extractToolFeatures(tool);
      const usage = this.usage.get(tool.name);

      let keywordScore = 0;
      let exactMatch = false;

      for (const term of terms) {
        if (features.name === term) {
          keywordScore += 10;
          exactMatch = true;
        } else if (features.name.includes(term)) {
          keywordScore += 5;
        }
        if (features.desc.includes(term)) {
          keywordScore += 2;
        }
        if (features.tags.includes(term)) {
          keywordScore += 3;
        }
      }

      // Usage-based boost
      let usageBoost = 0;
      if (usage) {
        const recency = Math.max(0, 1 - (now - usage.lastUsedAt) / this.recentWindowMs);
        usageBoost = Math.min(usage.count, 10) * 0.3 + recency * 2;
        // Penalize unreliable tools
        if (usage.count > 0) {
          const successRate = (usage.count - usage.errors) / usage.count;
          usageBoost *= 0.5 + successRate * 0.5;
        }
      }

      const total = keywordScore + usageBoost;

      if (total > 0 || exactMatch) {
        const recommendation = {
          tool,
          score: Math.round(total * 100) / 100
        };
        if (includeScore) {
          recommendation.reasons = [];
          if (keywordScore > 0) recommendation.reasons.push('keyword');
          if (usageBoost > 0) recommendation.reasons.push('usage');
        }
        scored.push(recommendation);
      }
    }

    const ranked = scored.sort((a, b) => b.score - a.score).slice(0, limit);

    return includeScore ? ranked : ranked.map(r => r.tool);
  }

  /**
   * Recommend tools for a task (alias of match with friendlier API)
   *
   * @param {string} task - Task description
   * @param {Array<object>} tools - Candidate tools
   * @param {object} options - Options
   * @returns {Array<object>} - Ranked recommendations
   */
  recommend(task, tools, options = {}) {
    return this.match(task, tools, options);
  }

  /**
   * Build a stable identity hash for a usage event (for dedup)
   *
   * @param {string} task - Task text
   * @param {string} tool - Tool name
   * @returns {string} - Event hash
   */
  eventKey(task, tool) {
    return hashString(`${tool}:${task}`);
  }

  /**
   * Reset all learned usage data
   */
  reset() {
    this.usage.clear();
    this.history = [];
  }
}

export default Recommender;
