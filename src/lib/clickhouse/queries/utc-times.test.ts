import { describe, expect, it } from 'vitest';
import { getTimeseriesMetricGroup } from '@/lib/metrics/timeseries-groups';
import { SnapshotQueries } from './snapshot';
import { buildTimeseriesQuery } from './timeseries';

const WINDOW = {
  startUtc: '2026-06-01T16:00:00',
  endUtc: '2026-06-01T17:00:00',
  intervalSeconds: 60,
};

// The UI reads times without an offset as UTC, but a server returns them in its own time zone.
describe('times returned by monitoring queries', () => {
  it.each([
    'httpConnections', 'connectionErrors', 'cpu', 'memory', 'disk', 'freeDiskSpace',
    'replicationLag', 'replicationQueue', 'queryType', 'successQueries',
  ])('groups the %s chart by UTC time in the SQL itself', (metric) => {
    expect(getTimeseriesMetricGroup(metric)).toBeTruthy();

    const { query } = buildTimeseriesQuery(metric, WINDOW);

    expect(query.match(/toStartOfInterval\([^)]*\)/g))
      .toEqual(["toStartOfInterval(event_time, INTERVAL 60 SECOND, 'UTC')"]);
  });

  it.each([
    ['query errors', SnapshotQueries.getSystemErrors(), "toTimeZone(max(event_time), 'UTC') AS last_error_time"],
    ['recent queries', SnapshotQueries.getRecentQueries(WINDOW), "toTimeZone(event_time, 'UTC') AS event_time"],
    ['failed queries', SnapshotQueries.getFailedQueriesList(WINDOW), "toTimeZone(event_time, 'UTC') AS event_time"],
    ['mutations', SnapshotQueries.getMutationsDetail(), "toTimeZone(create_time, 'UTC') AS create_time"],
    ['mutations of a node', SnapshotQueries.getMutationsDetailForNode(), "toTimeZone(create_time, 'UTC') AS create_time"],
    ['DDL queue', SnapshotQueries.getDDLQueueDetail(), "toTimeZone(query_create_time, 'UTC') AS create_time"],
    ['DDL queue of a node', SnapshotQueries.getDDLQueueDetailForNode(), "toTimeZone(query_create_time, 'UTC') AS create_time"],
  ])('returns the time of %s in UTC', (_name, query, expected) => {
    expect(query).toContain(expected);
  });
});
