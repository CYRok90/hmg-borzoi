import { describe, expect, it } from 'vitest';

import { buildThresholdFilteredQuery } from '../query-builder';

describe('buildThresholdFilteredQuery', () => {
  it('injects threshold conditions into multiline WHERE clauses before ORDER BY', () => {
    const query = `SELECT
  hostname() AS host,
  getMacro('shard') AS shard,
  getMacro('replica') AS replica,
  database,
  table,
  absolute_delay
FROM clusterAllReplicas('example-cluster-2', system.replicas)
WHERE absolute_delay > 0
  AND is_readonly = 0
  AND is_session_expired = 0
ORDER BY shard`;

    const result = buildThresholdFilteredQuery(query, {
      columnName: 'absolute_delay',
      thresholds: [
        { operator: '>=', value: 1800 },
        { operator: '>=', value: 3600 },
      ],
    });

    expect(result.query).toContain('AND is_session_expired = 0 AND (`absolute_delay` >= {alertThresholdValue0:Int64} OR `absolute_delay` >= {alertThresholdValue1:Int64})');
    expect(result.queryParams).toEqual({
      alertThresholdValue0: 1800, alertThresholdValue1: 3600,
    });
    expect(result.query).not.toContain('ORDER BY shard AND');
  });

  it('injects WHERE before ORDER BY for multiline queries without an existing WHERE clause', () => {
    const query = `SELECT
  host,
  absolute_delay
FROM system.replicas
ORDER BY host`;

    const result = buildThresholdFilteredQuery(query, {
      columnName: 'absolute_delay',
      thresholds: [{ operator: '>=', value: 1800 }],
    });

    expect(result.query).toContain('FROM system.replicas WHERE `absolute_delay` >= {alertThresholdValue0:Int64}');
    expect(result.query).not.toContain('ORDER BY host WHERE');
  });
  it('quotes an unaliased aggregate result column that contains apostrophes', () => {
    const aggregate = "sumIf(amount, status = 'ok')";
    const result = buildThresholdFilteredQuery(`SELECT ${aggregate} FROM payment_totals`, {
      columnName: aggregate,
      thresholds: [{ operator: '>=', value: 1 }],
    });
    expect(result.query).toContain("AS alert_result WHERE `sumIf(amount, status = 'ok')` >= {alertThresholdValue0:Int64}");
    expect(result.queryParams).toEqual({ alertThresholdValue0: 1 });
  });

  // A threshold on an aggregate result cannot go into WHERE: ClickHouse rejects it with
  // "Aggregate function ... is found in WHERE" (code 184), so the scheduled check fails
  // while the rule's Test button, which runs the query unfiltered, still passes.
  it.each([
    ['countIf', "SELECT countIf(type != 'QueryFinish') AS failed FROM system.query_log WHERE event_time > now() - INTERVAL 1 HOUR", 'failed'],
    ['sumIf', "SELECT sumIf(read_bytes, type = 'QueryFinish') AS read_bytes FROM system.query_log WHERE event_time > now() - INTERVAL 1 HOUR", 'read_bytes'],
    ['uniq', 'SELECT uniq(user) AS users FROM system.query_log WHERE event_time > now() - INTERVAL 1 HOUR', 'users'],
    ['uniqExact', 'SELECT uniqExact(query_id) AS queries FROM system.query_log WHERE event_time > now() - INTERVAL 1 HOUR', 'queries'],
    ['quantile', 'SELECT quantile(0.99)(query_duration_ms) AS p99_ms FROM system.query_log WHERE event_time > now() - INTERVAL 1 HOUR', 'p99_ms'],
    ['median', 'SELECT median(query_duration_ms) AS median_ms FROM system.query_log WHERE event_time > now() - INTERVAL 1 HOUR', 'median_ms'],
    ['argMax', 'SELECT argMax(absolute_delay, absolute_delay) AS worst_delay FROM system.replicas WHERE is_readonly = 0', 'worst_delay'],
    ['avgIf without WHERE', 'SELECT avgIf(absolute_delay, absolute_delay > 0) AS avg_delay FROM system.replicas', 'avg_delay'],
    ['deltaSum', 'SELECT deltaSum(value) AS growth FROM system.metric_log WHERE event_time > now() - INTERVAL 1 HOUR', 'growth'],
    ['quantileTDigestIfOrNull', "SELECT quantileTDigestIfOrNull(0.99)(query_duration_ms, type = 'QueryFinish') AS p99_ms FROM system.query_log", 'p99_ms'],
    ['uniq subquery', 'SELECT users FROM (SELECT uniq(user) AS users FROM system.query_log WHERE event_time > now() - INTERVAL 1 HOUR)', 'users'],
  ])('filters a %s result outside the aggregation', (_name, query, columnName) => {
    const result = buildThresholdFilteredQuery(query, {
      columnName,
      thresholds: [{ operator: '>', value: 0 }],
    });

    expect(result.query).toBe(
      `SELECT * FROM (${query}) AS alert_result WHERE \`${columnName}\` > {alertThresholdValue0:Int64}`
    );
  });

  // Wrapping applies the threshold after LIMIT. The query then returns no row although an
  // earlier row meets the threshold, and the scheduler resolves an active alert.
  it.each([
    [
      'a scalar function that starts like an aggregate',
      'SELECT minus(toInt64(number), 1) AS value FROM numbers(5) ORDER BY number LIMIT 1',
      'SELECT minus(toInt64(number), 1) AS value FROM numbers(5) WHERE `value` > {alertThresholdValue0:Int64} ORDER BY number LIMIT 1',
    ],
    [
      'an aggregate with GROUP BY',
      'SELECT host, uniq(user) AS value FROM logins GROUP BY host ORDER BY host LIMIT 1',
      'SELECT host, uniq(user) AS value FROM logins GROUP BY host HAVING `value` > {alertThresholdValue0:Int64} ORDER BY host LIMIT 1',
    ],
    [
      'an aggregate inside a subquery',
      'SELECT value FROM samples WHERE host = (SELECT argMax(host, time) FROM samples) ORDER BY time LIMIT 1',
      'SELECT value FROM samples WHERE host = (SELECT argMax(host, time) FROM samples) AND `value` > {alertThresholdValue0:Int64} ORDER BY time LIMIT 1',
    ],
  ])('applies the threshold before LIMIT for %s', (_name, query, expected) => {
    const result = buildThresholdFilteredQuery(query, {
      columnName: 'value',
      thresholds: [{ operator: '>', value: 0 }],
    });

    expect(result.query).toBe(expected);
  });

  it('keeps integer thresholds exact and binds fractional thresholds as floats', () => {
    const result = buildThresholdFilteredQuery('SELECT amount FROM payment_totals', {
      columnName: 'amount',
      thresholds: [{ operator: '>=', value: -1 }, { operator: '>=', value: 2.5 }],
    });
    expect(result.query).toContain('`amount` >= {alertThresholdValue0:Int64} OR `amount` >= {alertThresholdValue1:Float64}');
    expect(result.queryParams).toEqual({ alertThresholdValue0: -1, alertThresholdValue1: 2.5 });
  });

  it('binds large integer literals without converting them to floating point', () => {
    const result = buildThresholdFilteredQuery('SELECT amount FROM payment_totals', {
      columnName: 'amount',
      thresholds: [{ operator: '>=', value: 1000000000000000000 }, { operator: '>=', value: 100000000000000000000 }],
    });
    expect(result.query).toContain('{alertThresholdValue0:Int64}');
    expect(result.query).toContain('{alertThresholdValue1:Int128}');
    expect(result.queryParams).toEqual({
      alertThresholdValue0: '1000000000000000000',
      alertThresholdValue1: '100000000000000000000',
    });
  });

  it('keeps replacement syntax in a quoted name literal', () => {
    const result = buildThresholdFilteredQuery('SELECT * FROM payment_totals', {
      columnName: 'total$&',
      thresholds: [{ operator: '>=', value: 1 }],
    });
    expect(result.query).toBe('SELECT * FROM payment_totals WHERE `total$&` >= {alertThresholdValue0:Int64}');
  });

  it('rejects an unsupported saved threshold operator', () => {
    expect(() => buildThresholdFilteredQuery('SELECT 5 AS total', {
      columnName: 'total',
      thresholds: [{ operator: 'contains', value: 1 }],
    })).toThrow('Invalid alert threshold');
  });
});
