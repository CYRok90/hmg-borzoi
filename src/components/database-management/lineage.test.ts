import { describe, expect, it } from 'vitest';
import { buildLineageDependencies, collectReverseLineageDependencies, type LineageRow } from './lineage';

function lineageRow(overrides: Partial<LineageRow>): LineageRow {
  return {
    hostName: 'host1',
    database: 'shop',
    name: 'orders_view',
    engine: 'View',
    engineFull: '',
    depDatabases: [],
    depTables: [],
    rows: '0',
    size: '0 B',
    ...overrides,
  };
}

// The API returns each reference as a separate database and table name. Parsing the name
// again cut it at a space or a dot, so no link was drawn to the table.
describe('table lineage links', () => {
  const names = ['orders', 'spaced name', ' padded name ', 'spaced dotted.name'];

  it.each(names)('links a view to the table "%s"', (name) => {
    const view = lineageRow({ depDatabases: ['shop'], depTables: [`FROM:${name}`] });

    expect(buildLineageDependencies(view, 'shop')).toMatchObject([{ database: 'shop', table: name }]);
    expect(collectReverseLineageDependencies([view], 'shop', name)).toMatchObject([{ table: 'orders_view' }]);
  });

  it.each(names)('links a Distributed table to the table "%s"', (name) => {
    const distributed = lineageRow({
      name: 'orders_dist',
      engine: 'Distributed',
      engineFull: `Distributed('default', 'shop', '${name}', rand())`,
    });

    expect(buildLineageDependencies(distributed, 'shop')).toMatchObject([{ database: 'shop', table: name }]);
  });
});
