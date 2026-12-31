import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimeseriesGateError, withTimeseriesGate } from './timeseries-gate';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function manual() {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  return { done, finish };
}

beforeEach(() => {
  vi.stubEnv('BORZOI_TIMESERIES_MAX_CONCURRENT', '3');
  vi.stubEnv('BORZOI_TIMESERIES_MAX_QUEUED', '50');
  vi.stubEnv('BORZOI_TIMESERIES_MAX_WAIT_MS', '30000');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('withTimeseriesGate', () => {
  it('limits concurrent work per scope and keeps other scopes independent', async () => {
    let active = 0;
    let peak = 0;
    const work = async () => {
      active += 1; peak = Math.max(peak, active);
      await sleep(10);
      active -= 1;
    };
    await Promise.all(Array.from({ length: 8 }, () => withTimeseriesGate('a', work)));
    expect(peak).toBe(3);

    let other = 0;
    await Promise.all([
      withTimeseriesGate('b', async () => { other += 1; await sleep(20); }),
      withTimeseriesGate('c', async () => { other += 1; await sleep(20); }),
    ]);
    expect(other).toBe(2);
  });

  it('releases the slot when the work throws', async () => {
    await expect(withTimeseriesGate('d', async () => { throw new Error('x'); })).rejects.toThrow('x');
    await expect(withTimeseriesGate('d', async () => 1)).resolves.toBe(1);
  });

  it('starts waiters in arrival order and hands a slot over even when the running work throws', async () => {
    vi.stubEnv('BORZOI_TIMESERIES_MAX_CONCURRENT', '1');
    const order: string[] = [];
    const first = manual();

    const running = withTimeseriesGate('fifo', async () => { order.push('first'); await first.done; throw new Error('boom'); });
    const second = withTimeseriesGate('fifo', async () => { order.push('second'); return 2; });
    const third = withTimeseriesGate('fifo', async () => { order.push('third'); return 3; });
    const settled = expect(running).rejects.toThrow('boom');

    await sleep(5);
    expect(order).toEqual(['first']);
    first.finish();
    await settled;

    await expect(second).resolves.toBe(2);
    await expect(third).resolves.toBe(3);
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('rejects new work once the queue is full and does not run it', async () => {
    vi.stubEnv('BORZOI_TIMESERIES_MAX_CONCURRENT', '1');
    vi.stubEnv('BORZOI_TIMESERIES_MAX_QUEUED', '1');
    const hold = manual();
    const ran = vi.fn();

    const running = withTimeseriesGate('full', () => hold.done);
    const queued = withTimeseriesGate('full', async () => { ran('queued'); });
    await expect(withTimeseriesGate('full', async () => { ran('overflow'); })).rejects.toBeInstanceOf(TimeseriesGateError);

    hold.finish();
    await running;
    await queued;
    expect(ran.mock.calls).toEqual([['queued']]);
  });

  it('drops a waiter that waited too long: it rejects and its work never starts', async () => {
    vi.stubEnv('BORZOI_TIMESERIES_MAX_CONCURRENT', '1');
    const hold = manual();
    const ran = vi.fn();

    const running = withTimeseriesGate('expire', () => hold.done);
    const expired = withTimeseriesGate('expire', async () => { ran('expired'); }, { maxWaitMs: 20 });
    const patient = withTimeseriesGate('expire', async () => { ran('patient'); return 'ok'; });

    await expect(expired).rejects.toBeInstanceOf(TimeseriesGateError);
    hold.finish();
    await running;

    await expect(patient).resolves.toBe('ok');
    expect(ran.mock.calls).toEqual([['patient']]);
  });
});
