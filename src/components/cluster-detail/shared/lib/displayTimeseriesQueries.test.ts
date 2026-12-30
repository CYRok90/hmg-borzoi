import { describe, expect, it } from 'vitest';
import {
  buildHealthChartQueries,
  buildQueriesPanelDisplayQueries,
  buildUserStatsDisplayQueries,
} from './displayTimeseriesQueries';

const RANGE = { mode: 'absolute', from: '2026-06-01T16:00', to: '2026-06-01T17:00' } as const;

// The copied SQL runs without the application, on a server in any time zone.
describe('SQL shown in the chart inspector', () => {
  it('groups by UTC time like the charts', () => {
    const userStats = buildUserStatsDisplayQueries(RANGE, 'UTC');

    expect(buildHealthChartQueries(RANGE, 'UTC').httpConnections).toMatch(/toStartOfInterval\(event_time, INTERVAL \d+ SECOND, 'UTC'\)/);
    expect(userStats.queryTrend).toMatch(/toStartOfInterval\(event_time, INTERVAL \d+ SECOND, 'UTC'\)/);
    expect(userStats.memoryUsage).toMatch(/toStartOfInterval\(event_time, INTERVAL \d+ SECOND, 'UTC'\)/);
    expect(userStats.readRows).toContain("toDate(event_time, 'UTC') AS date");
  });

  it('returns the time of failed queries in UTC', () => {
    expect(buildQueriesPanelDisplayQueries(RANGE, 'UTC').failedQueries)
      .toContain("toTimeZone(event_time, 'UTC') AS event_time");
  });
});
