// @vitest-environment node

import { createClient } from '@clickhouse/client';
import { describe, expect, it } from 'vitest';
import { SnapshotQueries } from './snapshot';

// Set CLICKHOUSE_TEST_URL to a ClickHouse instance with a local entry in system.clusters.
const url = process.env.CLICKHOUSE_TEST_URL;

describe.runIf(Boolean(url))('Dashboard snapshots with the legacy ClickHouse analyzer', () => {
  it.each([
    ['summary', SnapshotQueries.getAsyncMetricsOverviewSummary],
    ['minimal', SnapshotQueries.getAsyncMetricsOverviewMinimal],
  ] as const)('executes the %s snapshot with enable_analyzer = 0', async (_name, buildQuery) => {
    const client = createClient({ url });

    try {
      const result = await client.query({
        query: buildQuery(),
        format: 'JSONEachRow',
        clickhouse_settings: { enable_analyzer: 0, wait_end_of_query: 1 },
      });
      const rows = await result.json();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveProperty('cpu_usage_percent');
      expect(rows[0]).toHaveProperty('usage_percent');
      expect(rows[0]).toHaveProperty('max_lag_seconds', expect.any(Number));
    } finally {
      await client.close();
    }
  });
});
