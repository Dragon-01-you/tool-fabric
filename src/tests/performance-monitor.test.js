/**
 * Performance Monitor Tests
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { PerformanceMonitor } from '../performance/monitor.js';

describe('PerformanceMonitor', () => {
  let monitor;

  beforeEach(() => {
    monitor = new PerformanceMonitor();
  });

  describe('timers', () => {
    it('should measure elapsed time of a sync function', () => {
      const result = monitor.timed('op', () => {
        // Reliable busy-wait using nanosecond-resolution hrtime
        const start = process.hrtime.bigint();
        while (Number(process.hrtime.bigint() - start) / 1e6 < 5) { /* wait */ }
        return 42;
      });

      assert.strictEqual(result, 42);
      const report = monitor.getReport();
      assert.strictEqual(report.timers.op.count, 1);
      assert.ok(report.timers.op.totalMs >= 5);
      assert.ok(report.timers.op.averageMs >= 5);
    });

    it('should measure elapsed time of an async function', async () => {
      const result = await monitor.timed('asyncOp', async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return 'done';
      });

      assert.strictEqual(result, 'done');
      assert.strictEqual(monitor.getReport().timers.asyncOp.count, 1);
    });

    it('should support manual start/stop', () => {
      monitor.startTimer('manual');
      const duration = monitor.stopTimer('manual');
      assert.ok(duration >= 0);
      assert.strictEqual(monitor.getReport().timers.manual.count, 1);
    });
  });

  describe('counters', () => {
    it('should increment counters', () => {
      monitor.increment('tools');
      monitor.increment('tools', 4);
      assert.strictEqual(monitor.getReport().counters.tools, 5);
    });
  });

  describe('samples', () => {
    it('should track min/max/avg', () => {
      monitor.record('latency', 10);
      monitor.record('latency', 20);
      monitor.record('latency', 30);

      const sample = monitor.getReport().samples.latency;
      assert.strictEqual(sample.count, 3);
      assert.strictEqual(sample.min, 10);
      assert.strictEqual(sample.max, 30);
      assert.strictEqual(sample.average, 20);
    });
  });

  describe('memory', () => {
    it('should return memory usage in MB', () => {
      const memory = monitor.getMemoryUsage();
      assert.ok(memory.rssMB > 0);
      assert.ok(memory.heapUsedMB > 0);
    });
  });

  describe('disabled monitor', () => {
    it('should no-op when disabled', () => {
      const disabled = new PerformanceMonitor({ enabled: false });
      disabled.increment('x');
      disabled.record('y', 1);
      disabled.startTimer('z');

      const report = disabled.getReport();
      assert.strictEqual(report.enabled, false);
    });
  });

  describe('reset()', () => {
    it('should clear all data', () => {
      monitor.increment('x');
      monitor.record('y', 1);
      monitor.reset();

      const report = monitor.getReport();
      assert.deepStrictEqual(report.counters, {});
      assert.deepStrictEqual(report.samples, {});
    });
  });
});
