// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('../prisma', () => ({ prisma: {} }));
vi.mock('../utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { executeQueryWithClient, type UnifiedClickHouseClient } from './index';

describe('executeQueryWithClient', () => {
  // The UI reads times without an offset as UTC, but a server returns them in its own time zone.
  it('asks ClickHouse for times in UTC', async () => {
    const query = vi.fn().mockResolvedValue([]);

    await executeQueryWithClient({ query } as unknown as UnifiedClickHouseClient, 'SELECT now()');

    expect(query).toHaveBeenCalledWith(expect.objectContaining({
      query: 'SELECT now()',
      clickhouse_settings: { session_timezone: 'UTC' },
    }));
  });

  // A readonly = 1 profile rejects every setting change with code 164.
  it('runs the query without the setting for a read-only profile', async () => {
    const rejected = Object.assign(new Error('Cannot modify setting in readonly mode'), { code: '164' });
    const query = vi.fn().mockRejectedValueOnce(rejected).mockResolvedValueOnce([{ value: 1 }]);

    const rows = await executeQueryWithClient({ query } as unknown as UnifiedClickHouseClient, 'SELECT 1 AS value');

    expect(rows).toEqual([{ value: 1 }]);
    expect(query).toHaveBeenLastCalledWith({ query: 'SELECT 1 AS value', query_params: undefined });
  });

  it('does not repeat a query that fails for another reason', async () => {
    const query = vi.fn().mockRejectedValue(Object.assign(new Error('Memory limit exceeded'), { code: '241' }));

    const rows = await executeQueryWithClient({ query } as unknown as UnifiedClickHouseClient, 'SELECT 1');

    expect(rows).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
});
