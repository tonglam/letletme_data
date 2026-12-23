import { describe, expect, test } from 'bun:test';
import { defaultRepeatStrategy, getNextMillis, type Worker } from 'bullmq';

import { drainWorkers } from '../../src/workers/worker-runtime';

test('BullMQ repeat and scheduler both honor the cron timezone', () => {
  const now = Date.parse('2026-12-23T02:38:00Z');
  const expected = Date.parse('2026-12-23T02:45:00Z');
  const schedule = { pattern: '45 10 * * *', tz: 'Australia/Perth' };

  expect(getNextMillis(now, schedule)).toBe(expected);
  expect(defaultRepeatStrategy(now, schedule)).toBe(expected);
});

function fakeWorker(close: () => Promise<void>): Worker {
  return { close } as unknown as Worker;
}

describe('worker runtime draining', () => {
  test('waits for every worker before surfacing a close failure', async () => {
    const events: string[] = [];
    const workers = [
      fakeWorker(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push('slow');
      }),
      fakeWorker(async () => {
        events.push('failed');
        throw new Error('redis socket closed');
      }),
    ];

    await expect(drainWorkers(workers)).rejects.toThrow('BullMQ worker(s) failed to drain');
    expect(events).toEqual(['failed', 'slow']);
  });
});
