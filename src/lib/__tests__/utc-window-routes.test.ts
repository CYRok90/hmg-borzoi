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
import { GET as getClickHouseLogs } from '@/app/api/logs/clickhouse/route';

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

  it('user statistics returns times and dates in UTC', async () => {
    mocks.executeClickHouseQuery.mockResolvedValue([{ user: 'ana', initial_queries: 1 }]);

    await getUserStats(
      new NextRequest(`http://localhost/api/clusters/c1/user-stats?${RANGE}`),
      { params: Promise.resolve({ id: 'c1' }) },
    );

    const queries = mocks.executeClickHouseQuery.mock.calls.map(([, query]) => String(query)).join('\n');
    expect(queries).toMatch(/toTimeZone\(maxIf\(event_time,.*\), 'UTC'\) AS lastActive/);
    expect(queries).toMatch(/toStartOfInterval\(event_time, INTERVAL \d+ SECOND, 'UTC'\) AS time/);
    expect(queries).toContain("toDate(event_time, 'UTC') AS date");
  });

  it('ClickHouse audit returns times in UTC', async () => {
    await getClickHouseAudit(
      new NextRequest(`http://localhost/api/audit/ch?clusterId=c1&${RANGE}`),
      { params: Promise.resolve({}) },
    );

    const queries = mocks.executeClickHouseQuery.mock.calls.map(([, query]) => String(query)).join('\n');
    expect(queries).toContain("toTimeZone(event_time, 'UTC') as timestamp");
  });

  it.each([
    ['errors', 'last_error_time'],
    ['text', 'event_time'],
    ['session', 'event_time'],
    ['crash', 'event_time'],
  ])('ClickHouse %s log returns %s in UTC', async (type, column) => {
    await getClickHouseLogs(
      new NextRequest(`http://localhost/api/logs/clickhouse?clusterId=c1&type=${type}&${RANGE}`),
      { params: Promise.resolve({}) },
    );

    const queries = mocks.executeClickHouseQuery.mock.calls.map(([, query]) => String(query)).join('\n');
    expect(queries).toContain(`toTimeZone(${column}, 'UTC') AS ${column}`);
  });
});
