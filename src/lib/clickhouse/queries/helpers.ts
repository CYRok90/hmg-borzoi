import { escapeSqlString } from '../utils';

export { escapeSqlString };

const NORMALIZED_CPU_IDLE_METRIC = "metric = 'OSIdleTimeNormalized'";
const PER_CORE_CPU_IDLE_METRIC_NAME = 'OSIdleTimeCPU';
const PER_CORE_CPU_IDLE_METRIC = `startsWith(metric, '${PER_CORE_CPU_IDLE_METRIC_NAME}')`;
const VALID_CPU_IDLE_VALUE = 'isFinite(value) AND value >= 0';

export const CPU_IDLE_METRIC_FILTER = `(${PER_CORE_CPU_IDLE_METRIC} OR ${NORMALIZED_CPU_IDLE_METRIC})`;

export const CPU_IDLE_RATIO_SQL = `coalesce(
  avgOrNullIf(value, ${PER_CORE_CPU_IDLE_METRIC} AND ${VALID_CPU_IDLE_VALUE}),
  avgOrNullIf(value, ${NORMALIZED_CPU_IDLE_METRIC} AND ${VALID_CPU_IDLE_VALUE})
)`;

// ClickHouse 26.8 stores live per-core values in a map. On older servers COLUMNS
// matches nothing, so the only tuple element is the empty fallback map.
const ASYNC_METRIC_MAP_SQL =
  "tupleElement(tuple(COLUMNS('^key_values$'), CAST(map(), 'Map(String, Float64)')), 1)";

export const LIVE_ASYNC_METRICS_SQL = `
  SELECT hostName() AS node, metric,
    if(
      metric = '${PER_CORE_CPU_IDLE_METRIC_NAME}',
      coalesce(
        arrayReduce('avgOrNull', arrayFilter(idle -> isFinite(idle) AND idle >= 0, mapValues(${ASYNC_METRIC_MAP_SQL}))),
        metrics.value
      ),
      metrics.value
    ) AS value
  FROM system.asynchronous_metrics AS metrics
`;

const DEFAULT_CLUSTER_EXPR = '(SELECT cluster FROM system.clusters WHERE is_local = 1 LIMIT 1)';

const MONITORING_QUERY_PATTERNS = [
  'system.query_log',
  'system.metric_log',
  'system.asynchronous_metric_log',
  'system.error_log',
  'system.part_log',
  'system.trace_log',
];

export function systemTableExpr(table: string): string {
  return `system.${table}`;
}

export function buildMonitoringQueryExclusion(column: string = 'query'): string {
  return MONITORING_QUERY_PATTERNS
    .map((pattern) => `${column} NOT LIKE '%${escapeSqlString(pattern)}%'`)
    .join('\n        AND ');
}

export type SystemLogPrewhereParams = {
  startDateExpr: string;
  endDateExpr?: string;
  startTimeExpr: string;
  endTimeExpr?: string;
};

export function buildSystemLogPrewhere(params: SystemLogPrewhereParams): string {
  const conditions = [`event_date >= ${params.startDateExpr}`];

  if (params.endDateExpr) {
    conditions.push(`event_date <= ${params.endDateExpr}`);
  }

  conditions.push(`event_time >= ${params.startTimeExpr}`);

  if (params.endTimeExpr) {
    conditions.push(`event_time < ${params.endTimeExpr}`);
  }

  return `PREWHERE ${conditions.join('\n      AND ')}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function clusterSystemLogTableExpr(
  table: string,
  clusterExpr: string = DEFAULT_CLUSTER_EXPR
): string {
  const escapedTable = escapeRegex(table);
  return `clusterAllReplicas(
  ${clusterExpr},
  merge('system', '^${escapedTable}(_\\\\d+)?$')
)`;
}

/**
 * Server-side guard rails for monitoring reads of system log tables.
 * The API-level Promise.race timeouts never cancel the SQL, so a slow chart query kept running
 * on every replica after the browser gave up. max_execution_time makes the server stop it, and
 * max_threads bounds the CPU one chart query may take on each replica.
 */
const TIMESERIES_MAX_EXECUTION_SECONDS: Record<string, number> = {
  metric_log: 55,
  async_metric_log: 18,
  query_log: 23,
  error_log: 9,
};

function readPositiveInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function timeseriesSettingsClause(table: string): string {
  const maxExecutionTime = TIMESERIES_MAX_EXECUTION_SECONDS[table] ?? 18;
  const maxThreads = readPositiveInt('BORZOI_TIMESERIES_MAX_THREADS', 4);
  return [
    'skip_unavailable_shards = 1',
    `max_execution_time = ${maxExecutionTime}`,
    `max_threads = ${maxThreads}`,
  ].join(', ');
}

/** ClickHouse error types raised when the account's profile forbids changing query settings. */
const SETTINGS_REJECTED_ERROR_TYPES = new Set([
  'READONLY',
  'SETTING_CONSTRAINT_VIOLATION',
  'READONLY_SETTING',
  'UNKNOWN_SETTING',
]);

export function isSettingsRejectedError(error: unknown): boolean {
  const type = (error as { type?: unknown } | undefined)?.type;
  return typeof type === 'string' && SETTINGS_REJECTED_ERROR_TYPES.has(type);
}

/** Removes the guard-rail settings added by timeseriesSettingsClause, keeping the original behaviour. */
export function withoutTimeseriesGuardRails(query: string): string {
  return query.replace(/SETTINGS skip_unavailable_shards = 1, max_execution_time = \d+, max_threads = \d+/g, 'SETTINGS skip_unavailable_shards = 1');
}
