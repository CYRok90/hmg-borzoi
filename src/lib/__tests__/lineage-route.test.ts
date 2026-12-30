// @vitest-environment node
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TupleParam } from '@clickhouse/client';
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

import { GET } from '@/app/api/clusters/[id]/databases/[database]/lineage/route';

type TableRow = { name: string; engine: string; engine_full: string; create_table_query: string };

// Returns the (database, table) pairs that phase 2 looks up on every node.
async function relatedTables(database: string, table: string, phase1Rows: TableRow[]): Promise<string[][]> {
  mocks.executeClickHouseQuery.mockResolvedValueOnce(phase1Rows).mockResolvedValueOnce([]);
  const url = `http://localhost/api/clusters/c1/databases/${encodeURIComponent(database)}/lineage?table=${encodeURIComponent(table)}`;
  await GET(new NextRequest(url), { params: Promise.resolve({ id: 'c1', database }) });

  const references = (mocks.executeClickHouseQuery.mock.calls[1]?.[2]?.references ?? []) as TupleParam[];
  return references.map((reference) => [...reference.values] as string[]);
}

describe('GET /api/clusters/[id]/databases/[database]/lineage', () => {
  beforeEach(() => {
    mocks.executeClickHouseQuery.mockReset();
  });

  // A table name with a space lost its last word ("spaced name" -> "spaced"), so the
  // lineage view came back empty.
  it('keeps a table name that contains a space', async () => {
    const tables = await relatedTables('shop', 'spaced name', [
      { name: 'spaced name', engine: 'MergeTree', engine_full: 'MergeTree ORDER BY x', create_table_query: '' },
    ]);

    expect(tables).toEqual([['shop', 'spaced name']]);
  });

  it('links a materialized view that reads from a table whose name contains a space', async () => {
    const tables = await relatedTables('shop', 'spaced name', [
      { name: 'spaced name', engine: 'MergeTree', engine_full: 'MergeTree ORDER BY x', create_table_query: '' },
      {
        name: 'spaced_mv',
        engine: 'MaterializedView',
        engine_full: '',
        create_table_query: 'CREATE MATERIALIZED VIEW shop.spaced_mv TO shop.totals AS SELECT x FROM shop.`spaced name`',
      },
    ]);

    expect(tables).toEqual(expect.arrayContaining([
      ['shop', 'spaced name'],
      ['shop', 'spaced_mv'],
      ['shop', 'totals'],
    ]));
  });

  // The second lookup trimmed the name and treated a dot inside it as a database separator.
  it.each([
    ['surrounding spaces', ' padded name '],
    ['a dot', 'spaced dotted.name'],
  ])('keeps the full name of a table with %s and links the tables that read from it', async (_case, name) => {
    const tables = await relatedTables('shop', name, [
      { name, engine: 'MergeTree', engine_full: 'MergeTree ORDER BY x', create_table_query: '' },
      {
        name: 'dependent_view',
        engine: 'View',
        engine_full: '',
        create_table_query: `CREATE VIEW shop.dependent_view (\`x\` UInt64) AS SELECT x FROM shop.\`${name}\``,
      },
      {
        name: 'dependent_dist',
        engine: 'Distributed',
        engine_full: `Distributed('default', 'shop', '${name}', rand())`,
        create_table_query: '',
      },
    ]);

    expect(tables).toEqual([
      ['shop', name],
      ['shop', 'dependent_view'],
      ['shop', 'dependent_dist'],
    ]);
  });
});
