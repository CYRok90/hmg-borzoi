// @vitest-environment node

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTimeseriesBatchQuery, buildTimeseriesQuery } from './timeseries';

// Set CLICKHOUSE_TEST_URL to a ClickHouse instance with a local entry in system.clusters.
const url = process.env.CLICKHOUSE_TEST_URL;

const METRIC_LOG_METRICS = [
  'httpConnections', 'tcpConnections', 'interserverConnections', 'keeperSessions', 'keeperRequests', 'network',
  'fileDescriptors', 'backgroundPool', 'readThroughput', 'writeThroughput', 'readRowCount', 'writeRowCount',
  'queryQueue', 'diskIO', 'activeMerges', 'activeMutations', 'distributionQueue', 'partsCount', 'mergeBytes',
  'mutationBytes', 'currentQueryMemory', 'insertRateRows', 'mergeRateRows',
];
const QUERY_LOG_METRICS = ['successQueries', 'failedQueries', 'queryMemoryUsage', 'queryDuration', 'queryType'];

const toUtc = (time: number) => new Date(time).toISOString().slice(0, 19);

describe.runIf(Boolean(url))('Batched timeseries queries', () => {
  let client: ClickHouseClient;
  let window: { startUtc: string; endUtc: string; intervalSeconds: number };

  const run = async (query: string) =>
    (await client.query({ query, format: 'JSONEachRow' })).json<Record<string, unknown>>();

  beforeAll(async () => {
    client = createClient({ url });
    // A bucket with only a failed query must stay absent from the success charts.
    await client.query({ query: 'SELECT throwIf(1)' }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await run('SELECT count() AS rows FROM numbers(1000)');
    await client.command({ query: 'CREATE TEMPORARY TABLE borzoi_batch_check (n UInt8)' });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await client.command({ query: 'SYSTEM FLUSH LOGS' });
    // The window ends in the past, so the queries below cannot change what is compared.
    const end = Math.floor(Date.now() / 1000) * 1000;
    window = { startUtc: toUtc(end - 10 * 60_000), endUtc: toUtc(end), intervalSeconds: 1 };
  }, 30_000);

  afterAll(async () => { await client?.close(); });

  it.each([['metric_log', METRIC_LOG_METRICS], ['query_log', QUERY_LOG_METRICS]] as const)(
    'returns the same %s rows as the individual queries', async (_table, metrics) => {
      const batch = buildTimeseriesBatchQuery(metrics, window);
      const combined = batch.split(await run(batch.query));

      for (const metric of metrics) {
        const individual = await run(buildTimeseriesQuery(metric, window).query);
        expect(individual.length, metric).toBeGreaterThan(0);
        expect(combined[metric], metric).toEqual(individual);
      }
    }, 60_000);
});
