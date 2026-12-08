import { describe, expect, it } from 'vitest';
import { mapPool } from '../src/map-pool.js';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('mapPool', () => {
  it('never runs more than the limit at once and returns results in input order', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 25 }, (_, i) => i);
    const out = await mapPool(items, 8, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      // Later items finish first, so completion order differs from input order.
      for (let i = 0; i < (25 - n) % 5; i += 1) await tick();
      active -= 1;
      return n * 2;
    });
    expect(peak).toBe(8);
    expect(out).toEqual(items.map((n) => n * 2));
  });

  it('handles empty input and a limit larger than the input', async () => {
    expect(await mapPool([], 8, async () => 1)).toEqual([]);
    expect(await mapPool([1, 2], 8, async (n) => n + 1)).toEqual([2, 3]);
  });

  it('waits for in-flight calls, then rethrows the first error in input order', async () => {
    const finished: number[] = [];
    const started: number[] = [];
    const promise = mapPool([0, 1, 2, 3, 4, 5, 6, 7], 4, async (n) => {
      started.push(n);
      if (n === 3) throw new Error('fail-3');
      if (n === 1) {
        await tick();
        await tick();
        throw new Error('fail-1');
      }
      for (let i = 0; i < 3; i += 1) await tick();
      finished.push(n);
      return n;
    });
    await expect(promise).rejects.toThrow('fail-1');
    // Calls 0 and 2 were in flight when 3 failed and ran to completion before the rethrow.
    expect(finished).toEqual(expect.arrayContaining([0, 2]));
    // No new item was started after the first failure was seen.
    expect(started).toEqual([0, 1, 2, 3]);
  });
});
