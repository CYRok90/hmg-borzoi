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

  // Replicas can all be leaders at once (is_leader = 1 by default), so filtering on
  // is_leader = 0 left no replicas and max(queue_size) stayed 0.
  it('checks the replication queue of every replica', () => {
    expect(templateQuery('replication_lag')).not.toMatch(/is_leader/);
  });

  // Queries that fail before they start (unknown table, missing grant, syntax error) are
  // logged as ExceptionBeforeStart.
  it('counts queries that fail before and while processing', () => {
    const query = templateQuery('failed_queries');

    expect(query).toContain("type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')");
  });
});
