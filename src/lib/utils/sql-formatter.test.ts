import { format } from 'sql-formatter';
import { expect, it, vi } from 'vitest';
import { formatSQLWithFallback } from './sql-formatter';

vi.mock('sql-formatter', { spy: true });

it('preserves ClickHouse lambda operators and case-sensitive column names', async () => {
  const query = 'SELECT cluster, arrayMap(core -> core + 1, [1]) FROM system.clusters';

  const formatted = await formatSQLWithFallback(query, 'clickhouse');

  expect(formatted).not.toBe(query);
  expect(formatted).toMatch(/\bcluster\b/);
  expect(formatted).toMatch(/\bcore\s*->\s*core\b/);
});

it('returns the original ClickHouse SQL when formatting fails', async () => {
  const query = "SELECT and(1, 1), 'WHERE' -- Preserve this comment\nFROM system.one";
  vi.mocked(format).mockImplementationOnce(() => {
    throw new Error('Unsupported ClickHouse syntax');
  });

  await expect(formatSQLWithFallback(query, 'clickhouse')).resolves.toBe(query);
});
