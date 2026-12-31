import { logger } from "@/lib/utils/logger";
import { NextResponse } from 'next/server';
import { executeClickHouseQuery } from '@/lib/clickhouse/index';
import { buildTimeseriesBatchQuery, type TimeseriesBatchDefinition } from '@/lib/clickhouse/queries/timeseries';
import { isSettingsRejectedError, withoutTimeseriesGuardRails } from '@/lib/clickhouse/queries/helpers';
import { withClusterAccess } from '@/lib/auth/middleware';
import { credentialCache } from '@/lib/cache/credential-cache';
import { timeseriesCache } from '@/lib/cache/timeseries-cache';
import { getTimeseriesMetricGroup, groupTimeseriesMetrics } from '@/lib/metrics/timeseries-groups';
import { resolveTimeseriesRange, TimeseriesRangeError } from '@/lib/metrics/timeseries-range';
import { withTimeseriesGate } from '@/lib/metrics/timeseries-gate';

type QueryResult = {
  table: string;
  metric: string;
  data: unknown[] | null;
  error: string | null;
};

type TimeseriesResult = {
  metrics: Record<string, unknown[]>;
  errors: Record<string, string>;
};

const pendingTimeseriesResponses = new Map<string, Promise<TimeseriesResult>>();

const TABLE_TIMEOUT_MS: Record<string, number> = {
  metric_log:             60_000,
  async_metric_log:       20_000,
  query_log:              25_000,
  error_log:              10_000,

};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Query timeout after ${ms}ms [${label}]`)), ms)
    ),
  ]);
}

// One column can fail the whole batch: older servers lack some, and a role may not read others.
const COLUMN_ERROR_TYPES = new Set<unknown>(['UNKNOWN_IDENTIFIER', 'ACCESS_DENIED']);

function isColumnError(error: unknown): boolean {
  return COLUMN_ERROR_TYPES.has((error as { type?: unknown } | undefined)?.type);
}

const EMPTY_DATA_OK_METRICS = new Set(['backgroundPool', 'fileDescriptors']);

export const GET = withClusterAccess(
  async (request, { params }, user) => {
    try {
      const { id } = await params;
      const userId = user?.id;
      const searchParams = request.nextUrl.searchParams;
      const bypassCache = searchParams.has('refresh') || searchParams.get('cache') === 'skip';
      const metricsParam = searchParams.get('metrics') ?? '';
      const requestedMetrics = Array.from(new Set(metricsParam.split(',').map(m => m.trim()).filter(Boolean)));

      if (requestedMetrics.length === 0) {
        return NextResponse.json({ error: 'At least one metric is required.' }, { status: 400 });
      }

      const unsupportedMetrics = requestedMetrics.filter((metric) => !getTimeseriesMetricGroup(metric));
      if (unsupportedMetrics.length > 0) {
        return NextResponse.json(
          { error: `Unsupported metrics: ${unsupportedMetrics.join(', ')}` },
          { status: 400 }
        );
      }

      const resolvedRange = resolveTimeseriesRange({
        mode: searchParams.get('mode'),
        preset: searchParams.get('preset'),
        from: searchParams.get('from'),
        to: searchParams.get('to'),
        timeRange: searchParams.get('timeRange'),
        timezone: searchParams.get('timezone'),
      });

 logger.debug('[Timeseries API] :', {
        clusterId: id,
        requestedMetrics,
        range: resolvedRange.selection,
        intervalSeconds: resolvedRange.intervalSeconds,
      });

      // Charts read with a previous login or cluster address must not be reused, even if they arrive late.
      const cacheScopeClusterId = `${id}:user:${userId ?? 'anonymous'}:credentials:${credentialCache.generation}`;
      const cachedMetrics: Record<string, unknown[]> = bypassCache ? {} : Object.fromEntries(
        requestedMetrics.flatMap((metric) => {
          const data = timeseriesCache.get<unknown[]>(cacheScopeClusterId, [metric], resolvedRange.cacheKey);
          return data ? [[metric, data]] : [];
        })
      );
      // An absolute range that reaches into the present has an unfinished last bucket.
      const rangeComplete = resolvedRange.selection.mode === 'relative'
        || resolvedRange.end.getTime() <= Date.now() - resolvedRange.intervalSeconds * 1000;
      const missingMetrics = requestedMetrics.filter((metric) => !cachedMetrics[metric]);
      const requestCacheKey = `${cacheScopeClusterId}:${resolvedRange.cacheKey}:${[...missingMetrics].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(',')}`;
      const pendingRequestKey = `${requestCacheKey}:refresh=${bypassCache ? '1' : '0'}`;

      const runBatch = async ({ table, metrics, query, label, split }: TimeseriesBatchDefinition): Promise<QueryResult[]> => {
        const timeoutMs = TABLE_TIMEOUT_MS[table] ?? 20_000;
        let queryError: unknown;

        try {
          // The timeout starts once the query holds a slot. Time spent waiting for a slot is
          // bounded by the gate itself, and a query that gave up waiting never reaches ClickHouse.
          const execute = (sql: string) => withTimeseriesGate(cacheScopeClusterId, () =>
            withTimeout(
              executeClickHouseQuery(id, sql, undefined, userId, {
                label,
                onError: (error) => { queryError = error; },
              }),
              timeoutMs,
              label
            )
          );
          let rows = await execute(query);

          // An account profile may forbid changing settings. Retry once without the guard rails
          // so a chart never fails because of them.
          if (rows === null && isSettingsRejectedError(queryError)) {
            queryError = undefined;
            rows = await execute(withoutTimeseriesGuardRails(query));
          }

          // Halve the batch until only the metrics that need the unreadable columns fail.
          if (metrics.length > 1 && isColumnError(queryError)) {
            const middle = Math.ceil(metrics.length / 2);
            const halves = [metrics.slice(0, middle), metrics.slice(middle)]
              .map((half) => runBatch(buildTimeseriesBatchQuery(half, resolvedRange)));
            return (await Promise.all(halves)).flat();
          }

          if (rows === null) {
            return metrics.map((metric) => ({ table, metric, data: null, error: `Failed to query ${table}` }));
          }

          const rowsByMetric = split(rows);
          return metrics.map((metric) => ({ table, metric, data: rowsByMetric[metric], error: null }));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error(`[Timeseries API] ${table} error:`, msg);
          return metrics.map((metric) => ({ table, metric, data: null, error: msg }));
        }
      };

      let responsePayload: TimeseriesResult;

      if (pendingTimeseriesResponses.has(pendingRequestKey)) {
        responsePayload = await pendingTimeseriesResponses.get(pendingRequestKey)!;
      } else {
        const requestedAt = performance.now();
        const responsePromise = (async () => {
          const result: Record<string, unknown[]> = {};
          const errors: Record<string, string> = {};
          const batches = groupTimeseriesMetrics(missingMetrics)
            .map((metrics) => buildTimeseriesBatchQuery(metrics, resolvedRange));
          const results = (await Promise.all(batches.map(runBatch))).flat();

          results.forEach(({ table, metric, data, error }) => {
            if (error) {
              errors[metric] = error;
              return;
            }

            if (!data || data.length === 0) {
              if (EMPTY_DATA_OK_METRICS.has(metric)) {
                result[metric] = [];
              } else {
                errors[metric] = `No data from ${table}`;
              }
              return;
            }

            result[metric] = data;

            if (metric === 'network' && data.length > 0) {
              logger.debug('[Timeseries API] Network sample:', Object.keys(data[0] as Record<string, unknown>));
            }
          });

          // A refresh skips reading the cache but still updates it. Failed metrics stay uncached.
          const cacheTtlMs = timeseriesCache.ttlForInterval(resolvedRange.intervalSeconds, rangeComplete);
          Object.entries(result).forEach(([metric, data]) => {
            timeseriesCache.set(cacheScopeClusterId, [metric], resolvedRange.cacheKey, data, requestedAt, cacheTtlMs);
          });

          return { metrics: result, errors };
        })();

        pendingTimeseriesResponses.set(pendingRequestKey, responsePromise);

        try {
          responsePayload = await responsePromise;
        } finally {
          pendingTimeseriesResponses.delete(pendingRequestKey);
        }
      }

      const responseData = {
        timeRange: resolvedRange.legacyTimeRange ?? searchParams.get('timeRange') ?? null,
        range: resolvedRange.selection,
        timezone: resolvedRange.timezone,
        intervalSeconds: resolvedRange.intervalSeconds,
        intervalMinutes: resolvedRange.intervalMinutes,
        rangeHours: resolvedRange.rangeHours,
        from: resolvedRange.startUtc,
        to: resolvedRange.endUtc,
        metrics: { ...cachedMetrics, ...responsePayload.metrics },
        ...(Object.keys(responsePayload.errors).length > 0 && { errors: responsePayload.errors }),
      };

      const fetchedCount = Object.keys(responsePayload.metrics).length;
      if (fetchedCount > 0) {
 logger.debug('[Timeseries API] :', { clusterId: id, success: fetchedCount, errors: Object.keys(responsePayload.errors).length, cacheKey: resolvedRange.cacheKey });
      }

      return NextResponse.json(responseData);
    } catch (error) {
      if (error instanceof TimeseriesRangeError) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }

      logger.error('[Timeseries API] Fatal error:', error);
      return NextResponse.json(
        { error: 'Failed to fetch timeseries metrics' },
        { status: 500 }
      );
    }
  }
);
