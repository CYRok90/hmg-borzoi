// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ cluster: { findUnique: vi.fn(), update: vi.fn() } }));

vi.mock('@/lib/prisma', () => ({ prisma: { cluster: mocks.cluster } }));
vi.mock('@/lib/utils/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { timeseriesCache } from '@/lib/cache/timeseries-cache';
import { updateCluster } from './cluster.service';

const cluster = {
  id: 'c1', name: 'Cluster', host: 'old-host', port: 8123, protocol: 'http', username: 'reader', password: 'encrypted',
  useTLS: false, environment: 'dev', version: null, healthClusterName: null, createdAt: new Date(), updatedAt: new Date(),
};

beforeEach(() => {
  mocks.cluster.findUnique.mockResolvedValue(cluster);
  mocks.cluster.update.mockResolvedValue({ ...cluster, host: 'new-host' });
});
afterEach(() => timeseriesCache.clear());

it('drops cached charts of the updated cluster only', async () => {
  timeseriesCache.set('c1:user:u1', ['cpu'], 'range', [{ value: 1 }]);
  timeseriesCache.set('c2:user:u1', ['cpu'], 'range', [{ value: 2 }]);

  await updateCluster('c1', { host: 'new-host' });

  expect(timeseriesCache.get('c1:user:u1', ['cpu'], 'range')).toBeNull();
  expect(timeseriesCache.get('c2:user:u1', ['cpu'], 'range')).toEqual([{ value: 2 }]);
});
