import { describe, expect, it } from 'vitest';
import { clearMarks, markEnd, markStart, measureAsync, measureSync } from './marks';

describe('user timing marks', () => {
  it('measures the duration between start and end marks', () => {
    markStart('test-flow');
    const duration = markEnd('test-flow');
    expect(duration).not.toBeNull();
    expect(duration as number).toBeGreaterThanOrEqual(0);
    clearMarks('test-flow');
  });

  it('returns null when only an end mark exists', () => {
    expect(markEnd('missing-start-mark')).toBeNull();
  });

  it('brackets a synchronous function and returns both value and duration', () => {
    const result = measureSync('sync-flow', () => 21 * 2);
    expect(result.value).toBe(42);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    clearMarks('sync-flow');
  });

  it('records the end mark and rethrows synchronously on failure', () => {
    expect(() =>
      measureSync('sync-failure', () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    // The end mark was recorded, so a measure can still be produced.
    expect(markEnd('sync-failure')).not.toBeNull();
    clearMarks('sync-failure');
  });

  it('brackets an async function and returns its resolved value', async () => {
    const result = await measureAsync('async-flow', async () => 'done');
    expect(result.value).toBe('done');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    clearMarks('async-flow');
  });

  it('records the end mark and rethrows asynchronously on rejection', async () => {
    await expect(
      measureAsync('async-failure', async () => {
        throw new Error('async boom');
      }),
    ).rejects.toThrow('async boom');
    expect(markEnd('async-failure')).not.toBeNull();
    clearMarks('async-failure');
  });
});
