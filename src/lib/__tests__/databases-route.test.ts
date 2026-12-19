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

async function requestDatabaseListQuery(): Promise<string> {
  await GET(new NextRequest('http://localhost/api/clusters/c1/databases'), {
    params: Promise.resolve({ id: 'c1' }),
  });
  return String(mocks.executeClickHouseQuery.mock.calls[0]?.[1] ?? '');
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
});
