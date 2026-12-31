import { describe, expect, it } from 'vitest';
import { buildTimeseriesBatchQuery, buildTimeseriesQuery } from './timeseries';

const window = {
  startUtc: '2026-06-01T00:00:00',
  endUtc: '2026-06-01T01:00:00',
  intervalSeconds: 60,
};

describe('buildTimeseriesQuery system log filters', () => {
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
    expect(query).toContain("COLUMNS('^event_date$') APPLY (day -> day >= toDate('2026-06-01') AND day <= toDate('2026-06-01'))");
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

describe('buildTimeseriesBatchQuery', () => {
  const row = { time: '2026-06-01 00:00:00', hostname: 'n1' };

  it('reads metric_log once and gives each metric only its own columns', () => {
    const { query, split } = buildTimeseriesBatchQuery(['httpConnections', 'network'], window);

    expect(query.match(/clusterAllReplicas/g)).toHaveLength(1);
    expect(split([{
      ...row, http_connections: 3, network_receive_bytes_per_sec: 10, network_send_bytes_per_sec: 20,
    }])).toEqual({
      httpConnections: [{ ...row, http_connections: 3 }],
      network: [{ ...row, network_receive_bytes_per_sec: 10, network_send_bytes_per_sec: 20 }],
    });
  });

  it('reads query_log once and omits buckets a metric would not return on its own', () => {
    const { query, split } = buildTimeseriesBatchQuery(['successQueries', 'failedQueries', 'queryDuration'], window);
    const onlyFailures = { ...row, success_queries: 0, failed_queries: 2, avg_duration_ms: null, finished_rows: 0 };

    expect(query.match(/clusterAllReplicas/g)).toHaveLength(1);
    expect(split([onlyFailures])).toEqual({
      successQueries: [],
      failedQueries: [{ ...row, failed_queries: 2 }],
      queryDuration: [],
    });
  });

  it('returns one row per query type that occurred', () => {
    const { split } = buildTimeseriesBatchQuery(['queryType', 'successQueries'], window);

    expect(split([{
      ...row, success_queries: 6, finished_rows: 6,
      type_alter: 0, type_create: 0, type_drop: 0, type_insert: 2, type_select: 4,
    }]).queryType).toEqual([
      { ...row, query_type: 'INSERT', count: 2 },
      { ...row, query_type: 'SELECT', count: 4 },
    ]);
  });

  it.each([
    [['successQueries', 'queryType'], "WHERE type IN ('QueryFinish')\n"],
    [['successQueries', 'failedQueries'], "WHERE type IN ('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')\n"],
    [['queryDuration', 'queryMemoryUsage'], "WHERE type IN ('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')\n"],
  ])('reads failed queries only when %j needs them', (metrics, filter) => {
    expect(buildTimeseriesBatchQuery(metrics, window).query).toContain(filter);
  });

  // The UI reads times without an offset as UTC, whatever the server's time zone is.
  it('groups the shared query_log query by UTC time', () => {
    const { query } = buildTimeseriesBatchQuery(['successQueries', 'queryType'], window);

    expect(query).toMatch(/toStartOfInterval\(event_time, INTERVAL \d+ SECOND, 'UTC'\) as time/);
  });

  it('keeps the plain query for a single metric', () => {
    const batch = buildTimeseriesBatchQuery(['cpu'], window);

    expect(batch.query).toBe(buildTimeseriesQuery('cpu', window).query);
    expect(batch.split([row])).toEqual({ cpu: [row] });
  });
});

describe('server-side guard rails', () => {
  it('bounds every timeseries query with a server time limit and thread cap', () => {
    const cases: Array<[string, string, number]> = [
      ['currentQueryMemory', 'metric_log', 55], ['cpu', 'async_metric_log', 18],
      ['queryDuration', 'query_log', 23], ['connectionErrors', 'error_log', 9],
    ];
    for (const [metric, , seconds] of cases) {
      const query = buildTimeseriesQuery(metric, window).query;
      expect(query).toContain(`skip_unavailable_shards = 1, max_execution_time = ${seconds}, max_threads = 4`);
    }
  });
});

describe('guard-rail fallback', () => {
  it('removes only the guard rails and keeps skip_unavailable_shards', async () => {
    const { withoutTimeseriesGuardRails, isSettingsRejectedError } = await import('./helpers');
    const query = buildTimeseriesQuery('currentQueryMemory', window).query;
    const plain = withoutTimeseriesGuardRails(query);
    expect(plain).toContain('SETTINGS skip_unavailable_shards = 1');
    expect(plain).not.toContain('max_execution_time');
    expect(plain).not.toContain('max_threads');
    expect(isSettingsRejectedError({ type: 'READONLY' })).toBe(true);
    expect(isSettingsRejectedError({ type: 'READONLY_SETTING' })).toBe(true);
    expect(isSettingsRejectedError({ type: 'UNKNOWN_IDENTIFIER' })).toBe(false);
    expect(isSettingsRejectedError(undefined)).toBe(false);
  });
});
