// @vitest-environment node
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthedHandler } from '@/lib/auth/middleware';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock('@/lib/clickhouse/index', () => ({ executeClickHouseQuery: mocks.execute }));
vi.mock('@/lib/utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/auth/middleware', () => ({
  withClusterAccess: (handler: AuthedHandler) =>
    (request: NextRequest, context: { params: Promise<Record<string, string>> }) =>
      handler(request, context, { id: 'u1', name: 'User', email: 'user@example.com', role: 'viewer' }),
}));

import { timeseriesCache } from '@/lib/cache/timeseries-cache';
import { GET } from './route';

async function get(params: Record<string, string>) {
  const search = new URLSearchParams({
    mode: 'absolute', from: '2026-06-01T00:00', to: '2026-06-01T01:00', timezone: 'UTC', ...params,
  });
  const response = await GET(
    new NextRequest(`http://localhost/api/clusters/c1/metrics/timeseries?${search}`),
    { params: Promise.resolve({ id: 'c1' }) },
  );
  return response.json();
}

const connections = (value: number) => [{ time: '2026-06-01 00:00:00', hostname: 'n1', http_connections: value }];

beforeEach(() => {
  timeseriesCache.clear();
  mocks.execute.mockReset();
});

describe('timeseries route cache', () => {
  it('serves the refreshed result to later requests instead of the older cached one', async () => {
    mocks.execute.mockResolvedValueOnce(connections(1)).mockResolvedValueOnce(connections(2));

    await get({ metrics: 'httpConnections' });
    await get({ metrics: 'httpConnections', refresh: '1' });
    const later = await get({ metrics: 'httpConnections' });

    expect(later.metrics.httpConnections).toEqual(connections(2));
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it('does not cache a response that contains a failed metric', async () => {
    mocks.execute.mockImplementation(async (_cluster: string, query: string) =>
      query.includes('http_connections') ? connections(1) : null);

    await get({ metrics: 'httpConnections,cpu' });
    const callsPerLoad = mocks.execute.mock.calls.length;
    await get({ metrics: 'httpConnections,cpu' });

    expect(mocks.execute).toHaveBeenCalledTimes(callsPerLoad * 2);
  });
});
