import { test, expect } from './fixtures';
import type { CDPSession } from '@playwright/test';

/**
 * CDP V8 heap limits for the repeated triage navigation scenario below.
 * After 24 route cycles and an explicit V8 collection, retained JS heap must
 * stay below 96 MiB and grow by no more than 16 MiB from its warmed baseline.
 */
const MAX_RETAINED_HEAP_BYTES = 96 * 1024 * 1024;
const MAX_RETAINED_GROWTH_BYTES = 16 * 1024 * 1024;
const NAVIGATION_CYCLES = 24;

async function collectHeapUsage(session: CDPSession): Promise<number> {
  await session.send('HeapProfiler.collectGarbage');
  const { usedSize } = await session.send('Runtime.getHeapUsage');
  return usedSize;
}

test.describe('Browser memory budget', () => {
  test('keeps retained JavaScript heap bounded during repeated triage navigation', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'V8 heap metrics are collected through Chromium CDP');

    test.setTimeout(120_000);
    const session = await page.context().newCDPSession(page);
    try {
      // Warm the app and its route chunks before taking the reference sample.
      await page.goto('/dashboard');
      await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
      await page.goto('/triage');
      await expect(page.getByRole('heading', { name: 'Issue Triage Board' })).toBeVisible();
      await page.goto('/runs');
      await expect(page.getByRole('heading', { name: 'Fuzzing Runs' })).toBeVisible();
      const baselineBytes = await collectHeapUsage(session);

      for (let cycle = 0; cycle < NAVIGATION_CYCLES; cycle += 1) {
        await page.goto('/triage');
        await expect(page.getByRole('heading', { name: 'Issue Triage Board' })).toBeVisible();
        await page.goto('/dashboard');
        await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
        await page.goto('/runs');
        await expect(page.getByRole('heading', { name: 'Fuzzing Runs' })).toBeVisible();
      }

      const retainedHeapBytes = await collectHeapUsage(session);
      const growthBytes = retainedHeapBytes - baselineBytes;
      expect(
        retainedHeapBytes,
        `retained V8 heap ${(retainedHeapBytes / 1024 / 1024).toFixed(1)} MiB exceeds the 96 MiB budget`,
      ).toBeLessThanOrEqual(MAX_RETAINED_HEAP_BYTES);
      expect(
        growthBytes,
        `retained V8 heap grew ${(growthBytes / 1024 / 1024).toFixed(1)} MiB across ${NAVIGATION_CYCLES} cycles; budget is 16 MiB`,
      ).toBeLessThanOrEqual(MAX_RETAINED_GROWTH_BYTES);
    } finally {
      await session.detach();
    }
  });
});
