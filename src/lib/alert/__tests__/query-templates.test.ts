import { describe, expect, it } from 'vitest';

import { applyTimeRangeToQuery, getTemplateById } from '../query-templates';

function templateQuery(id: string): string {
  const template = getTemplateById(id);
  if (!template) throw new Error(`Missing template: ${id}`);
  return applyTimeRangeToQuery(template.query, 5);
}

describe('alert query templates', () => {
  // MemoryTracking is a current metric (system.metrics). system.asynchronous_metrics has no
  // such row, so the template returned nothing and the rule never fired.
  it('reads tracked memory from system.metrics', () => {
    const query = templateQuery('memory_usage');

    expect(query).toContain('FROM system.metrics');
    expect(query).toContain("metric = 'MemoryTracking'");
    expect(query).not.toContain('system.asynchronous_metrics');
  });

  // The metric covers the server process, not the host, and the query divides by 1024^3.
  it('describes the memory metric as ClickHouse server memory in GiB', () => {
    expect(getTemplateById('memory_usage')?.description).toBe('ClickHouse server memory usage (GiB)');
  });

  // Replicas can all be leaders at once (is_leader = 1 by default), so filtering on
  // is_leader = 0 left no replicas and max(queue_size) stayed 0.
  it('checks the replication queue of all replicated tables on the connected server', () => {
    expect(templateQuery('replication_lag')).not.toMatch(/is_leader/);
    expect(getTemplateById('replication_lag')?.description).toBe(
      'Largest replication queue among replicated tables on the connected server'
    );
  });

  // Queries that fail before they start (unknown table, missing grant, syntax error) are
  // logged as ExceptionBeforeStart.
  it('counts queries that fail before and while processing', () => {
    const query = templateQuery('failed_queries');

    expect(query).toContain("type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')");
  });
});
