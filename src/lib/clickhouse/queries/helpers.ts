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

/**
 * event_date holds the server's local date, which can be a day ahead of or behind the
 * requested one. It only narrows the scan, so allow a day on both sides; event_time
 * sets the exact range.
 */
export function buildEventDateConditions(startDateExpr: string, endDateExpr?: string): string[] {
  return [
    `event_date >= ${startDateExpr} - 1`,
    ...(endDateExpr ? [`event_date <= ${endDateExpr} + 1`] : []),
  ];
}

export function buildSystemLogPrewhere(params: SystemLogPrewhereParams): string {
  const conditions = buildEventDateConditions(params.startDateExpr, params.endDateExpr);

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
