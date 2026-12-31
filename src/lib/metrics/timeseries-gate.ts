/**
 * Per cluster/user concurrency gate for chart queries. A dashboard load opens several chart
 * requests at once and each one fans out to every replica (clusterAllReplicas), so cap how
 * many are in flight against one target and let the rest wait inside the app.
 *
 * A waiter gives up after a maximum wait and when the queue is full. A waiter that gave up is
 * removed from the queue and its work never starts, so abandoned charts do not take a slot later.
 */
const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_QUEUED = 50;
const DEFAULT_MAX_WAIT_MS = 30_000;

function readPositiveInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export class TimeseriesGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeseriesGateError';
  }
}

type Waiter = { start: () => void; cancel: (error: Error) => void };

const gates = new Map<string, { active: number; queue: Waiter[] }>();

export async function withTimeseriesGate<T>(
  scope: string,
  fn: () => Promise<T>,
  options: { maxWaitMs?: number } = {},
): Promise<T> {
  const max = readPositiveInt('BORZOI_TIMESERIES_MAX_CONCURRENT', DEFAULT_MAX_CONCURRENT);
  const maxQueued = readPositiveInt('BORZOI_TIMESERIES_MAX_QUEUED', DEFAULT_MAX_QUEUED);
  const maxWaitMs = options.maxWaitMs ?? readPositiveInt('BORZOI_TIMESERIES_MAX_WAIT_MS', DEFAULT_MAX_WAIT_MS);

  let gate = gates.get(scope);
  if (!gate) {
    gate = { active: 0, queue: [] };
    gates.set(scope, gate);
  }
  const current = gate;

  if (current.active >= max) {
    if (current.queue.length >= maxQueued) {
      throw new TimeseriesGateError('Too many chart queries are waiting');
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        start: () => { clearTimeout(timer); resolve(); },
        cancel: (error) => reject(error),
      };
      const timer = setTimeout(() => {
        const index = current.queue.indexOf(waiter);
        if (index >= 0) {
          current.queue.splice(index, 1);
          waiter.cancel(new TimeseriesGateError(`Chart query waited ${maxWaitMs}ms for a free slot`));
        }
      }, maxWaitMs);
      current.queue.push(waiter);
    });
  } else {
    current.active += 1;
  }

  try {
    return await fn();
  } finally {
    const next = current.queue.shift();
    if (next) {
      next.start(); // hand the slot over without releasing it
    } else {
      current.active -= 1;
      if (current.active === 0 && current.queue.length === 0) gates.delete(scope);
    }
  }
}
