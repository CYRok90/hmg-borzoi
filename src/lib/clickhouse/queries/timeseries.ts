import type { TimeseriesMetricGroup } from '@/lib/metrics/timeseries-groups';
import type { ResolvedTimeseriesRange } from '@/lib/metrics/timeseries-range';
import { getTimeseriesMetricGroup } from '@/lib/metrics/timeseries-groups';
import {
  buildMonitoringQueryExclusion,
  buildSystemLogPrewhere,
  clusterSystemLogTableExpr,
  CPU_IDLE_METRIC_FILTER,
  CPU_IDLE_RATIO_SQL,
  escapeSqlString,
  timeseriesSettingsClause,
} from './helpers';

type TimeseriesWindow = Pick<ResolvedTimeseriesRange, 'startUtc' | 'endUtc' | 'intervalSeconds'>;

export type TimeseriesQueryDefinition = {
  table: TimeseriesMetricGroup;
  query: string;
  label: string;
};

type TimeseriesRow = Record<string, unknown>;

export type TimeseriesBatchDefinition = TimeseriesQueryDefinition & {
  metrics: readonly string[];
  /** Turns the combined rows into the rows each metric's own query would return. */
  split: (rows: TimeseriesRow[]) => Record<string, TimeseriesRow[]>;
};

/** Result column name to aggregate expression. */
type SelectColumns = Record<string, string>;
type MetricLogColumnsBuilder = (window: TimeseriesWindow) => SelectColumns;

function buildWindowBounds(window: TimeseriesWindow) {
  const startUtc = escapeSqlString(window.startUtc);
  const endUtc = escapeSqlString(window.endUtc);
  const startDate = startUtc.slice(0, 10);
  const endDate = endUtc.slice(0, 10);

  return {
    startDateExpr: `toDate('${startDate}')`,
    endDateExpr: `toDate('${endDate}')`,
    startTimeExpr: `toDateTime('${startUtc}', 'UTC')`,
    endTimeExpr: `toDateTime('${endUtc}', 'UTC')`,
  };
}

function buildWindowPrewhere(window: TimeseriesWindow): string {
  return buildSystemLogPrewhere(buildWindowBounds(window));
}

const METRIC_LOG_COLUMN_BUILDERS: Record<string, MetricLogColumnsBuilder> = {
  httpConnections: () => ({ http_connections: 'max(ifNull(CurrentMetric_HTTPConnection, 0))' }),
  tcpConnections: () => ({ tcp_connections: 'max(ifNull(CurrentMetric_TCPConnection, 0))' }),
  interserverConnections: () => ({ interserver_connections: 'max(ifNull(CurrentMetric_InterserverConnection, 0))' }),
  keeperSessions: () => ({ keeper_sessions: 'max(ifNull(CurrentMetric_ZooKeeperSession, 0))' }),
  keeperRequests: (window) => ({ keeper_requests_per_min: `round(sum(ifNull(ProfileEvent_ZooKeeperTransactions, 0)) / (${window.intervalSeconds} / 60), 2)` }),
  keeperExceptions: () => ({ keeper_exceptions: 'round(max(ifNull(CurrentMetric_ZooKeeperSessionExpired, 0)), 2)' }),
  network: (window) => ({
    network_receive_bytes_per_sec: `round(sum(ProfileEvent_NetworkReceiveBytes) / ${window.intervalSeconds}, 2)`,
    network_send_bytes_per_sec: `round(sum(ProfileEvent_NetworkSendBytes) / ${window.intervalSeconds}, 2)`,
  }),
  fileDescriptors: () => ({
    file_descriptors: `
    round(
      avg(ifNull(CurrentMetric_OpenFileForRead, 0)) +
      avg(ifNull(CurrentMetric_OpenFileForWrite, 0)),
      2
    )
    `,
  }),
  backgroundPool: () => ({
    background_tasks: `
    greatest(
      max(ifNull(CurrentMetric_BackgroundCommonPoolTask, 0)),
      0
    )
    + max(ifNull(CurrentMetric_BackgroundFetchesPoolTask, 0))
    + max(ifNull(CurrentMetric_BackgroundMovePoolTask, 0))
    + max(ifNull(CurrentMetric_BackgroundSchedulePoolTask, 0))
    + max(ifNull(CurrentMetric_BackgroundDistributedSchedulePoolTask, 0))
    `,
  }),
  readThroughput: (window) => ({ read_bytes_per_sec: `round(sum(ProfileEvent_SelectedBytes) / ${window.intervalSeconds}, 2)` }),
  writeThroughput: (window) => ({ write_bytes_per_sec: `round(sum(ProfileEvent_InsertedBytes) / ${window.intervalSeconds}, 2)` }),
  readRowCount: () => ({ rows_read: 'sum(ProfileEvent_SelectedRows)' }),
  writeRowCount: () => ({ rows_written: 'sum(ProfileEvent_InsertedRows)' }),
  queryQueue: () => ({ queue_length: 'round(avg(ifNull(CurrentMetric_Query, 0)), 2)' }),
  currentQueryMemory: () => ({ current_memory_bytes: 'round(max(ifNull(CurrentMetric_MemoryTracking, 0)), 2)' }),
  diskIO: (window) => ({
    disk_io_bytes_per_sec: `
    round(
      (sum(ProfileEvent_OSReadBytes) + sum(ProfileEvent_OSWriteBytes)) / ${window.intervalSeconds},
      2
    )
    `,
  }),
  activeMerges: () => ({ active_merges: 'max(CurrentMetric_Merge)' }),
  activeMutations: () => ({ active_mutations: 'max(CurrentMetric_PartMutation)' }),
  distributionQueue: () => ({ queue_files: 'max(CurrentMetric_DistributedFilesToInsert)' }),
  mergeBytes: (window) => ({
    merge_bytes_per_sec: `
    round(
      sum(ProfileEvent_MergedUncompressedBytes) / ${window.intervalSeconds},
      2
    )
    `,
  }),
  mutationBytes: (window) => ({
    mutation_bytes_per_sec: `
    round(
      sum(ProfileEvent_MutatedUncompressedBytes) / ${window.intervalSeconds},
      2
    )
    `,
  }),
  partsCount: () => ({ parts_count: 'round(avg(ifNull(CurrentMetric_PartsActive, 0)), 2)' }),
  insertRateRows: (window) => ({ inserted_rows_per_sec: `round(sum(ifNull(ProfileEvent_InsertedRows, 0)) / ${window.intervalSeconds}, 2)` }),
  mergeRateRows: (window) => ({ merged_rows_per_sec: `round(sum(ifNull(ProfileEvent_MergedRows, 0)) / ${window.intervalSeconds}, 2)` }),
};

function renderColumns(columns: SelectColumns): string {
  return Object.entries(columns)
    .map(([name, expression]) => `${expression.trim()} as ${name}`)
    .join(',\n      ');
}

function pickColumns(row: TimeseriesRow, columns: SelectColumns): TimeseriesRow {
  const picked = Object.keys(columns).map((name) => [name, row[name]]);
  return { time: row.time, hostname: row.hostname, ...Object.fromEntries(picked) };
}

function getMetricLogColumns(metric: string, window: TimeseriesWindow): SelectColumns {
  const buildColumns = METRIC_LOG_COLUMN_BUILDERS[metric];

  if (!buildColumns) {
    throw new Error(`No valid metric found for metric_log: ${metric}`);
  }

  return buildColumns(window);
}

function buildMetricLogTimeseriesQuery(columns: SelectColumns, window: TimeseriesWindow): string {
  return `
    SELECT
      toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
      hostname,
      ${renderColumns(columns)}
    FROM ${clusterSystemLogTableExpr('metric_log')}
    ${buildWindowPrewhere(window)}
    GROUP BY time, hostname
    ORDER BY time, hostname
    SETTINGS ${timeseriesSettingsClause('metric_log')}
  `;
}

function buildCpuHistorySource(window: TimeseriesWindow): string {
  const { startDateExpr, endDateExpr, startTimeExpr, endTimeExpr } = buildWindowBounds(window);

  // system.one lets merge infer a schema even when a replica has no log tables.
  // Each replica filters out its row and returns the same column types.
  // APPLY omits predicates for missing columns and preserves log index pruning.
  return `clusterAllReplicas(
    (SELECT cluster FROM system.clusters WHERE is_local = 1 LIMIT 1),
    view(
      SELECT
        CAST(tupleElement(tuple(COLUMNS('^event_time$'), toDateTime(0)), 1) AS DateTime) AS event_time,
        CAST(tupleElement(tuple(COLUMNS('^hostname$'), ''), 1) AS String) AS hostname,
        CAST(tupleElement(tuple(COLUMNS('^metric$'), ''), 1) AS String) AS metric,
        CAST(tupleElement(tuple(COLUMNS('^value$'), 0.0), 1) AS Float64) AS value
      FROM merge('system', '^(asynchronous_metric_log(_[0-9]+)?|one)$')
      WHERE and(
        _table != 'one',
        COLUMNS('^event_date$') APPLY (day -> day >= ${startDateExpr} AND day <= ${endDateExpr}),
        COLUMNS('^event_time$') APPLY (sample_time -> sample_time >= ${startTimeExpr} AND sample_time < ${endTimeExpr}),
        COLUMNS('^metric$') APPLY (metric -> ${CPU_IDLE_METRIC_FILTER}),
        1
      )
    )
  )`;
}

function buildAsyncMetricLogTimeseriesQuery(metric: string, window: TimeseriesWindow): string {
  if (metric === 'cpu') {
    // Apply the same idle cap as Cluster Health to each sample before averaging over time.
    return `
      SELECT
        toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
        hostname,
        round(100 * (1 - avg(least(idle_ratio, 1))), 2) as cpu_usage_percent
      FROM (
        SELECT event_time, hostname, ${CPU_IDLE_RATIO_SQL} AS idle_ratio
        FROM ${buildCpuHistorySource(window)}
        GROUP BY event_time, hostname
        HAVING idle_ratio IS NOT NULL
      )
      GROUP BY time, hostname
      ORDER BY time, hostname
      SETTINGS ${timeseriesSettingsClause('async_metric_log')}
    `;
  }

  if (metric === 'memory') {
    return `
      SELECT
        time,
        hostname,
        round(memory_rss / nullIf(memory_total, 0) * 100, 2) as memory_usage_percent
      FROM (
        SELECT
          toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
          hostname,
          max(CASE WHEN metric = 'MemoryResident' THEN value ELSE 0 END) as memory_rss,
          max(CASE WHEN metric = 'OSMemoryTotal' THEN value ELSE 0 END) as memory_total
        FROM ${clusterSystemLogTableExpr('asynchronous_metric_log')}
        ${buildWindowPrewhere(window)}
        WHERE metric IN ('MemoryResident', 'OSMemoryTotal')
        GROUP BY time, hostname
      )
      ORDER BY time, hostname
      SETTINGS ${timeseriesSettingsClause('async_metric_log')}
    `;
  }

  if (metric === 'disk') {
    return `
      SELECT
        time,
        hostname,
        round(disk_used / nullIf(disk_total, 0) * 100, 2) as disk_usage_percent
      FROM (
        SELECT
          toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
          hostname,
          max(CASE WHEN metric = 'FilesystemMainPathUsedBytes' THEN value ELSE 0 END) as disk_used,
          max(CASE WHEN metric = 'FilesystemMainPathTotalBytes' THEN value ELSE 0 END) as disk_total
        FROM ${clusterSystemLogTableExpr('asynchronous_metric_log')}
        ${buildWindowPrewhere(window)}
        WHERE metric IN ('FilesystemMainPathUsedBytes', 'FilesystemMainPathTotalBytes')
        GROUP BY time, hostname
      )
      ORDER BY time, hostname
      SETTINGS ${timeseriesSettingsClause('async_metric_log')}
    `;
  }

  if (metric === 'freeDiskSpace') {
    return `
      SELECT
        time,
        hostname,
        round(100 - (disk_used / nullIf(disk_total, 0) * 100), 2) as free_disk_space_percent
      FROM (
        SELECT
          toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
          hostname,
          max(CASE WHEN metric = 'FilesystemMainPathUsedBytes' THEN value ELSE 0 END) as disk_used,
          max(CASE WHEN metric = 'FilesystemMainPathTotalBytes' THEN value ELSE 0 END) as disk_total
        FROM ${clusterSystemLogTableExpr('asynchronous_metric_log')}
        ${buildWindowPrewhere(window)}
        WHERE metric IN ('FilesystemMainPathUsedBytes', 'FilesystemMainPathTotalBytes')
        GROUP BY time, hostname
      )
      ORDER BY time, hostname
      SETTINGS ${timeseriesSettingsClause('async_metric_log')}
    `;
  }

  if (metric === 'replicationLag') {
    return `
      SELECT
        time,
        hostname,
        replication_lag_value as replication_delay_seconds
      FROM (
        SELECT
          toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
          hostname,
          max(CASE WHEN metric = 'ReplicasMaxAbsoluteDelay' THEN value ELSE 0 END) as replication_lag_value
        FROM ${clusterSystemLogTableExpr('asynchronous_metric_log')}
        ${buildWindowPrewhere(window)}
        WHERE metric = 'ReplicasMaxAbsoluteDelay'
        GROUP BY time, hostname
      )
      ORDER BY time, hostname
      SETTINGS ${timeseriesSettingsClause('async_metric_log')}
    `;
  }

  if (metric === 'replicationQueue') {
    return `
      SELECT
        time,
        hostname,
        replication_queue_value as queue_size
      FROM (
        SELECT
          toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
          hostname,
          max(CASE WHEN metric = 'ReplicasSumQueueSize' THEN value ELSE 0 END) as replication_queue_value
        FROM ${clusterSystemLogTableExpr('asynchronous_metric_log')}
        ${buildWindowPrewhere(window)}
        WHERE metric = 'ReplicasSumQueueSize'
        GROUP BY time, hostname
      )
      ORDER BY time, hostname
      SETTINGS ${timeseriesSettingsClause('async_metric_log')}
    `;
  }

  throw new Error(`No valid metric found for async_metric_log: ${metric}`);
}

const QUERY_LOG_COLUMNS: Record<string, SelectColumns> = {
  successQueries: { success_queries: "countIf(type = 'QueryFinish')" },
  failedQueries: { failed_queries: "countIf(type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing'))" },
  queryMemoryUsage: { query_memory_bytes: 'round(maxIf(memory_usage, memory_usage > 0), 2)' },
  queryDuration: { avg_duration_ms: "round(avgIf(query_duration_ms, type = 'QueryFinish'), 2)" },
};

const QUERY_TYPES = ['ALTER', 'CREATE', 'DROP', 'INSERT', 'SELECT'];
const queryTypeColumn = (queryType: string) => `type_${queryType.toLowerCase()}`;

const usesFailedQueries = (metric: string) => metric === 'failedQueries' || metric === 'queryMemoryUsage';

function getQueryLogTypes(metrics: readonly string[]): string {
  return metrics.some(usesFailedQueries)
    ? "('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')"
    : "('QueryFinish')";
}

function buildQueryLogTimeseriesQuery(metric: string, window: TimeseriesWindow): string {
  if (metric === 'queryType') {
    return `
      WITH upper(query) as query_upper
      SELECT
        toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
        hostname,
        multiIf(
          query_upper LIKE 'SELECT%', 'SELECT',
          query_upper LIKE 'INSERT%', 'INSERT',
          query_upper LIKE 'ALTER%', 'ALTER',
          query_upper LIKE 'CREATE%', 'CREATE',
          query_upper LIKE 'DROP%', 'DROP',
          'OTHER'
        ) as query_type,
        count(DISTINCT query_id) as count
      FROM ${clusterSystemLogTableExpr('query_log')}
      ${buildWindowPrewhere(window)}
      WHERE type = 'QueryFinish'
        AND ${buildMonitoringQueryExclusion()}
        AND (
          query_upper LIKE 'SELECT%'
          OR query_upper LIKE 'INSERT%'
          OR query_upper LIKE 'ALTER%'
          OR query_upper LIKE 'CREATE%'
          OR query_upper LIKE 'DROP%'
        )
      GROUP BY time, hostname, query_type
      ORDER BY time, hostname, query_type
      SETTINGS ${timeseriesSettingsClause('query_log')}
    `;
  }

  const columns = QUERY_LOG_COLUMNS[metric];

  if (!columns) {
    throw new Error(`No valid metric found for query_log: ${metric}`);
  }

  return `
    SELECT
      toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
      hostname,
      ${renderColumns(columns)}
    FROM ${clusterSystemLogTableExpr('query_log')}
    ${buildWindowPrewhere(window)}
    WHERE type IN ${getQueryLogTypes([metric])}
      AND ${buildMonitoringQueryExclusion()}
    GROUP BY time, hostname
    ORDER BY time, hostname
    SETTINGS ${timeseriesSettingsClause('query_log')}
  `;
}


function buildConnectionErrorsTimeseriesQuery(window: TimeseriesWindow): string {
  return `
    SELECT
      toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
      hostname,
      round(sum(value) / (${window.intervalSeconds} / 60), 2) as connection_errors
    FROM ${clusterSystemLogTableExpr('error_log')}
    ${buildWindowPrewhere(window)}
    WHERE code = 210
    GROUP BY time, hostname
    ORDER BY time, hostname
    SETTINGS ${timeseriesSettingsClause('error_log')}
  `;
}

export function buildTimeseriesQuery(metric: string, window: TimeseriesWindow): TimeseriesQueryDefinition {
  const table = getTimeseriesMetricGroup(metric);

  if (!table) {
    throw new Error(`Unsupported timeseries metric: ${metric}`);
  }

  switch (table) {
    case 'metric_log':
      return {
        table,
        query: buildMetricLogTimeseriesQuery(getMetricLogColumns(metric, window), window),
        label: `timeseries.metric_log:${metric}`,
      };
    case 'async_metric_log':
      return {
        table,
        query: buildAsyncMetricLogTimeseriesQuery(metric, window),
        label: `timeseries.async_metric_log:${metric}`,
      };
    case 'query_log':
      return {
        table,
        query: buildQueryLogTimeseriesQuery(metric, window),
        label: `timeseries.query_log:${metric}`,
      };
    case 'error_log':
      return {
        table,
        query: buildConnectionErrorsTimeseriesQuery(window),
        label: 'timeseries.error_log:connectionErrors',
      };
    default:
      throw new Error(`Unsupported timeseries table: ${table}`);
  }
}

function buildMetricLogBatch(metrics: readonly string[], window: TimeseriesWindow): TimeseriesBatchDefinition {
  const columnsByMetric = metrics.map((metric) => [metric, getMetricLogColumns(metric, window)] as const);
  const allColumns = Object.assign({}, ...columnsByMetric.map(([, columns]) => columns)) as SelectColumns;

  return {
    table: 'metric_log',
    metrics,
    query: buildMetricLogTimeseriesQuery(allColumns, window),
    label: `timeseries.metric_log:${metrics.join(',')}`,
    split: (rows) => Object.fromEntries(
      columnsByMetric.map(([metric, columns]) => [metric, rows.map((row) => pickColumns(row, columns))])
    ),
  };
}

function splitQueryLogRows(metric: string, rows: TimeseriesRow[]): TimeseriesRow[] {
  // A metric's own query returns no row for a bucket without matching queries.
  const ownRows = usesFailedQueries(metric) ? rows : rows.filter((row) => Number(row.finished_rows) > 0);

  if (metric !== 'queryType') {
    return ownRows.map((row) => pickColumns(row, QUERY_LOG_COLUMNS[metric]));
  }

  return ownRows.flatMap((row) => QUERY_TYPES
    .map((queryType) => ({
      time: row.time, hostname: row.hostname, query_type: queryType, count: row[queryTypeColumn(queryType)],
    }))
    .filter(({ count }) => Number(count) > 0));
}

function buildQueryLogBatch(metrics: readonly string[], window: TimeseriesWindow): TimeseriesBatchDefinition {
  const queryTypeColumns = Object.fromEntries(QUERY_TYPES.map((queryType) => [
    queryTypeColumn(queryType),
    `uniqExactIf(query_id, type = 'QueryFinish' AND upper(query) LIKE '${queryType}%')`,
  ]));
  const columns: SelectColumns = Object.assign(
    { finished_rows: "countIf(type = 'QueryFinish')" },
    ...metrics.map((metric) => metric === 'queryType' ? queryTypeColumns : QUERY_LOG_COLUMNS[metric])
  );

  return {
    table: 'query_log',
    metrics,
    query: `
    SELECT
      toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND, 'UTC') as time,
      hostname,
      ${renderColumns(columns)}
    FROM ${clusterSystemLogTableExpr('query_log')}
    ${buildWindowPrewhere(window)}
    WHERE type IN ${getQueryLogTypes(metrics)}
      AND ${buildMonitoringQueryExclusion()}
    GROUP BY time, hostname
    ORDER BY time, hostname
    SETTINGS ${timeseriesSettingsClause('query_log')}
  `,
    label: `timeseries.query_log:${metrics.join(',')}`,
    split: (rows) => Object.fromEntries(metrics.map((metric) => [metric, splitQueryLogRows(metric, rows)])),
  };
}

// async_metric_log metrics: the metric names each one reads and the columns it returns.
const ASYNC_METRIC_DEFS: Record<string, { names: string[]; columns: SelectColumns; outer: SelectColumns }> = {
  memory: {
    names: ['MemoryResident', 'OSMemoryTotal'],
    columns: {
      memory_rss: "max(CASE WHEN metric = 'MemoryResident' THEN value ELSE 0 END)",
      memory_total: "max(CASE WHEN metric = 'OSMemoryTotal' THEN value ELSE 0 END)",
    },
    outer: { memory_usage_percent: 'round(memory_rss / nullIf(memory_total, 0) * 100, 2)' },
  },
  disk: {
    names: ['FilesystemMainPathUsedBytes', 'FilesystemMainPathTotalBytes'],
    columns: {
      disk_used: "max(CASE WHEN metric = 'FilesystemMainPathUsedBytes' THEN value ELSE 0 END)",
      disk_total: "max(CASE WHEN metric = 'FilesystemMainPathTotalBytes' THEN value ELSE 0 END)",
    },
    outer: { disk_usage_percent: 'round(disk_used / nullIf(disk_total, 0) * 100, 2)' },
  },
  freeDiskSpace: {
    names: ['FilesystemMainPathUsedBytes', 'FilesystemMainPathTotalBytes'],
    columns: {
      disk_used: "max(CASE WHEN metric = 'FilesystemMainPathUsedBytes' THEN value ELSE 0 END)",
      disk_total: "max(CASE WHEN metric = 'FilesystemMainPathTotalBytes' THEN value ELSE 0 END)",
    },
    outer: { free_disk_space_percent: 'round(100 - (disk_used / nullIf(disk_total, 0) * 100), 2)' },
  },
  replicationLag: {
    names: ['ReplicasMaxAbsoluteDelay'],
    columns: { replication_lag_value: "max(CASE WHEN metric = 'ReplicasMaxAbsoluteDelay' THEN value ELSE 0 END)" },
    outer: { replication_delay_seconds: 'replication_lag_value' },
  },
  replicationQueue: {
    names: ['ReplicasSumQueueSize'],
    columns: { replication_queue_value: "max(CASE WHEN metric = 'ReplicasSumQueueSize' THEN value ELSE 0 END)" },
    outer: { queue_size: 'replication_queue_value' },
  },
};

function buildAsyncMetricLogBatch(metrics: readonly string[], window: TimeseriesWindow): TimeseriesBatchDefinition {
  const defs = metrics.map((metric) => {
    const def = ASYNC_METRIC_DEFS[metric];
    if (!def) throw new Error(`No valid metric found for async_metric_log batch: ${metric}`);
    return [metric, def] as const;
  });
  const names = Array.from(new Set(defs.flatMap(([, def]) => def.names)));
  const inner: SelectColumns = Object.assign({}, ...defs.map(([, def]) => def.columns));
  // A metric's own query returns a row only for buckets that have one of its samples.
  const presence: Record<string, string> = {};
  defs.forEach(([metric, def]) => {
    presence[metric] = `has_${metric.toLowerCase()}`;
    inner[presence[metric]] = `countIf(metric IN (${def.names.map((name) => `'${name}'`).join(', ')}))`;
  });
  const outer: SelectColumns = Object.assign({}, ...defs.map(([, def]) => def.outer), ...defs.map(([metric]) => ({ [presence[metric]]: presence[metric] })));

  return {
    table: 'async_metric_log',
    metrics,
    query: `
      SELECT
        time,
        hostname,
        ${renderColumns(outer)}
      FROM (
        SELECT
          toStartOfInterval(event_time, INTERVAL ${window.intervalSeconds} SECOND) as time,
          hostname,
          ${renderColumns(inner)}
        FROM ${clusterSystemLogTableExpr('asynchronous_metric_log')}
        ${buildWindowPrewhere(window)}
        WHERE metric IN (${names.map((name) => `'${name}'`).join(', ')})
        GROUP BY time, hostname
      )
      ORDER BY time, hostname
      SETTINGS ${timeseriesSettingsClause('async_metric_log')}
    `,
    label: `timeseries.async_metric_log:${metrics.join(',')}`,
    split: (rows) => Object.fromEntries(defs.map(([metric, def]) => [
      metric,
      rows
        .filter((row) => Number(row[presence[metric]]) > 0)
        .map((row) => pickColumns(row, def.outer)),
    ])),
  };
}

/** Builds one query for metrics that belong to the same batch (see groupTimeseriesMetrics). */
export function buildTimeseriesBatchQuery(
  metrics: readonly string[],
  window: TimeseriesWindow
): TimeseriesBatchDefinition {
  const [metric] = metrics;

  if (metrics.length === 1) {
    return { ...buildTimeseriesQuery(metric, window), metrics, split: (rows) => ({ [metric]: rows }) };
  }

  const tables = new Set(metrics.map(getTimeseriesMetricGroup));

  if (tables.size === 1 && tables.has('metric_log')) return buildMetricLogBatch(metrics, window);
  if (tables.size === 1 && tables.has('query_log')) return buildQueryLogBatch(metrics, window);
  if (tables.size === 1 && tables.has('async_metric_log')) return buildAsyncMetricLogBatch(metrics, window);

  throw new Error(`Metrics cannot share one query: ${metrics.join(', ')}`);
}
