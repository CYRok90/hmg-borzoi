// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('../prisma', () => ({ prisma: {} }));
vi.mock('../utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { executeQueryWithClient, type UnifiedClickHouseClient } from './index';

describe('executeQueryWithClient', () => {
  // A readonly = 1 profile (code 164) or a constraint on session_timezone (code 452) rejects
  // the whole query when a setting is sent with it. The SQL asks for UTC times instead.
  it('sends no settings, so that profiles that lock them keep working', async () => {
    const query = vi.fn().mockResolvedValue([{ value: 1 }]);

    const rows = await executeQueryWithClient(
      { query } as unknown as UnifiedClickHouseClient,
      'SELECT {value:UInt8} AS value',
      { value: 1 },
    );

    expect(rows).toEqual([{ value: 1 }]);
    expect(query.mock.calls).toEqual([[{ query: 'SELECT {value:UInt8} AS value', query_params: { value: 1 } }]]);
  });
});
