import { logger } from "@/lib/utils/logger";
import { NextResponse } from 'next/server';
import { executeClickHouseQuery } from '@/lib/clickhouse/index';
import { buildTimeseriesBatchQuery, type TimeseriesBatchDefinition } from '@/lib/clickhouse/queries/timeseries';
import { withClusterAccess } from '@/lib/auth/middleware';
import { timeseriesCache } from '@/lib/cache/timeseries-cache';
import { getTimeseriesMetricGroup, groupTimeseriesMetrics } from '@/lib/metrics/timeseries-groups';
import { resolveTimeseriesRange, TimeseriesRangeError } from '@/lib/metrics/timeseries-range';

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

function isMissingColumnError(error: unknown): boolean {
  return (error as { type?: unknown } | undefined)?.type === 'UNKNOWN_IDENTIFIER';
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

      const cacheScopeClusterId = `${id}:user:${userId ?? 'anonymous'}`;
      const cachedMetrics: Record<string, unknown[]> = bypassCache ? {} : Object.fromEntries(
        requestedMetrics.flatMap((metric) => {
          const data = timeseriesCache.get<unknown[]>(cacheScopeClusterId, [metric], resolvedRange.cacheKey);
          return data ? [[metric, data]] : [];
        })
      );
      const missingMetrics = requestedMetrics.filter((metric) => !cachedMetrics[metric]);
      const requestCacheKey = `${cacheScopeClusterId}:${resolvedRange.cacheKey}:${[...missingMetrics].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(',')}`;
      const pendingRequestKey = `${requestCacheKey}:refresh=${bypassCache ? '1' : '0'}`;

      const runBatch = async ({ table, metrics, query, label, split }: TimeseriesBatchDefinition): Promise<QueryResult[]> => {
        const timeoutMs = TABLE_TIMEOUT_MS[table] ?? 20_000;
        let queryError: unknown;

        try {
          const rows = await withTimeout(
            executeClickHouseQuery(id, query, undefined, userId, {
              label,
              onError: (error) => { queryError = error; },
            }),
            timeoutMs,
            label
          );

          // Older servers lack some log columns. Halve the batch until only the metrics that need them fail.
          if (metrics.length > 1 && isMissingColumnError(queryError)) {
            const middle = Math.ceil(metrics.length / 2);
            const halves = [metrics.slice(0, middle), metrics.slice(middle)]
              .map((half) => runBatch(buildTimeseriesBatchQuery(half, resolvedRange)));
            return (await Promise.all(halves)).flat();
          }

          const rowsByMetric = split(rows ?? []);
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

      // A refresh skips reading the cache but still updates it. Failed metrics stay uncached.
      const fetchedMetrics = Object.entries(responsePayload.metrics);
      fetchedMetrics.forEach(([metric, data]) => {
        timeseriesCache.set(cacheScopeClusterId, [metric], resolvedRange.cacheKey, data);
      });

      if (fetchedMetrics.length > 0) {
 logger.debug('[Timeseries API] :', { clusterId: id, success: fetchedMetrics.length, errors: Object.keys(responsePayload.errors).length, cacheKey: resolvedRange.cacheKey });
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
