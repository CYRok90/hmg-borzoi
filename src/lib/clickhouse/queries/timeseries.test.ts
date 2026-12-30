import { describe, expect, it } from 'vitest';
import { buildTimeseriesQuery } from './timeseries';

const window = {
  startUtc: '2026-06-01T00:00:00',
  endUtc: '2026-06-01T01:00:00',
  intervalSeconds: 60,
};

describe('buildTimeseriesQuery system log filters', () => {
  // event_date holds the server's local date, which can be a day ahead of or behind UTC.
  it.each(['successQueries', 'httpConnections', 'memory', 'connectionErrors'])(
    'includes the neighbouring dates for %s', (metric) => {
      const query = buildTimeseriesQuery(metric, window).query;

      expect(query).toContain(`event_date >= toDate('${window.startUtc.slice(0, 10)}') - 1`);
      expect(query).toContain(`event_date <= toDate('${window.endUtc.slice(0, 10)}') + 1`);
    });

  it('uses PREWHERE for metric_log metrics', () => {
    const query = buildTimeseriesQuery('currentQueryMemory', window).query;

    expect(query).toContain('as current_memory_bytes');
    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("event_time < toDateTime('2026-06-01T01:00:00', 'UTC')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses per-node host idle samples for the CPU history', () => {
    const { query, table } = buildTimeseriesQuery('cpu', window);

    expect(table).toBe('async_metric_log');
    expect(query).toContain("coalesce(\n  avgOrNullIf(value, startsWith(metric, 'OSIdleTimeCPU') AND isFinite(value) AND value >= 0),");
    expect(query).toContain("avgOrNullIf(value, metric = 'OSIdleTimeNormalized' AND isFinite(value) AND value >= 0)");
    expect(query).toContain("COLUMNS('^metric$') APPLY (metric -> (startsWith(metric, 'OSIdleTimeCPU') OR metric = 'OSIdleTimeNormalized'))");
    expect(query).toContain('GROUP BY event_time, hostname');
    expect(query).toContain('HAVING idle_ratio IS NOT NULL');
    expect(query).toContain('round(100 * (1 - avg(least(idle_ratio, 1))), 2) as cpu_usage_percent');
    expect(query).toContain('GROUP BY time, hostname');
  });

  it('keeps the CPU log query valid on replicas with and without the log', () => {
    const { query } = buildTimeseriesQuery('cpu', window);

    expect(query).toMatch(/FROM clusterAllReplicas\([\s\S]*?view\(/);
    expect(query).toContain("merge('system', '^(asynchronous_metric_log(_[0-9]+)?|one)$')");
    expect(query).toContain("_table != 'one'");
    expect(query).toContain("COLUMNS('^event_time$'), toDateTime(0)), 1) AS DateTime) AS event_time");
    expect(query).toContain("COLUMNS('^hostname$'), ''), 1) AS String) AS hostname");
    expect(query).toContain("COLUMNS('^metric$'), ''), 1) AS String) AS metric");
    expect(query).toContain("COLUMNS('^value$'), 0.0), 1) AS Float64) AS value");
    expect(query).toContain("COLUMNS('^event_date$') APPLY (day -> day >= toDate('2026-06-01') - 1 AND day <= toDate('2026-06-01') + 1)");
    expect(query).toContain("COLUMNS('^event_time$') APPLY (sample_time -> sample_time >= toDateTime('2026-06-01T00:00:00', 'UTC') AND sample_time < toDateTime('2026-06-01T01:00:00', 'UTC'))");
  });

  it('uses PREWHERE for async_metric_log metrics', () => {
    const query = buildTimeseriesQuery('memory', window).query;

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("WHERE metric IN ('MemoryResident', 'OSMemoryTotal')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses PREWHERE for query_log metrics', () => {
    const query = buildTimeseriesQuery('queryDuration', window).query;

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("WHERE type IN ('QueryFinish')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('normalizes the sum of error_log values to errors per minute', () => {
    const query = buildTimeseriesQuery('connectionErrors', { ...window, intervalSeconds: 300 }).query;

    expect(query).toContain('round(sum(value) / (300 / 60), 2) as connection_errors');
    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain('WHERE code = 210');
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });
});
