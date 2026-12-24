// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('../prisma', () => ({ prisma: {} }));
vi.mock('../utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { executeQueryWithClient, type UnifiedClickHouseClient } from './index';

describe('executeQueryWithClient', () => {
  it('reports the error to the caller while still resolving to null', async () => {
    const failure = new Error('Unknown identifier');
    const client = { query: vi.fn().mockRejectedValue(failure) } as unknown as UnifiedClickHouseClient;
    const onError = vi.fn();

    await expect(executeQueryWithClient(client, 'SELECT 1', undefined, { onError })).resolves.toBeNull();
    expect(onError).toHaveBeenCalledWith(failure);
  });
});
