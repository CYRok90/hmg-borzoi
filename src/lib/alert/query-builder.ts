import { quoteIdentifier } from "@/lib/clickhouse/utils";
import { isAlertThresholdOperator } from './thresholds';

// Aggregate calls, including combinators such as -If, -Array and -OrNull. A threshold on
// their result cannot be moved into WHERE. Matching a non-aggregate (for example minus())
// only makes the query wrapped, which filters the same result rows.
const AGGREGATE_CALL_PATTERN =
  /\b(?:count|sum|avg|min|max|any|arg(?:Min|Max)|uniq|quantile|median|group|topK|stddev|var|covar|corr|entropy)\w*\s*\(/i;

export interface FilterOptions {
  columnName?: string;
  thresholds?: Array<{
    operator?: string;
    value?: number;
  }>;
}

export function buildThresholdFilteredQuery(
  originalQuery: string,
  { columnName, thresholds }: FilterOptions,
): { query: string; queryParams?: Record<string, unknown> } {
  if (!columnName || !thresholds?.length) return { query: originalQuery };

  const column = quoteIdentifier(columnName);
  const queryParams: Record<string, number | string> = {};
  const conditions = thresholds.map(({ operator, value }, index) => {
    if (!isAlertThresholdOperator(operator) || typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('Invalid alert threshold');
    }
    const key = `alertThresholdValue${index}`;
    let type = 'Float64';
    let parameter: number | string = value;
    if (Number.isSafeInteger(value)) {
      type = 'Int64';
    } else if (Number.isInteger(value) && Math.abs(value) < 1e21) {
      // Preserve the previous integer literal even outside JS's safe-integer range.
      parameter = String(value);
      const integer = BigInt(parameter);
      type = integer >= -(2n ** 63n) && integer < 2n ** 63n ? 'Int64' : 'Int128';
    }
    queryParams[key] = parameter;
    return `${column} ${operator} {${key}:${type}}`;
  });
  const thresholdCondition = conditions.length === 1 ? conditions[0] : `(${conditions.join(' OR ')})`;
  const queryTrimmed = originalQuery.trim().replace(/;$/, '');
  const wrap = () => ({
    query: `SELECT * FROM (${queryTrimmed}) AS alert_result WHERE ${thresholdCondition}`,
    queryParams,
  });
  const hasAggregateInSelect = AGGREGATE_CALL_PATTERN.test(queryTrimmed);
  if (hasAggregateInSelect || columnName.includes('(')) return wrap();

  // Bound the lookahead's backtracking even for long runs of whitespace.
  const clauseTerminator = String.raw`\s*(?:GROUP\s{1,20}BY|ORDER\s{1,20}BY|LIMIT|FORMAT|SETTINGS|$)`;

  const hasGroupBy = /\bGROUP\s+BY\b/i.test(queryTrimmed);

  if (hasGroupBy) {
    const hasHaving = /\bHAVING\b/i.test(queryTrimmed);

    if (hasHaving) {
      const result = queryTrimmed.replace(
        new RegExp(String.raw`(\bHAVING\b[\s\S]+?)(?=${clauseTerminator})`, 'i'),
        (_match, clause: string) => `${clause} AND ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    } else {
      const result = queryTrimmed.replace(
        new RegExp(String.raw`(\bGROUP\s+BY\b[\s\S]+?)(?=${clauseTerminator})`, 'i'),
        (_match, clause: string) => `${clause} HAVING ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    }
  } else {
    const hasWhere = /\bWHERE\b/i.test(queryTrimmed);

    if (hasWhere) {
      const result = queryTrimmed.replace(
        new RegExp(String.raw`(\bWHERE\b[\s\S]+?)(?=${clauseTerminator})`, 'i'),
        (_match, clause: string) => `${clause} AND ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    } else {
      const result = queryTrimmed.replace(
        /(\bFROM\b[\s\S]+?)(?=\s*(?:WHERE|GROUP\s{1,20}BY|ORDER\s{1,20}BY|LIMIT|FORMAT|SETTINGS|$))/i,
        (_match, clause: string) => `${clause} WHERE ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    }
  }
}
