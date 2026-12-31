// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthedHandler } from '@/lib/auth/middleware';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock('@/lib/clickhouse/index', () => ({ executeClickHouseQuery: mocks.execute }));
vi.mock('@/lib/utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/auth/middleware', () => ({
  withClusterAccess: (handler: AuthedHandler) =>
    (request: NextRequest, context: { params: Promise<Record<string, string>> }) =>
      handler(request, context, { id: 'u1', name: 'User', email: 'user@example.com', role: 'viewer' }),
}));

import { credentialCache } from '@/lib/cache/credential-cache';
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

function deferNextQuery() {
  let resolve!: (rows: unknown[]) => void;
  mocks.execute.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  return (rows: unknown[]) => resolve(rows);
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

  it('queries only the metrics that are not cached yet', async () => {
    const columns = { http_connections: 1, tcp_connections: 2, parts_count: 3 };
    mocks.execute.mockResolvedValue([{ time: 't', hostname: 'n1', ...columns }]);

    await get({ metrics: 'httpConnections,tcpConnections' });
    const body = await get({ metrics: 'httpConnections,partsCount' });

    const lastQuery = String(mocks.execute.mock.calls.at(-1)?.[1]);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    expect(lastQuery).toContain('parts_count');
    expect(lastQuery).not.toContain('http_connections');
    expect(Object.keys(body.metrics).sort()).toEqual(['httpConnections', 'partsCount']);
  });

  it('retries only the failed metric on the next load', async () => {
    mocks.execute.mockImplementation(async (_cluster: string, query: string) =>
      query.includes('http_connections') ? connections(1) : null);

    await get({ metrics: 'httpConnections,cpu' });
    mocks.execute.mockClear();
    const body = await get({ metrics: 'httpConnections,cpu' });

    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(body.metrics.httpConnections).toEqual(connections(1));
    expect(Object.keys(body.errors)).toEqual(['cpu']);
  });

  it.each([
    ["the user's ClickHouse login", () => credentialCache.invalidate('u1', 'c1')],
    ['the cluster settings', () => credentialCache.invalidateCluster('c1')],
  ])('does not reuse charts read before a change of %s', async (_change, applyChange) => {
    mocks.execute.mockResolvedValueOnce(connections(1)).mockResolvedValueOnce(null);

    await get({ metrics: 'httpConnections' });
    applyChange();
    const body = await get({ metrics: 'httpConnections' });

    expect(body.metrics).toEqual({});
    expect(Object.keys(body.errors)).toEqual(['httpConnections']);
  });

  it('neither shares nor caches a response that was in flight when the login changed', async () => {
    const finishOldLogin = deferNextQuery();
    const oldLogin = get({ metrics: 'httpConnections' });
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledTimes(1));

    credentialCache.invalidate('u1', 'c1');
    mocks.execute.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const duringOldQuery = get({ metrics: 'httpConnections' });
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledTimes(2));
    finishOldLogin(connections(1));
    await oldLogin;

    expect((await duringOldQuery).metrics).toEqual({});
    expect((await get({ metrics: 'httpConnections' })).metrics).toEqual({});
  });

  it('keeps a retried metric when an older grouped request finishes later', async () => {
    const finishGroup = deferNextQuery();
    const group = get({ metrics: 'httpConnections,tcpConnections' });
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledTimes(1));

    mocks.execute.mockResolvedValueOnce(connections(2));
    await get({ metrics: 'httpConnections', refresh: 'retry' });
    finishGroup([{ ...connections(1)[0], tcp_connections: 1 }]);
    await group;
    const later = await get({ metrics: 'httpConnections,tcpConnections' });

    expect(later.metrics.httpConnections).toEqual(connections(2));
    expect(later.metrics.tcpConnections).toHaveLength(1);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it.each(['backgroundPool', 'fileDescriptors'])('does not cache a failed %s query as an empty chart', async (metric) => {
    mocks.execute.mockResolvedValueOnce(null);
    const failed = await get({ metrics: metric });
    expect(Object.keys(failed.errors)).toEqual([metric]);

    mocks.execute.mockResolvedValueOnce([]);
    expect((await get({ metrics: metric })).metrics).toEqual({ [metric]: [] });

    await get({ metrics: metric });
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });
});

describe('timeseries route batching', () => {
  type Context = { onError?: (error: unknown) => void };
  const failWith = (type: string, context: Context) => {
    context.onError?.(Object.assign(new Error(type), { type }));
    return null;
  };

  it('reads a log table once for the metrics that share it', async () => {
    mocks.execute.mockResolvedValue([{ time: 't', hostname: 'n1', http_connections: 1, tcp_connections: 2 }]);

    const body = await get({ metrics: 'httpConnections,tcpConnections' });

    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(body.metrics).toEqual({
      httpConnections: [{ time: 't', hostname: 'n1', http_connections: 1 }],
      tcpConnections: [{ time: 't', hostname: 'n1', tcp_connections: 2 }],
    });
  });

  it.each([
    ['the server lacks', 'UNKNOWN_IDENTIFIER'],
    ['the user may not read', 'ACCESS_DENIED'],
  ])('keeps the other charts working when %s one column', async (_reason, errorType) => {
    mocks.execute.mockImplementation(async (...args: unknown[]) =>
      String(args[1]).includes('ZooKeeperSessionExpired')
        ? failWith(errorType, args[4] as Context)
        : connections(1));

    const body = await get({ metrics: 'httpConnections,keeperExceptions' });

    expect(body.metrics).toEqual({ httpConnections: connections(1) });
    expect(Object.keys(body.errors)).toEqual(['keeperExceptions']);
  });

  it('scans the log only a few times to isolate a missing column', async () => {
    let scans = 0;
    mocks.execute.mockImplementation(async (...args: unknown[]) => {
      if (String(args[1]).includes('ZooKeeperSessionExpired')) return failWith('UNKNOWN_IDENTIFIER', args[4] as Context);
      scans += 1;
      return connections(1);
    });

    const metrics = [
      'httpConnections', 'tcpConnections', 'interserverConnections', 'keeperSessions', 'keeperRequests', 'keeperExceptions',
    ];
    const body = await get({ metrics: metrics.join(',') });

    expect(Object.keys(body.errors)).toEqual(['keeperExceptions']);
    expect(Object.keys(body.metrics)).toHaveLength(5);
    expect(scans).toBe(2);
  });

  it('does not repeat an expensive scan after other failures', async () => {
    mocks.execute.mockImplementation(async (...args: unknown[]) =>
      failWith('MEMORY_LIMIT_EXCEEDED', args[4] as Context));

    const body = await get({ metrics: 'httpConnections,tcpConnections' });

    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(Object.keys(body.errors)).toEqual(['httpConnections', 'tcpConnections']);
  });
});

describe('timeseries route guard rails', () => {
  type Context = { onError?: (error: unknown) => void };
  const failWith = (type: string, context: Context) => {
    context.onError?.(Object.assign(new Error(type), { type }));
    return null;
  };

  it.each(['backgroundPool', 'fileDescriptors', 'httpConnections'])(
    'reports a server-side timeout of %s as an error and does not cache it',
    async (metric) => {
      mocks.execute.mockImplementation(async (...args: unknown[]) => failWith('TIMEOUT_EXCEEDED', args[4] as Context));

      const body = await get({ metrics: metric });
      expect(body.metrics).toEqual({});
      expect(Object.keys(body.errors)).toEqual([metric]);
      expect(body.errors[metric]).not.toMatch(/^No data/);

      // nothing was cached, so the next load asks ClickHouse again
      mocks.execute.mockClear();
      mocks.execute.mockResolvedValue(connections(1));
      await get({ metrics: metric });
      expect(mocks.execute).toHaveBeenCalledTimes(1);
    },
  );

  it('retries once without the guard rails when the account may not change settings', async () => {
    mocks.execute.mockImplementation(async (...args: unknown[]) =>
      String(args[1]).includes('max_execution_time') ? failWith('READONLY', args[4] as Context) : connections(1));

    const body = await get({ metrics: 'httpConnections' });

    expect(mocks.execute).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.execute.mock.calls.map((call) => String(call[1]));
    expect(first).toContain('max_execution_time');
    expect(second).not.toContain('max_execution_time');
    expect(second).not.toContain('max_threads');
    expect(second).toContain('skip_unavailable_shards = 1');
    expect(body.metrics).toEqual({ httpConnections: connections(1) });
  });

  it.each(['READONLY_SETTING', 'SETTING_CONSTRAINT_VIOLATION'])('also treats %s as a rejected setting', async (type) => {
    mocks.execute.mockImplementation(async (...args: unknown[]) =>
      String(args[1]).includes('max_execution_time') ? failWith(type, args[4] as Context) : connections(1));

    const body = await get({ metrics: 'httpConnections' });

    expect(mocks.execute).toHaveBeenCalledTimes(2);
    expect(body.metrics).toEqual({ httpConnections: connections(1) });
  });

  it('does not retry again when the query still fails without the guard rails', async () => {
    mocks.execute.mockImplementation(async (...args: unknown[]) => failWith('READONLY', args[4] as Context));

    const body = await get({ metrics: 'httpConnections' });

    expect(mocks.execute).toHaveBeenCalledTimes(2);
    expect(Object.keys(body.errors)).toEqual(['httpConnections']);
  });

  it('does not retry for errors that are not about settings', async () => {
    mocks.execute.mockImplementation(async (...args: unknown[]) => failWith('UNKNOWN_IDENTIFIER', args[4] as Context));

    await get({ metrics: 'httpConnections' });

    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid time zone instead of using it in cache keys', async () => {
    const response = await GET(
      new NextRequest('http://localhost/api/clusters/c1/metrics/timeseries?metrics=httpConnections&timezone=not-a-zone'),
      { params: Promise.resolve({ id: 'c1' }) },
    );

    expect(response.status).toBe(400);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});

describe('timeseries route cache lifetime', () => {
  afterEach(() => {
    vi.useRealTimers();
    timeseriesCache.setTTL(60);
    // setTTL marks the TTL as configured; restore the unconfigured default for other tests
    (timeseriesCache as unknown as { ttlConfigured: boolean }).ttlConfigured = false;
  });

  it('keeps a finished range for the bucket length, but not longer than the default for ranges that reach into the present', async () => {
    const complete = timeseriesCache.ttlForInterval(1200, true);
    const unfinished = timeseriesCache.ttlForInterval(1200, false);

    expect(complete).toBe(10 * 60 * 1000);
    expect(unfinished).toBe(60 * 1000);
  });

  it('lets the configured TTL win, so 0 disables caching', async () => {
    timeseriesCache.setTTL(0);

    expect(timeseriesCache.ttlForInterval(1200, true)).toBe(0);
    const spy = vi.spyOn(timeseriesCache, 'set');
    mocks.execute.mockResolvedValue(connections(1));
    await get({ metrics: 'httpConnections' });

    const ttl = spy.mock.calls[0]?.[5];
    spy.mockRestore();
    expect(ttl).toBe(0);
  });

  it('uses the short default for an absolute range that ends now', async () => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    const spy = vi.spyOn(timeseriesCache, 'set');
    mocks.execute.mockResolvedValue(connections(1));

    await get({ metrics: 'httpConnections', from: stamp(new Date(now.getTime() - 24 * 3600 * 1000)), to: stamp(new Date(now.getTime() + 60_000)) });
    await get({ metrics: 'tcpConnections', from: '2026-06-01T00:00', to: '2026-06-02T00:00' });

    const ttls = spy.mock.calls.map((call) => call[5]);
    spy.mockRestore();
    expect(ttls[0]).toBe(60 * 1000);
    expect(ttls[1]).toBe(10 * 60 * 1000);
  });
});
