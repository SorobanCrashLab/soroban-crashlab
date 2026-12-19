import { describe, expect, it } from 'vitest';
import { LogIngestionBuffer, noticesFromIngestion } from './client';
import { gapsToMarkers } from './correlation';
import { boundedEvents } from './dataset';

describe('bounded log ingestion', () => {
  it('keeps memory bounded under high-volume ingestion', () => {
    const buf = new LogIngestionBuffer<{ id: string; n: number }>({ capacity: 100 });
    for (let i = 0; i < 10_000; i += 1) {
      buf.ingest([{ id: `e-${i}`, n: i }], i);
    }
    const snap = buf.snapshot();
    expect(snap.size).toBe(100);
    expect(snap.events).toHaveLength(100);
    // only the newest 100 remain
    expect(snap.events[0].n).toBe(9_900);
    expect(snap.events[99].n).toBe(9_999);
    expect(snap.capacity).toBe(100);
  });

  it('counts dropped events when overflowing', () => {
    const buf = new LogIngestionBuffer<{ id: string }>({ capacity: 3 });
    buf.ingest([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 1);
    expect(buf.dropped).toBe(0);
    buf.ingest([{ id: 'd' }, { id: 'e' }], 2);
    expect(buf.dropped).toBe(2);
    expect(buf.size).toBe(3);
    expect(buf.snapshot().events.map((e) => e.id)).toEqual(['c', 'd', 'e']);
  });

  it('surfaces gaps to consumers via notices/markers', () => {
    const buf = new LogIngestionBuffer<{ id: string }>({ capacity: 2 });
    buf.ingest([{ id: '1' }, { id: '2' }, { id: '3' }], 10);
    const snap = buf.snapshot();
    expect(snap.dropped).toBe(1);
    expect(snap.gaps.length).toBeGreaterThan(0);
    expect(snap.gaps[0]).toMatchObject({ dropped: 1, afterCursor: 10 });

    const notices = noticesFromIngestion(snap);
    expect(notices).toHaveLength(1);
    expect(notices[0].kind).toBe('dropped');
    expect(notices[0].count).toBe(1);
    expect(notices[0].message).toContain('Dropped 1');

    const markers = gapsToMarkers(snap.gaps);
    expect(markers[0].kind).toBe('gap');
    expect(markers[0].message).toContain('Gap');
  });

  it('supports backpressure mode (reject instead of evict)', () => {
    const buf = new LogIngestionBuffer<{ id: string }>({ capacity: 2, backpressure: true });
    const accepted1 = buf.ingest([{ id: 'a' }, { id: 'b' }], 1);
    expect(accepted1).toBe(2);
    const accepted2 = buf.ingest([{ id: 'c' }], 2);
    expect(accepted2).toBe(0);
    expect(buf.dropped).toBe(1);
    expect(buf.snapshot().events.map((e) => e.id)).toEqual(['a', 'b']);
    expect(buf.saturated).toBe(true);
  });
});

describe('bounded dataset reads', () => {
  it('never materializes more than the limit', () => {
    const res = boundedEvents(0, 999_999, 50);
    expect(res.events).toHaveLength(50);
    expect(res.truncated).toBe(999_950);
    // memory bound: result is only the capped slice
    expect(res.events[0].id).toBe('log-0');
    expect(res.events[49].id).toBe('log-49');
  });
});
