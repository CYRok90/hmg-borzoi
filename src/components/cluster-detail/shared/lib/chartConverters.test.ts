import { describe, expect, it } from 'vitest';
import { convertNetworkTimeseries, convertTabTimeseriesForChart, convertTimeseriesForChart } from './chartConverters';

const range = { mode: 'relative', preset: 'last-15m' } as const;
const samples = [4, 90, 8, 5].map((value, index) => ({
  time: `2026-06-01 12:00:${String(index * 15).padStart(2, '0')}`,
  hostname: 'node1.example.com',
  cpu_usage_percent: value,
  network_receive_bytes_per_sec: value,
  network_send_bytes_per_sec: value * 2,
}));

describe('chart time buckets', () => {
  it('preserves 15-second peaks while joining hosts at the same instant', () => {
    const rows = [...samples, { ...samples[1], hostname: 'node2', cpu_usage_percent: 17 }];
    const points = convertTimeseriesForChart(rows, 'cpu_usage_percent', 'UTC', range);

    expect(points.map(p => p.node1)).toEqual([4, 90, 8, 5]);
    expect(points[1]).toMatchObject({ timestamp: Date.parse('2026-06-01T12:00:15Z'), node2: 17 });
    expect(new Set(points.map(p => p.time)).size).toBe(4);
  });

  it('keeps network RX and TX in their original buckets', () => {
    const points = convertNetworkTimeseries(samples, 'Asia/Seoul', range);

    expect(points.map(p => p['node1-receive'])).toEqual([4, 90, 8, 5]);
    expect(points.map(p => p['node1-send'])).toEqual([8, 180, 16, 10]);
    expect(new Set(points.map(p => p.time)).size).toBe(4);
  });

  it('shows seconds only for subminute buckets, including across midnight', () => {
    const rows = ['2026-06-01 23:59:45', '2026-06-02 00:00:00'].map(time => ({ ...samples[0], time }));
    const points = convertTabTimeseriesForChart(rows, 'cpu_usage_percent', 'UTC', range);

    expect(points[0].time).toContain('23:59:45');
    expect(points[1].time).toContain('00:00:00');
    const [minute] = convertNetworkTimeseries([samples[0]], 'UTC', '1h');
    expect(minute.time).not.toMatch(/\d+:\d+:\d+/);
  });

  it('does not merge repeated local times when daylight saving time ends', () => {
    const rows = ['2026-11-01 05:00:00', '2026-11-01 06:00:00'].map(time => ({ ...samples[0], time }));
    const zone = 'America/New_York';

    expect(convertTimeseriesForChart(rows, 'cpu_usage_percent', zone, '6h')).toHaveLength(2);
    expect(convertNetworkTimeseries(rows, zone, '6h')).toHaveLength(2);
  });
});
