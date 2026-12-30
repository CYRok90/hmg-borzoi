// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ cluster: { findUnique: vi.fn(), update: vi.fn() } }));

vi.mock('@/lib/prisma', () => ({ prisma: { cluster: mocks.cluster } }));
vi.mock('@/lib/utils/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { credentialCache } from '@/lib/cache/credential-cache';
import { updateCluster } from './cluster.service';

const cluster = {
  id: 'c1', name: 'Cluster', host: 'old-host', port: 8123, protocol: 'http', username: 'reader', password: 'encrypted',
  useTLS: false, environment: 'dev', version: null, healthClusterName: null, createdAt: new Date(), updatedAt: new Date(),
};

beforeEach(() => {
  mocks.cluster.findUnique.mockResolvedValue(cluster);
  mocks.cluster.update.mockResolvedValue({ ...cluster, host: 'new-host' });
});

it('starts a new credential generation, which cached charts are keyed by', async () => {
  const previousGeneration = credentialCache.generation;

  await updateCluster('c1', { host: 'new-host' });

  expect(credentialCache.generation).toBeGreaterThan(previousGeneration);
});
