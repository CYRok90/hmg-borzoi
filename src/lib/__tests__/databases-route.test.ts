// @vitest-environment node
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthedHandler } from '@/lib/auth/middleware';

const mocks = vi.hoisted(() => ({
  executeClickHouseQuery: vi.fn(),
}));

vi.mock('@/lib/clickhouse/index', () => ({ executeClickHouseQuery: mocks.executeClickHouseQuery }));
vi.mock('@/lib/utils/logger', () => ({ logger: { debug: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/auth/middleware', () => ({
  withClusterAccess: (handler: AuthedHandler) =>
    (request: NextRequest, context: { params: Promise<Record<string, string>> }) =>
      handler(request, context, { id: 'u1', name: 'User', email: 'user@example.com', role: 'admin' }),
}));

import { GET } from '@/app/api/clusters/[id]/databases/route';

type QueryContext = { onError?: (error: unknown) => void };

async function requestDatabases(): Promise<Response> {
  return GET(new NextRequest('http://localhost/api/clusters/c1/databases'), {
    params: Promise.resolve({ id: 'c1' }),
  });
}

async function requestDatabaseListQuery(): Promise<string> {
  await requestDatabases();
  return String(mocks.executeClickHouseQuery.mock.calls[0]?.[1] ?? '');
}

// executeClickHouseQuery resolves to null when a query fails and passes the error to onError.
function failNextQuery(code: string) {
  mocks.executeClickHouseQuery.mockImplementationOnce(
    async (_id: string, _query: string, _params: unknown, _userId: string, context?: QueryContext) => {
      context?.onError?.(Object.assign(new Error('Query failed'), { code }));
      return null;
    },
  );
}

describe('GET /api/clusters/[id]/databases', () => {
  beforeEach(() => {
    mocks.executeClickHouseQuery.mockReset();
    mocks.executeClickHouseQuery.mockResolvedValue([]);
  });

  // Building the list from system.tables left out databases with no tables, such as
  // `default` on a new cluster or a database that was just created.
  it('lists every database, including those with no tables', async () => {
    const query = await requestDatabaseListQuery();

    expect(query).toMatch(/FROM clusterAllReplicas\([\s\S]*?,\s*system\.databases\)/);
    expect(query).toMatch(/LEFT JOIN/);
  });

  // any(engine) over system.tables reported a table engine (for example
  // SummingMergeTree) as the database engine.
  it('reports the database engine from system.databases', async () => {
    const query = await requestDatabaseListQuery();

    expect(query).toMatch(/any\(engine\) AS engine\s+FROM clusterAllReplicas\([\s\S]*?,\s*system\.databases\)/);
  });

  // With join_use_nulls = 1 an unmatched LEFT JOIN row returns NULL, which DatabaseSelector
  // rendered as an empty badge.
  it('counts zero tables for a database without tables', async () => {
    const query = await requestDatabaseListQuery();

    expect(query).toMatch(/coalesce\(t\.tables, 0\)\s+AS tables/);
  });

  // A role that may read system.tables but not system.databases got an empty list.
  it('lists the databases that have tables when system.databases is not readable', async () => {
    const databases = [{ name: 'shop', engine: '', tables: '1', total_size: '4.04 KiB', total_bytes: '4137' }];
    failNextQuery('497');
    mocks.executeClickHouseQuery.mockResolvedValueOnce(databases);

    const response = await requestDatabases();

    expect(await response.json()).toEqual({ databases });
    expect(mocks.executeClickHouseQuery).toHaveBeenCalledTimes(2);
    const fallbackQuery = String(mocks.executeClickHouseQuery.mock.calls[1]?.[1]);
    expect(fallbackQuery).toContain('system.tables');
    expect(fallbackQuery).not.toContain('system.databases');
  });

  it('does not retry when the query fails for another reason', async () => {
    failNextQuery('159');

    await requestDatabases();

    expect(mocks.executeClickHouseQuery).toHaveBeenCalledTimes(1);
  });
});
