/**
 * Performance Monitor
 *
 * Lightweight instrumentation for Tool Fabric operations:
 * timed operations, counters, sampled metrics (min/max/avg) and
 * process memory snapshots. No external dependencies.
 *
 * Typical usage:
 *   const monitor = new PerformanceMonitor();
 *   const result = await monitor.timed('parse', () => parser.parse(spec));
 *   monitor.increment('tools_loaded', 5);
 *   monitor.record('conversion_ms', durationMs);
 *   const report = monitor.getReport();
 */

export class PerformanceMonitor {
  constructor(options = {}) {
    /** @type {Map<string, { start: bigint|null, count: number, totalMs: number }>} */
    this.timers = new Map();
    /** @type {Map<string, number>} */
    this.counters = new Map();
    /** @type {Map<string, { count: number, min: number, max: number, sum: number }>} */
    this.samples = new Map();
    this.enabled = options.enabled !== false;
  }

  /**
   * Start a named timer
   *
   * @param {string} name - Timer name
   */
  startTimer(name) {
    if (!this.enabled) return;
    const entry = this.timers.get(name) || { start: null, count: 0, totalMs: 0 };
    entry.start = process.hrtime.bigint();
    this.timers.set(name, entry);
  }

  /**
   * Stop a named timer and record the elapsed duration
   *
   * @param {string} name - Timer name
   * @returns {number} - Elapsed milliseconds (0 when disabled)
   */
  stopTimer(name) {
    if (!this.enabled) return 0;

    const entry = this.timers.get(name);
    if (!entry || entry.start === null) {
      return 0;
    }

    const durationMs = Number(process.hrtime.bigint() - entry.start) / 1e6;
    entry.count += 1;
    entry.totalMs += durationMs;
    entry.start = null;

    // Also record as a sample for min/max/avg reporting
    this._recordSample(name, durationMs);

    return durationMs;
  }

  /**
   * Measure the execution time of a function
   *
   * Supports both sync and async functions.
   *
   * @param {string} name - Timer name
   * @param {Function} fn - Function to time
   * @returns {Promise<any>|any} - Function result
   */
  timed(name, fn) {
    this.startTimer(name);
    try {
      const result = fn();
      if (result && typeof result.then === 'function') {
        return result.finally(() => this.stopTimer(name));
      }
      this.stopTimer(name);
      return result;
    } catch (error) {
      this.stopTimer(name);
      throw error;
    }
  }

  /**
   * Increment a counter
   *
   * @param {string} name - Counter name
   * @param {number} [by=1] - Increment amount
   * @returns {number} - New counter value
   */
  increment(name, by = 1) {
    if (!this.enabled) return 0;
    const next = (this.counters.get(name) || 0) + by;
    this.counters.set(name, next);
    return next;
  }

  /**
   * Record a numeric sample (tracks min/max/avg/count)
   *
   * @param {string} name - Sample name
   * @param {number} value - Sample value
   */
  record(name, value) {
    this._recordSample(name, value);
  }

  /**
   * Record a sample internally
   *
   * @param {string} name - Sample name
   * @param {number} value - Sample value
   */
  _recordSample(name, value) {
    if (!this.enabled) return;

    const entry = this.samples.get(name) || { count: 0, min: Infinity, max: -Infinity, sum: 0 };
    entry.count += 1;
    entry.sum += value;
    entry.min = Math.min(entry.min, value);
    entry.max = Math.max(entry.max, value);
    this.samples.set(name, entry);
  }

  /**
   * Get the current timer value without stopping it
   *
   * @param {string} name - Timer name
   * @returns {number} - Elapsed milliseconds since start
   */
  elapsed(name) {
    const entry = this.timers.get(name);
    if (!entry || entry.start === null) {
      return 0;
    }
    return Number(process.hrtime.bigint() - entry.start) / 1e6;
  }

  /**
   * Get a process memory snapshot
   *
   * @returns {object} - Memory usage (MB) or empty object when disabled
   */
  getMemoryUsage() {
    if (!this.enabled) return {};

    const mem = process.memoryUsage();
    return {
      rssMB: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
      heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100,
      heapTotalMB: Math.round((mem.heapTotal / 1024 / 1024) * 100) / 100,
      externalMB: Math.round((mem.external / 1024 / 1024) * 100) / 100
    };
  }

  /**
   * Get a full performance report
   *
   * @returns {object} - Timers, counters, samples and memory report
   */
  getReport() {
    if (!this.enabled) {
      return { enabled: false };
    }

    const timers = {};
    for (const [name, entry] of this.timers.entries()) {
      timers[name] = {
        count: entry.count,
        totalMs: Math.round(entry.totalMs * 100) / 100,
        averageMs: entry.count > 0
          ? Math.round((entry.totalMs / entry.count) * 100) / 100
          : 0
      };
    }

    const counters = Object.fromEntries(this.counters);

    const samples = {};
    for (const [name, entry] of this.samples.entries()) {
      samples[name] = {
        count: entry.count,
        min: Math.round(entry.min * 100) / 100,
        max: Math.round(entry.max * 100) / 100,
        average: entry.count > 0 ? Math.round((entry.sum / entry.count) * 100) / 100 : 0,
        total: Math.round(entry.sum * 100) / 100
      };
    }

    return {
      enabled: true,
      timers,
      counters,
      samples,
      memory: this.getMemoryUsage(),
      capturedAt: new Date().toISOString()
    };
  }

  /**
   * Reset all instrumentation data
   */
  reset() {
    this.timers.clear();
    this.counters.clear();
    this.samples.clear();
  }
}

export default PerformanceMonitor;
