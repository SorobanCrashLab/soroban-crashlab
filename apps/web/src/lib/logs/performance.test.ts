import { describe, expect, it } from 'vitest';
import { computeVirtualWindow, estimateMaxWindowRows } from '@/app/runs-table/virtual-window';
import { parseQuery } from '@/features/logs/query-engine/dsl/parser';
import { matchesQuery } from '@/features/logs/query-engine/dsl/evaluate';
import { LogIngestionBuffer, noticesFromIngestion } from './client';
import { buildCorrelationLinksForEvents, gapsToMarkers } from './correlation';
import { boundedEvents, LOG_DATASET_SIZE } from './dataset';
import type { LogEvent } from './types';

const LARGE_ROW_COUNT = 15_000;

describe('large-volume log viewer performance & boundedness (10k+ rows)', () => {
  it('generates 15,000+ rows within budget and keeps dataset reads bounded', () => {
    const started = performance.now();
    const result = boundedEvents(0, LARGE_ROW_COUNT - 1, LARGE_ROW_COUNT);
    const elapsedMs = performance.now() - started;

    expect(result.events).toHaveLength(LARGE_ROW_COUNT);
    expect(result.truncated).toBe(0);
    expect(elapsedMs).toBeLessThan(2_000);

    // Requesting across the full 1M+ corpus must never materialize beyond the limit.
    const capped = boundedEvents(0, LOG_DATASET_SIZE - 1, 10_000);
    expect(capped.events).toHaveLength(10_000);
    expect(capped.truncated).toBe(LOG_DATASET_SIZE - 10_000);
  });

  it('ingests 25,000+ events into LogIngestionBuffer in O(1) per event with bounded memory and gap metadata', () => {
    const capacity = 2_000;
    const totalEvents = 25_000;
    const buffer = new LogIngestionBuffer<LogEvent>({ capacity });
    const { events } = boundedEvents(0, totalEvents - 1, totalEvents);

    const started = performance.now();
    // Ingest in small batches with distinct cursors to stress both eviction and gap tracking.
    const batchSize = 25;
    for (let offset = 0; offset < events.length; offset += batchSize) {
      buffer.ingest(events.slice(offset, offset + batchSize), offset + batchSize);
    }
    const elapsedMs = performance.now() - started;

    const snap = buffer.snapshot();
    expect(snap.size).toBe(capacity);
    expect(snap.events).toHaveLength(capacity);
    expect(snap.dropped).toBe(totalEvents - capacity);
    expect(snap.saturated).toBe(true);
    // Ordering preserved: oldest retained is index (totalEvents - capacity), newest is last.
    expect(snap.events[0].id).toBe(`log-${totalEvents - capacity}`);
    expect(snap.events[capacity - 1].id).toBe(`log-${totalEvents - 1}`);

    // Gap metadata stays bounded even across 1,000 distinct cursors, while preserving exact drop totals.
    expect(snap.gaps.length).toBeLessThanOrEqual(256);
    const totalGapDrops = snap.gaps.reduce((sum, gap) => sum + gap.dropped, 0);
    expect(totalGapDrops).toBe(snap.dropped);

    const notices = noticesFromIngestion(snap);
    const markers = gapsToMarkers(snap.gaps);
    expect(notices.length).toBe(snap.gaps.length);
    expect(markers.length).toBe(snap.gaps.length);

    // O(1) ring buffer should complete 25k evictions well under 500ms (previous shift() was quadratic).
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('filters 15,000+ rows accurately and responsively with the query DSL', () => {
    const { events } = boundedEvents(0, LARGE_ROW_COUNT - 1, LARGE_ROW_COUNT);

    const errorQuery = parseQuery('level:error');
    const compoundQuery = parseQuery('level:warn AND source:rpc');
    const negatedQuery = parseQuery('NOT level:debug');
    const wildcardQuery = parseQuery('contract:token AND trace_id:tr-1*');

    expect(errorQuery.valid).toBe(true);
    expect(compoundQuery.valid).toBe(true);
    expect(negatedQuery.valid).toBe(true);
    expect(wildcardQuery.valid).toBe(true);

    const started = performance.now();
    const errorMatches = events.filter((event) => matchesQuery(event, errorQuery.ast));
    const compoundMatches = events.filter((event) => matchesQuery(event, compoundQuery.ast));
    const negatedMatches = events.filter((event) => matchesQuery(event, negatedQuery.ast));
    const wildcardMatches = events.filter((event) => matchesQuery(event, wildcardQuery.ast));
    const elapsedMs = performance.now() - started;

    // Verify exact filter correctness against direct predicates (zero false positives or misses).
    const expectedErrors = events.filter((event) => event.level === 'error');
    const expectedCompound = events.filter((event) => event.level === 'warn' && event.source === 'rpc');
    const expectedNegated = events.filter((event) => event.level !== 'debug');
    const expectedWildcard = events.filter(
      (event) => event.contract === 'token' && (event.trace_id ?? '').startsWith('tr-1'),
    );

    expect(errorMatches.length).toBe(expectedErrors.length);
    expect(errorMatches.length).toBeGreaterThan(0);
    expect(errorMatches.every((event) => event.level === 'error')).toBe(true);

    expect(compoundMatches.length).toBe(expectedCompound.length);
    expect(compoundMatches.length).toBeGreaterThan(0);
    expect(compoundMatches.every((event) => event.level === 'warn' && event.source === 'rpc')).toBe(true);

    expect(negatedMatches.length).toBe(expectedNegated.length);
    expect(negatedMatches.every((event) => event.level !== 'debug')).toBe(true);

    expect(wildcardMatches.length).toBe(expectedWildcard.length);
    expect(wildcardMatches.length).toBeGreaterThan(0);

    // Filtering 4 distinct queries over 15k rows (60k evaluations) stays responsive.
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it('keeps virtualized window size O(1) across 15,000+ rows at every scroll offset', () => {
    const rowHeight = 34;
    const viewportHeight = 620;
    const overscan = 6;
    const maxAllowed = estimateMaxWindowRows(viewportHeight, rowHeight, overscan);

    const scrollPositions = [0, 5_000, 120_000, 250_000, LARGE_ROW_COUNT * rowHeight];
    for (const scrollTop of scrollPositions) {
      const win = computeVirtualWindow({
        scrollTop,
        viewportHeight,
        rowHeight,
        rowCount: LARGE_ROW_COUNT,
        overscan,
      });
      expect(win.count).toBeGreaterThan(0);
      // Partial rows at both viewport edges can add at most 1 row beyond the ceiling estimate.
      expect(win.count).toBeLessThanOrEqual(maxAllowed + 1);
      expect(win.totalHeight).toBe(LARGE_ROW_COUNT * rowHeight);
    }
  });

  it('deduplicates correlation links across large event batches without freezing', () => {
    const { events } = boundedEvents(0, 9_999, 10_000);
    const started = performance.now();
    const links = buildCorrelationLinksForEvents(events);
    const elapsedMs = performance.now() - started;

    expect(links.length).toBeGreaterThan(0);
    const uniqueHrefs = new Set(links.map((link) => link.href));
    expect(uniqueHrefs.size).toBe(links.length);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
