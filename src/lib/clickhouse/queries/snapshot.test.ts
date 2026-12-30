import { describe, expect, it } from 'vitest';
import {
  CPU_IDLE_METRIC_FILTER,
  CPU_IDLE_RATIO_SQL,
  LIVE_ASYNC_METRICS_SQL,
} from './helpers';
import { SnapshotQueries } from './snapshot';

describe('SnapshotQueries CPU usage', () => {
  it.each(Object.entries({
    summary: SnapshotQueries.getAsyncMetricsOverviewSummary,
    minimal: SnapshotQueries.getAsyncMetricsOverviewMinimal,
  }))('requires a valid CPU reading from every configured endpoint in the %s snapshot', (_name, buildQuery) => {
    const query = buildQuery();
    const clusterLookup = '(SELECT cluster FROM system.clusters WHERE is_local = 1 LIMIT 1)';
    const normalizedQuery = query.replace(/\s+/g, ' ');

    expect(normalizedQuery).toContain(
      `SELECT uniqExact(host_name, port) FROM system.clusters WHERE cluster = ${clusterLookup} ) AS expected_endpoints`,
    );
    expect(normalizedQuery).toContain(`FROM clusterAllReplicas( ${clusterLookup},`);
    expect(query).toContain('_shard_num AS endpoint');
    expect(query).toContain('GROUP BY endpoint');
    expect(query).toContain(`${CPU_IDLE_RATIO_SQL} AS cpu_idle_ratio`);
    expect(query).toContain(`OR ${CPU_IDLE_METRIC_FILTER}`);
    expect(query).toContain(`view(${LIVE_ASYNC_METRICS_SQL})`);
    expect(query).toMatch(/if\(\s+expected_endpoints > 0 AND count\(cpu_idle_ratio\) = expected_endpoints,\s+round\(100 \* \(1 - avgOrNull\(least\(cpu_idle_ratio, 1\)\)\), 2\),\s+NULL\s+\) AS cpu_usage_percent/);
  });
});

describe('SnapshotQueries system log filters', () => {
  it('uses PREWHERE for recent query snapshots', () => {
    const query = SnapshotQueries.getQueryOverviewSummary();

    expect(query).toContain('PREWHERE event_date >= toDate(now() - INTERVAL 1 DAY)');
    expect(query).toContain("event_time >= now() - INTERVAL 1 MINUTE");
    expect(query).toContain("WHERE type IN ('QueryStart', 'QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses bounded PREWHERE for recent metric_log summaries', () => {
    const query = SnapshotQueries.getMetricLogOverviewSummary();

    expect(query).toContain('PREWHERE event_date >= today() - 1');
    expect(query).toContain("event_time >= now() - INTERVAL 1 MINUTE");
    expect(query).toContain('event_time < now()');
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses PREWHERE for seven-day query error snapshots', () => {
    const query = SnapshotQueries.getSystemErrors();

    expect(query).toContain('PREWHERE event_date >= toDate(now() - INTERVAL 7 DAY)');
    expect(query).toContain("event_time >= now() - INTERVAL 7 DAY");
    expect(query).toContain("WHERE type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses PREWHERE for windowed recent query lists', () => {
    const query = SnapshotQueries.getRecentQueries(
      {
        startUtc: '2026-06-01T00:00:00',
        endUtc: '2026-06-01T01:00:00',
      },
      { limit: 10, offset: 20, searchTerm: "select 1" }
    );

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("event_date <= toDate('2026-06-01') + 1");
    expect(query).toContain("event_time >= toDateTime('2026-06-01T00:00:00', 'UTC')");
    expect(query).toContain("event_time < toDateTime('2026-06-01T01:00:00', 'UTC')");
    expect(query).toContain("WHERE type IN ('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')");
    expect(query).toContain('AND initial_query_id = query_id');
    expect(query).toContain("AND query NOT LIKE '%system.query_log%'");
    expect(query).toContain("positionCaseInsensitiveUTF8(query, {search:String}) > 0");
    expect(query).toContain('LIMIT 10 OFFSET 20');
  });

  it('uses PREWHERE for windowed recent query counts', () => {
    const query = SnapshotQueries.getRecentQueriesCount(
      {
        startUtc: '2026-06-01T00:00:00',
        endUtc: '2026-06-01T01:00:00',
      },
      "analyst"
    );

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("WHERE type IN ('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')");
    expect(query).toContain('AND initial_query_id = query_id');
    expect(query).toContain("positionCaseInsensitiveUTF8(user, {search:String}) > 0");
    expect(query).toContain('SELECT count() AS total');
  });

  it('limits failed query lists per user with a window function', () => {
    const query = SnapshotQueries.getFailedQueriesList(
      {
        startUtc: '2026-06-01T00:00:00',
        endUtc: '2026-06-01T01:00:00',
      },
      100
    );

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("WHERE type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')");
    expect(query).toContain('AND initial_query_id = query_id');
    expect(query).toContain('row_number() OVER (');
    expect(query).toContain('PARTITION BY user');
    expect(query).toContain('WHERE user_row_number <= 100');
    expect(query).toContain('ORDER BY user ASC, event_time DESC, query_id DESC');
  });

  it('sums the errors in recent error_log intervals, not the number of rows', () => {
    const query = SnapshotQueries.getConnectionErrors();

    expect(query).toContain('COALESCE(sum(value), 0) AS connection_errors');
    expect(query).toContain('PREWHERE event_date >= toDate(now() - INTERVAL 1 DAY)');
    expect(query).toContain("event_time >= now() - INTERVAL 1 MINUTE");
    expect(query).toContain('WHERE code = 210');
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });
});

describe('SnapshotQueries operations detail timestamps', () => {
  // Created timestamps must be returned raw so the client can format them in the user's timezone.
  const queries = {
    getMutationsDetail: SnapshotQueries.getMutationsDetail(),
    getMutationsDetailForNode: SnapshotQueries.getMutationsDetailForNode(),
    getDDLQueueDetail: SnapshotQueries.getDDLQueueDetail(),
    getDDLQueueDetailForNode: SnapshotQueries.getDDLQueueDetailForNode(),
  };

  it.each(Object.entries(queries))('%s returns create_time without server-side formatting', (_name, query) => {
    expect(query).not.toContain('formatDateTime');
    expect(query).toMatch(/\bcreate_time\b/);
  });

  it('aliases query_create_time as create_time for the DDL queue', () => {
    expect(queries.getDDLQueueDetail).toContain("toTimeZone(query_create_time, 'UTC') AS create_time");
    expect(queries.getDDLQueueDetailForNode).toContain("toTimeZone(query_create_time, 'UTC') AS create_time");
  });
});
