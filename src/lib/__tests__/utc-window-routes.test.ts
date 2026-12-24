// @vitest-environment node
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthedHandler } from '@/lib/auth/middleware';

const mocks = vi.hoisted(() => ({ executeClickHouseQuery: vi.fn() }));

vi.mock('@/lib/clickhouse/index', () => ({ executeClickHouseQuery: mocks.executeClickHouseQuery }));
vi.mock('@/lib/utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/prisma', () => ({
  prisma: { cluster: { findUnique: vi.fn().mockResolvedValue({ id: 'c1', name: 'Cluster' }) } },
}));
vi.mock('@/lib/auth/middleware', () => {
  const withUser = (handler: AuthedHandler) =>
    (request: NextRequest, context: { params: Promise<Record<string, string>> }) =>
      handler(request, context, { id: 'u1', name: 'User', email: 'user@example.com', role: 'admin' });
  return { withClusterAdmin: withUser, withAuth: withUser, withRole: withUser };
});
vi.mock('@/lib/auth/permissions', () => ({ hasClusterPermission: vi.fn().mockResolvedValue(true) }));

import { GET as getClickHouseAudit } from '@/app/api/audit/ch/route';
import { GET as getUserStats } from '@/app/api/clusters/[id]/user-stats/route';

const RANGE = 'mode=absolute&from=2026-06-01T16:00&to=2026-06-01T17:00&timezone=UTC';

// event_date holds the server's local date: 16:00 UTC on June 1 is already June 2 in Seoul.
describe('time ranges on servers that are not in UTC', () => {
  beforeEach(() => {
    mocks.executeClickHouseQuery.mockReset();
    mocks.executeClickHouseQuery.mockResolvedValue([]);
  });

  it.each([
    ['user statistics', () => getUserStats(
      new NextRequest(`http://localhost/api/clusters/c1/user-stats?${RANGE}`),
      { params: Promise.resolve({ id: 'c1' }) },
    )],
    ['ClickHouse audit', () => getClickHouseAudit(
      new NextRequest(`http://localhost/api/audit/ch?clusterId=c1&${RANGE}`),
      { params: Promise.resolve({}) },
    )],
  ])('%s reads the UTC range and the neighbouring dates', async (_name, request) => {
    await request();

    const query = String(mocks.executeClickHouseQuery.mock.calls[0]?.[1]);
    expect(query).toContain("event_date >= toDate('2026-06-01') - 1");
    expect(query).toContain("event_date <= toDate('2026-06-01') + 1");
    expect(query).toMatch(/event_time >= toDateTime\('2026-06-01[T ]16:00:00', 'UTC'\)/);
    expect(query).toMatch(/event_time < toDateTime\('2026-06-01[T ]17:00:00', 'UTC'\)/);
  });
});
