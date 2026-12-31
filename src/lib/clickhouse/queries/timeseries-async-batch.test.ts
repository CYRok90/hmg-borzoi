import { describe, expect, it } from 'vitest';
import { buildTimeseriesBatchQuery, buildTimeseriesQuery } from './timeseries';

const window = { startUtc: '2026-06-01T00:00:00', endUtc: '2026-06-01T01:00:00', intervalSeconds: 60 };

describe('asynchronous_metric_log batch', () => {
  it('reads the log once for memory, disk and replication metrics', () => {
    const batch = buildTimeseriesBatchQuery(['memory', 'disk', 'replicationLag'], window);

    expect(batch.query.match(/clusterAllReplicas/g)).toHaveLength(1);
    expect(batch.query).toContain("WHERE metric IN ('MemoryResident', 'OSMemoryTotal', 'FilesystemMainPathUsedBytes', 'FilesystemMainPathTotalBytes', 'ReplicasMaxAbsoluteDelay')");
    expect(batch.query).toMatch(/max_execution_time = 18/);
  });

  it('returns each metric the rows and columns its own query returns', () => {
    const batch = buildTimeseriesBatchQuery(['memory', 'disk', 'replicationQueue'], window);
    const rows = [
      { time: 't1', hostname: 'a', memory_usage_percent: 40, disk_usage_percent: 10, queue_size: 3, has_memory: 2, has_disk: 2, has_replicationqueue: 1 },
      // this bucket only has disk samples, so memory and queue must not get a row
      { time: 't2', hostname: 'a', memory_usage_percent: null, disk_usage_percent: 11, queue_size: 0, has_memory: 0, has_disk: 2, has_replicationqueue: 0 },
    ];
    const out = batch.split(rows);

    expect(out.memory).toEqual([{ time: 't1', hostname: 'a', memory_usage_percent: 40 }]);
    expect(out.disk).toEqual([
      { time: 't1', hostname: 'a', disk_usage_percent: 10 },
      { time: 't2', hostname: 'a', disk_usage_percent: 11 },
    ]);
    expect(out.replicationQueue).toEqual([{ time: 't1', hostname: 'a', queue_size: 3 }]);
  });

  it('uses the same expressions as the stand-alone queries', () => {
    const batch = buildTimeseriesBatchQuery(['memory', 'freeDiskSpace'], window).query.replace(/\s+/g, ' ');
    const expected: Record<string, string[]> = {
      memory: [
        'round(memory_rss / nullIf(memory_total, 0) * 100, 2) as memory_usage_percent',
        "max(CASE WHEN metric = 'MemoryResident' THEN value ELSE 0 END) as memory_rss",
      ],
      freeDiskSpace: [
        'round(100 - (disk_used / nullIf(disk_total, 0) * 100), 2) as free_disk_space_percent',
        "max(CASE WHEN metric = 'FilesystemMainPathUsedBytes' THEN value ELSE 0 END) as disk_used",
      ],
    };
    for (const [metric, parts] of Object.entries(expected)) {
      const single = buildTimeseriesQuery(metric, window).query.replace(/\s+/g, ' ');
      for (const part of parts) {
        expect(single).toContain(part);
        expect(batch).toContain(part);
      }
    }
  });
});
