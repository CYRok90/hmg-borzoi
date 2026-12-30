import { quoteIdentifier } from "@/lib/clickhouse/utils";
import { hasAggregateCall } from './aggregate-functions';
import { isAlertThresholdOperator } from './thresholds';

function withoutSubqueries(query: string): string {
  let result = '';
  let subqueryDepth = 0;
  for (const token of query.split(/(\(\s*(?:SELECT|WITH)\b|[()])/i)) {
    if (subqueryDepth > 0) {
      if (token.startsWith('(')) subqueryDepth += 1;
      else if (token === ')') subqueryDepth -= 1;
    } else if (token.length > 1 && token.startsWith('(')) {
      subqueryDepth = 1;
    } else {
      result += token;
    }
  }
  return result;
}

// ClickHouse rejects an aggregate result in WHERE (code 184), so those queries are wrapped and
// filtered from outside. Wrapping applies the threshold after LIMIT, though, which can drop a
// row that meets it. With LIMIT, wrap only if the threshold would go into WHERE of an aggregation.
function needsWrapping(query: string): boolean {
  if (/\b(sum|avg|count|min|max|any|groupArray)\s*\(/i.test(query)) return true;
  if (!hasAggregateCall(query)) return false;

  const outerQuery = withoutSubqueries(query);
  if (!/\bLIMIT\b/i.test(outerQuery)) return true;
  return hasAggregateCall(outerQuery) && !/\bGROUP\s+BY\b/i.test(outerQuery);
}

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
  if (needsWrapping(queryTrimmed) || columnName.includes('(')) return wrap();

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
