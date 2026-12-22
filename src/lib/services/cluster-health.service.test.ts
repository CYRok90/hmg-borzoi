import { ClickHouseError } from '@clickhouse/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialCache } from '@/lib/cache/credential-cache';
import { metricsCache } from '@/lib/cache/metrics-cache';
import { createClickHouseClient, resolveCredentials, type UnifiedClickHouseClient } from '@/lib/clickhouse';
import { prisma } from '@/lib/prisma';
import { getClusterHealth } from './cluster-health.service';

vi.mock('@/lib/clickhouse', () => ({
  createClickHouseClient: vi.fn(),
  resolveCredentials: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: { cluster: { findUnique: vi.fn() } } }));

const topology = [
  { cluster: 'production', shard_num: 1, shard_weight: 1, replica_num: 1, host_name: 'node-1', host_address: '192.0.2.1', port: 9000, is_local: 1 },
  { cluster: 'production', shard_num: 2, shard_weight: 1, replica_num: 1, host_name: 'node-2', host_address: '192.0.2.2', port: 9000, is_local: 0 },
  { cluster: 'production', shard_num: 2, shard_weight: 1, replica_num: 2, host_name: 'node-3', host_address: '192.0.2.3', port: 9000, is_local: 0 },
];
const localDefault = { ...topology[0], cluster: 'default', host_name: 'coordinator' };
const anotherTopology = { ...topology[1], cluster: 'another-distributed-cluster' };

const hosts = topology.map((row, index) => ({ endpoint: index + 1, host: row.host_name }));
const healthyResources = hosts.map((host) => ({ ...host, idle: 1, resident: 10, total: 100 }));
const healthyDisks = hosts.map((host) => ({ ...host, disk: 'default', used: 10 }));
const noReplicas = hosts.map((host) => ({ ...host, replica_count: '0', lag: null }));
const denied = new ClickHouseError({ message: 'Not enough privileges', code: '497', type: 'ACCESS_DENIED' });
const readonly = new ClickHouseError({ message: 'Cannot modify a setting in readonly mode', code: '164', type: 'READONLY' });
const unavailableTopology = new ClickHouseError({
  message: 'All attempts to get table structure failed', code: '519', type: 'NO_REMOTE_SHARD_AVAILABLE',
});

function connect(query: ReturnType<typeof vi.fn>) {
  vi.mocked(createClickHouseClient).mockResolvedValue({
    query,
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as UnifiedClickHouseClient);
}

function refusal(host: string) {
  return 'Code: 210. DB::NetException: Connection refused (' + host + ':9000). (NETWORK_ERROR)';
}

function coordinatorError(...lines: string[]) {
  return new Response(shardException(...lines), {
    status: 500,
    headers: { 'X-ClickHouse-Exception-Code': '279' },
  });
}

function shardException(...lines: string[]) {
  return [
    'Code: 279. DB::Exception: All connection tries failed. Log:',
    '',
    ...lines,
    '',
    ': While executing Remote. (ALL_CONNECTION_TRIES_FAILED) (version 25.8.33.6 (official build))',
  ].join('\n');
}

beforeEach(() => {
  vi.resetAllMocks();
  metricsCache.clear();
  vi.mocked(prisma.cluster.findUnique, { partial: true }).mockResolvedValue({ name: 'Borzoi connection', healthClusterName: null });
  vi.mocked(resolveCredentials).mockResolvedValue({
    clusterUrl: 'http://coordinator.example.test:8123',
    username: 'monitor',
    password: 'fixture',
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('cluster health collection', () => {
  it('reports both remote data shards down even though the query-only coordinator is available', async () => {
    vi.mocked(prisma.cluster.findUnique, { partial: true }).mockResolvedValue({
      name: anotherTopology.cluster, healthClusterName: 'production',
    });
    const query = vi.fn()
      .mockResolvedValueOnce([localDefault, anotherTopology, ...topology.map((row) => ({ ...row, is_local: 0 }))])
      .mockRejectedValue(unavailableTopology);
    connect(query);
    const response = () => new Response([
      'Code: 519. DB::NetException: All attempts to get table structure failed. Log:',
      shardException(refusal('node-1')),
      shardException(refusal('node-2'), refusal('node-3')),
      '. (NO_REMOTE_SHARD_AVAILABLE) (version 25.8.33.6 (official build))',
    ].join('\n'), { status: 500, headers: { 'X-ClickHouse-Exception-Code': '519' } });
    vi.stubGlobal('fetch', vi.fn(response));

    const health = await getClusterHealth('c1', 'u1');

    expect(health).toMatchObject({ status: 'critical', score: null });
    expect(health.reasons[0]).toEqual({ type: 'outage', shards: [1, 2] });
    expect(query).toHaveBeenCalledTimes(5);
    expect(query.mock.calls.slice(1).map(([call]) => call.query_params)).toEqual(Array(4).fill({ cluster: 'production' }));
  });

  it.each(['production', 'production Cluster'])('uses the matching topology for the existing connection %s', async (name) => {
    vi.mocked(prisma.cluster.findUnique, { partial: true }).mockResolvedValue({ name, healthClusterName: null });
    const query = vi.fn()
      .mockResolvedValueOnce([localDefault, anotherTopology, ...topology])
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas);
    connect(query);

    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({ status: 'healthy', score: 100 });
    expect(query.mock.calls.slice(1).map(([call]) => call.query_params)).toEqual(Array(3).fill({ cluster: 'production' }));
  });

  it.each([
    { name: 'Borzoi connection', healthClusterName: null },
    { name: 'default', healthClusterName: null },
    { name: 'production', healthClusterName: 'missing' },
  ])('withholds the score when $name has no identifiable monitoring topology', async (connection) => {
    vi.mocked(prisma.cluster.findUnique, { partial: true }).mockResolvedValue(connection);
    const query = vi.fn().mockResolvedValue([localDefault, anotherTopology, ...topology]);
    connect(query);

    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({
      status: 'pending', score: null, reasons: [{ type: 'collection', issue: 'topology-selection' }],
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('queries a sole named remote endpoint instead of falling back to the coordinator', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([localDefault, topology[1]])
      .mockResolvedValueOnce(healthyResources.slice(0, 1))
      .mockResolvedValueOnce(healthyDisks.slice(0, 1))
      .mockResolvedValueOnce(noReplicas.slice(0, 1));
    connect(query);

    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({ status: 'healthy', score: 100 });
    expect(query.mock.calls.slice(1).every(([call]) =>
      call.query.includes('clusterAllReplicas') && call.query_params.cluster === 'production')).toBe(true);
  });

  it('collects a standalone node under its profile without SQL setting overrides', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([localDefault])
      .mockResolvedValueOnce(healthyResources.slice(0, 1))
      .mockResolvedValueOnce(healthyDisks.slice(0, 1))
      .mockResolvedValueOnce(noReplicas.slice(0, 1));
    connect(query);

    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({ status: 'healthy', score: 100 });
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[1][0].query).toContain("COLUMNS('^key_values$')");
    expect(query.mock.calls[1][0].query).toContain("metric = 'OSIdleTimeNormalized' AND isFinite(value) AND value >= 0");
    expect(query.mock.calls.every(([call]) =>
      !call.query.includes('SETTINGS') && !call.query.includes('clusterAllReplicas') &&
      call.abort_signal instanceof AbortSignal)).toBe(true);
  });

  it('retries readonly distributed metrics with the account profile within the same deadline', async () => {
    const query = vi.fn(async ({ query: sql }: { query: string }) => {
      if (sql.includes('FROM system.clusters')) return topology;
      if (sql.includes('SETTINGS')) throw readonly;
      if (sql.includes('system.disks')) return healthyDisks;
      if (sql.includes('AttachedReplicatedTable')) return noReplicas;
      return healthyResources;
    });
    connect(query);

    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({ status: 'healthy', score: 100 });
    expect(query).toHaveBeenCalledTimes(7);
    const calls = query.mock.calls.map(([call]) => call as Record<string, unknown>);
    expect(calls[0].query).not.toContain('SETTINGS');
    expect(calls.filter((call) => String(call.query).includes('SETTINGS'))).toHaveLength(3);
    expect(calls[0].abort_signal).toBeInstanceOf(AbortSignal);
    expect(new Set(calls.map((call) => call.abort_signal)).size).toBe(1);
  });

  it.each([
    { idleRatios: [1, 1, 1], cpu: 0 },
    { idleRatios: [1.0845, 1, 1], cpu: 0 },
    { idleRatios: [1.0845, 0, 0.5], cpu: 50 },
  ])('scores $cpu% CPU usage from idle ratios $idleRatios', async ({ idleRatios, cpu }) => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources.map((row, index) => ({ ...row, idle: idleRatios[index] })))
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas));

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status: 'healthy', score: 100 });
    expect(result.metrics).toContainEqual({ metric: 'cpu', state: 'observed', value: cpu, deduction: 0 });
  });

  it('withholds the score when a node has no CPU sample', async () => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce([{ ...healthyResources[0], idle: null }, ...healthyResources.slice(1)])
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas));

    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({
      status: 'pending', score: null, reasons: [{ type: 'collection', issue: 'missing', metric: 'cpu' }],
    });
  });

  it('uses all endpoints for the worst disk and verifies absence of replicas', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce([...healthyDisks.slice(0, 2), { ...healthyDisks[2], disk: 'fast', used: 98 }])
      .mockResolvedValueOnce(noReplicas);
    connect(query);

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({
      score: 60,
      status: 'critical',
      reasons: [{ type: 'threshold', metric: 'disk', host: 'node-3', disk: 'fast', value: 98 }],
    });
    expect(result.metrics).toContainEqual({ metric: 'replicationLag', state: 'not-applicable', deduction: 0 });
    expect(query.mock.calls.slice(1).map(([call]) => call.query_params)).toEqual([
      { cluster: 'production' }, { cluster: 'production' }, { cluster: 'production' },
    ]);
  });

  it.each([[10, 'pending'], [98, 'critical']])('withholds the score for missing disk telemetry with another disk at %s%%', async (used, status) => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce([
        healthyDisks[0], { ...healthyDisks[1], disk: null, used: null }, { ...healthyDisks[2], used },
      ])
      .mockResolvedValueOnce(noReplicas));

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status, score: null });
    expect(result.reasons).toContainEqual({ type: 'collection', issue: 'missing' });
  });

  it('reports the shard outage when every replica is missing and the coordinator confirms refusals', async () => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources.slice(0, 1))
      .mockResolvedValueOnce(healthyDisks.slice(0, 1))
      .mockResolvedValueOnce(noReplicas.slice(0, 1))
      .mockResolvedValueOnce([{ endpoint: 1 }]));
    vi.mocked(resolveCredentials).mockResolvedValue({
      clusterUrl: 'http://coordinator.example.test:8123', username: 'monitor', password: '테스트',
    });
    const probe = vi.fn<typeof fetch>().mockResolvedValue(coordinatorError(refusal('node-2'), refusal('192.0.2.3')));
    vi.stubGlobal('fetch', probe);

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status: 'critical', score: null });
    expect(result.reasons[0]).toEqual({ type: 'outage', shards: [2] });
    const authorization = new Headers(probe.mock.calls[0][1]?.headers).get('Authorization');
    expect(Buffer.from(authorization?.slice(6) ?? '', 'base64').toString('utf8')).toBe('monitor:테스트');
  });

  it('defers when some replicas are absent and the coordinator reports an authentication failure', async () => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources.slice(0, 1))
      .mockResolvedValueOnce(healthyDisks.slice(0, 1))
      .mockResolvedValueOnce(noReplicas.slice(0, 1))
      .mockResolvedValueOnce([{ endpoint: 1 }]));
    const mixed = coordinatorError(refusal('node-2'), 'Code: 516. Authentication failed (AUTHENTICATION_FAILED)');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mixed));

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status: 'pending', score: null });
    expect(result.reasons[0]).toMatchObject({ type: 'collection', issue: 'topology' });
  });

  it('preserves an observed core threshold when another endpoint cannot supply replication lag', async () => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce([
        { ...hosts[0], replica_count: '1', lag: '1800' },
        { ...hosts[1], replica_count: '1', lag: null },
        noReplicas[2],
      ]));

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status: 'critical', score: null });
    expect(result.reasons[0]).toMatchObject({ type: 'threshold', metric: 'replicationLag', value: 1800 });
  });

  it('reuses a fresh assessment only for the same user and credential generation', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas)
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(topology)
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas)
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas);
    connect(query);

    const first = await getClusterHealth('c1', 'u1');
    expect(first.score).toBe(100);
    await expect(getClusterHealth('c1', 'u1')).resolves.toEqual(first);
    expect(query).toHaveBeenCalledTimes(5);

    await expect(getClusterHealth('c1', 'u2')).resolves.toMatchObject({
      score: null, status: 'pending', reasons: [{ type: 'collection', issue: 'permission' }, expect.anything(), expect.anything()],
    });
    credentialCache.invalidate('u1', 'c1');
    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({ score: 100 });
    expect(query).toHaveBeenCalledTimes(14);
  });
});
