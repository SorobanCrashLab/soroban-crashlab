import { test, expect } from './fixtures';
import type { CDPSession, Page } from '@playwright/test';

/**
 * Large-volume log viewer performance & heap budget suite (#2596 / HRD-136).
 *
 * Verifies real browser behaviour on `/logs` with 12,000+ rows:
 *  - No freeze: virtualized DOM stays O(1), scrolling & filtering stay responsive.
 *  - Memory bounded: V8 heap stays within absolute and growth budgets across filter/scroll cycles.
 *  - Filters correct: DSL and facet filters return exact subsets with zero leaked rows.
 */

const LARGE_CORPUS_SIZE = 12_000;
const MAX_MOUNTED_ROWS = 60;
const MAX_FRAME_LAG_MS = 1_500;
const MAX_FILTER_ROUNDTRIP_MS = 4_000;

/**
 * CDP V8 heap limits for repeated 12,000-row filter & scroll cycles.
 * After explicit V8 GC, retained JS heap must stay below 128 MiB and grow by
 * no more than 24 MiB from the warmed baseline.
 */
const MAX_RETAINED_HEAP_BYTES = 128 * 1024 * 1024;
const MAX_RETAINED_GROWTH_BYTES = 24 * 1024 * 1024;
const FILTER_SCROLL_CYCLES = 6;

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface SyntheticLogEvent {
  id: string;
  timestamp: number;
  level: LogLevel;
  source: string;
  message: string;
  contract: string;
  run_id: string;
  campaign_id: string;
  trace_id: string;
  span_id: string;
  error_code?: string;
  attributes: Record<string, string | number | boolean>;
  redacted: string[];
}

const LEVELS: LogLevel[] = ['error', 'warn', 'info', 'info', 'info', 'debug', 'debug', 'debug', 'debug', 'debug'];
const SOURCES = ['fuzz-worker', 'rpc', 'scheduler', 'replay', 'orchestrator', 'wasm-runner'] as const;
const CONTRACTS = ['token', 'escrow', 'crashlab-core', 'soroban-example'] as const;
const RUNS = ['run-1042', 'run-1043', 'run-1044', 'run-1051'] as const;

function buildSyntheticCorpus(count: number): SyntheticLogEvent[] {
  const anchor = 1_760_000_000_000;
  const rows = new Array<SyntheticLogEvent>(count);
  for (let i = 0; i < count; i += 1) {
    const level = LEVELS[i % LEVELS.length];
    const source = SOURCES[i % SOURCES.length];
    const contract = CONTRACTS[i % CONTRACTS.length];
    const runId = RUNS[i % RUNS.length];
    const errorCode = level === 'error' ? 'INV-001' : undefined;
    rows[i] = {
      id: `perf-log-${i}`,
      timestamp: anchor - i * 1_000,
      level,
      source,
      contract,
      run_id: runId,
      campaign_id: 'camp-perf-suite',
      trace_id: `tr-${1000 + (i % 500)}`,
      span_id: `sp-${i % 2000}`,
      error_code: errorCode,
      message:
        level === 'error'
          ? `INV-001: invariant violation #${i} in ${contract}`
          : level === 'warn'
            ? `RPC latency spike #${i} on ${source}`
            : `Processed fuzz seed #${i} for ${contract}`,
      attributes: { seq: i, latency_ms: 50 + (i % 900) },
      redacted: [],
    };
  }
  return rows;
}

const CORPUS = buildSyntheticCorpus(LARGE_CORPUS_SIZE);

function matchesSimpleDsl(event: SyntheticLogEvent, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const clauses = trimmed.split(/\s+AND\s+/i);
  return clauses.every((clause) => {
    const token = clause.trim();
    const sep = token.indexOf(':');
    if (sep > 0) {
      const field = token.slice(0, sep).toLowerCase();
      const value = token.slice(sep + 1).toLowerCase();
      switch (field) {
        case 'level': return event.level === value;
        case 'source': return event.source === value;
        case 'contract': return event.contract === value;
        case 'run_id': return event.run_id === value;
        default: return event.message.toLowerCase().includes(value);
      }
    }
    const needle = token.toLowerCase();
    return (
      event.message.toLowerCase().includes(needle)
      || event.source.toLowerCase().includes(needle)
      || event.level.toLowerCase().includes(needle)
      || event.contract.toLowerCase().includes(needle)
    );
  });
}

function buildFacets(events: SyntheticLogEvent[]) {
  const fields = ['level', 'source', 'contract'] as const;
  return fields.map((field) => {
    const counts = new Map<string, number>();
    for (const event of events) {
      const value = event[field];
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return {
      field,
      values: [...counts.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
    };
  });
}

async function installLargeCorpusRoute(page: Page): Promise<void> {
  await page.route('**/api/settings/roles/me', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ role: 'viewer' }),
    });
  });

  await page.route('**/api/logs/search*', async (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get('q') ?? '';
    const facetParams = url.searchParams.getAll('facet');
    const activeFacets: Record<string, string[]> = {};
    for (const entry of facetParams) {
      const sep = entry.indexOf(':');
      if (sep > 0) {
        const field = entry.slice(0, sep);
        const value = entry.slice(sep + 1);
        activeFacets[field] = [...(activeFacets[field] ?? []), value];
      }
    }

    const started = Date.now();
    const filtered = CORPUS.filter((event) => {
      if (!matchesSimpleDsl(event, q)) return false;
      for (const [field, values] of Object.entries(activeFacets)) {
        const actual = event[field as keyof SyntheticLogEvent];
        if (typeof actual !== 'string' || !values.includes(actual)) return false;
      }
      return true;
    });

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        events: filtered,
        nextCursor: null,
        facets: buildFacets(filtered),
        histogram: [
          { timestamp: CORPUS[CORPUS.length - 1].timestamp, count: filtered.length, levels: {} },
        ],
        stats: {
          total: filtered.length,
          scanned: CORPUS.length,
          tookMs: Math.max(1, Date.now() - started),
          partial: false,
        },
        canonicalQuery: q.trim(),
      }),
    });
  });
}

async function collectHeapUsage(session: CDPSession): Promise<number> {
  await session.send('HeapProfiler.collectGarbage');
  const { usedSize } = await session.send('Runtime.getHeapUsage');
  return usedSize;
}

test.describe('Large-volume log viewer performance (10k+ rows)', () => {
  test('renders 12,000 rows without freezing, keeps DOM virtualized, and filters accurately', async ({ page }) => {
    test.setTimeout(60_000);
    await installLargeCorpusRoute(page);

    await page.goto('/logs');
    await expect(page.getByRole('heading', { name: 'Log Query Workbench', level: 1 })).toBeVisible();

    const streamStatus = page.locator('section[aria-label="Virtualized log stream"] [aria-live="polite"]').first();
    await expect(streamStatus).toHaveText(/^12,000 log events rendered/, { timeout: 15_000 });

    const list = page.getByRole('list', { name: 'Log events' });
    const rows = list.getByRole('listitem');

    // 1. Virtualization bound: DOM must mount only the visible window, never all 12,000 rows.
    const initialDomCount = await rows.count();
    expect(initialDomCount).toBeGreaterThan(0);
    expect(initialDomCount).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);

    // 2. Scroll responsiveness (no freeze): sweep through 12,000 rows and measure frame lag.
    const scrollMetrics = await list.evaluate(async (container) => {
      const maxScroll = container.scrollHeight - container.clientHeight;
      const fractions = [0, 0.25, 0.5, 0.75, 0.95, 0];
      let maxFrameLagMs = 0;
      const renderedCounts: number[] = [];
      const sampleLabels: string[] = [];

      for (const fraction of fractions) {
        const t0 = performance.now();
        container.scrollTop = Math.floor(maxScroll * fraction);
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const lag = performance.now() - t0;
        if (lag > maxFrameLagMs) maxFrameLagMs = lag;

        const items = container.querySelectorAll('[role="listitem"]');
        renderedCounts.push(items.length);
        sampleLabels.push(items[0]?.getAttribute('aria-label') ?? '');
      }
      return { maxFrameLagMs, renderedCounts, sampleLabels, scrollHeight: container.scrollHeight };
    });

    expect(scrollMetrics.scrollHeight).toBeGreaterThanOrEqual(LARGE_CORPUS_SIZE * 30);
    expect(
      scrollMetrics.maxFrameLagMs,
      `main-thread scroll frame lag ${scrollMetrics.maxFrameLagMs.toFixed(1)}ms exceeded ${MAX_FRAME_LAG_MS}ms`,
    ).toBeLessThan(MAX_FRAME_LAG_MS);
    for (const count of scrollMetrics.renderedCounts) {
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    }
    // Deep scroll actually renders different rows than the top of the list.
    expect(scrollMetrics.sampleLabels[2]).not.toBe(scrollMetrics.sampleLabels[0]);

    // 3. Filter correctness & responsiveness: single field DSL (`level:error`).
    const expectedErrors = CORPUS.filter((e) => e.level === 'error').length;
    const queryInput = page.locator('#log-query-input');

    const errorFilterStart = Date.now();
    await queryInput.fill('level:error');
    await expect(streamStatus).toHaveText(new RegExp(`^${expectedErrors.toLocaleString()} log events rendered`), {
      timeout: MAX_FILTER_ROUNDTRIP_MS,
    });
    expect(Date.now() - errorFilterStart).toBeLessThan(MAX_FILTER_ROUNDTRIP_MS);

    const errorRowLabels = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
    expect(errorRowLabels.length).toBeGreaterThan(0);
    expect(errorRowLabels.length).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    for (const label of errorRowLabels) {
      expect(label).toContain(' error from ');
    }

    // 4. Compound DSL filter (`level:warn AND source:rpc`).
    const expectedCompound = CORPUS.filter((e) => e.level === 'warn' && e.source === 'rpc').length;
    const compoundStart = Date.now();
    await queryInput.fill('level:warn AND source:rpc');
    await expect(streamStatus).toHaveText(new RegExp(`^${expectedCompound.toLocaleString()} log events rendered`), {
      timeout: MAX_FILTER_ROUNDTRIP_MS,
    });
    expect(Date.now() - compoundStart).toBeLessThan(MAX_FILTER_ROUNDTRIP_MS);

    const compoundLabels = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
    expect(compoundLabels.length).toBeGreaterThan(0);
    for (const label of compoundLabels) {
      expect(label).toContain(' warn from rpc:');
    }

    // 5. Clear query and apply a facet filter (`fuzz-worker`).
    await queryInput.fill('');
    await expect(streamStatus).toHaveText(/^12,000 log events rendered/, { timeout: MAX_FILTER_ROUNDTRIP_MS });

    const expectedFuzzWorker = CORPUS.filter((e) => e.source === 'fuzz-worker').length;
    await page.getByRole('checkbox', { name: /fuzz-worker/i }).check();
    await expect(streamStatus).toHaveText(new RegExp(`^${expectedFuzzWorker.toLocaleString()} log events rendered`), {
      timeout: MAX_FILTER_ROUNDTRIP_MS,
    });

    const facetLabels = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
    expect(facetLabels.length).toBeGreaterThan(0);
    for (const label of facetLabels) {
      expect(label).toContain(' from fuzz-worker:');
    }
  });

  test('keeps V8 JavaScript heap bounded across repeated 12,000-row filter and scroll cycles', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'V8 heap metrics are collected through Chromium CDP');
    test.setTimeout(120_000);

    await installLargeCorpusRoute(page);
    const session = await page.context().newCDPSession(page);

    try {
      await page.goto('/logs');
      const streamStatus = page.locator('section[aria-label="Virtualized log stream"] [aria-live="polite"]').first();
      await expect(streamStatus).toContainText('12,000 log events rendered', { timeout: 15_000 });

      const queryInput = page.locator('#log-query-input');
      const list = page.getByRole('list', { name: 'Log events' });

      // Warm up filter/render caches before taking the baseline heap measurement.
      await queryInput.fill('level:error');
      await expect(streamStatus).toContainText('1,200 log events rendered', { timeout: 10_000 });
      await queryInput.fill('');
      await expect(streamStatus).toContainText('12,000 log events rendered', { timeout: 10_000 });

      const baselineBytes = await collectHeapUsage(session);

      const queries = [
        { q: 'level:error', expected: /^1,200 log events rendered/ },
        { q: 'level:warn', expected: /^1,200 log events rendered/ },
        { q: 'source:rpc', expected: /^2,000 log events rendered/ },
        { q: 'contract:token', expected: /^3,000 log events rendered/ },
        { q: '', expected: /^12,000 log events rendered/ },
      ];

      for (let cycle = 0; cycle < FILTER_SCROLL_CYCLES; cycle += 1) {
        for (const step of queries) {
          await queryInput.fill(step.q);
          await expect(streamStatus).toHaveText(step.expected, { timeout: 10_000 });
          await list.evaluate((el) => {
            el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.6);
            el.dispatchEvent(new Event('scroll', { bubbles: true }));
          });
        }
      }

      const retainedHeapBytes = await collectHeapUsage(session);
      const growthBytes = retainedHeapBytes - baselineBytes;

      expect(
        retainedHeapBytes,
        `retained V8 heap ${(retainedHeapBytes / 1024 / 1024).toFixed(1)} MiB exceeds 128 MiB budget`,
      ).toBeLessThanOrEqual(MAX_RETAINED_HEAP_BYTES);
      expect(
        growthBytes,
        `retained V8 heap grew ${(growthBytes / 1024 / 1024).toFixed(1)} MiB across ${FILTER_SCROLL_CYCLES} 12k-row cycles; budget is 24 MiB`,
      ).toBeLessThanOrEqual(MAX_RETAINED_GROWTH_BYTES);
    } finally {
      await session.detach();
    }
  });

  test('scans and filters 10,000+ rows through the live /api/logs/search endpoint', async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto('/logs');
    await expect(page.getByRole('heading', { name: 'Log Query Workbench', level: 1 })).toBeVisible();

    // Default 6-hour window scans 21,600+ rows in the live server dataset.
    const statsBanner = page.locator('[aria-live="polite"]').filter({ hasText: /scanned/i }).first();
    await expect(statsBanner).toBeVisible({ timeout: 15_000 });

    const statsText = (await statsBanner.textContent()) ?? '';
    const scannedMatch = statsText.match(/scanned\s+([\d,]+)/i);
    expect(scannedMatch, `expected scanned count in "${statsText}"`).not.toBeNull();
    const scannedCount = Number((scannedMatch?.[1] ?? '0').replace(/,/g, ''));
    expect(scannedCount).toBeGreaterThanOrEqual(10_000);

    // Filter live server results by level:error and confirm every visible row matches.
    const queryInput = page.locator('#log-query-input');
    const started = Date.now();
    await queryInput.fill('level:error');

    const rows = page.getByRole('list', { name: 'Log events' }).getByRole('listitem');
    await expect(async () => {
      const labels = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
      expect(labels.length).toBeGreaterThan(0);
      expect(labels.every((label) => label.includes(' error from '))).toBe(true);
    }).toPass({ timeout: 10_000 });

    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
