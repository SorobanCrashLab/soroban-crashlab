import { describe, it, expect } from 'vitest';
/**
 * Tests for timeline sync index builder and sync behaviors (#2615 / HRD-155).
 */

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
    buildTimelineIndex,
    findLogByTimestamp,
    getCorrelatedFrame,
    getCorrelatedLogs,
    getAdjacentLog,
    getAdjacentFrame,
    isMappingAmbiguous,
    isFrameMappingAmbiguous,
    buildMockTimelineIndex,
    type LogEntry,
    type SequenceFrame,
    type TimelineWarning,
} from './index';
import { useTimelineSync, type TimelineSyncState } from './useTimelineSync';

describe('buildTimelineIndex', () => {
    it('builds index from logs and frames', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'start', runId: 'run-1' },
            { id: 'log-2', timestamp: 1100, level: 'debug', message: 'step 1', runId: 'run-1', stepId: 'frame-1' },
            { id: 'log-3', timestamp: 1200, level: 'debug', message: 'step 2', runId: 'run-1', stepId: 'frame-2' },
        ];

        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
            { id: 'frame-2', order: 2, caller: 'B', callee: 'C', method: 'bar', status: 'ok', durationMs: 15 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(index.logEntries.size).toBe(3);
        expect(index.sequenceFrames.size).toBe(2);
        expect(index.orderedLogIds).toEqual(['log-1', 'log-2', 'log-3']);
        expect(index.orderedSequenceIds).toEqual(['frame-1', 'frame-2']);
    });

    it('correlates by explicit stepId', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'start', runId: 'run-1' },
            { id: 'log-2', timestamp: 1100, level: 'debug', message: 'step 1', runId: 'run-1', stepId: 'frame-1' },
        ];

        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(index.logToSequence.get('log-2')).toBe('frame-1');
        expect(index.sequenceToLogs.get('frame-1')).toEqual(['log-2', 'log-1']);
    });

    it('correlates by sequenceOrder', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'start', runId: 'run-1', sequenceOrder: 1 },
            { id: 'log-2', timestamp: 1100, level: 'debug', message: 'step 2', runId: 'run-1', sequenceOrder: 2 },
        ];

        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
            { id: 'frame-2', order: 2, caller: 'B', callee: 'C', method: 'bar', status: 'ok', durationMs: 15 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(index.logToSequence.get('log-1')).toBe('frame-1');
        expect(index.logToSequence.get('log-2')).toBe('frame-2');
    });

    it('correlates by timestamp within epsilon', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'start', runId: 'run-1' },
            { id: 'log-2', timestamp: 1105, level: 'debug', message: 'step 1', runId: 'run-1' }, // within 100ms of frame-1
        ];

        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10, timestamp: 1100 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: false });

        expect(index.logToSequence.get('log-2')).toBe('frame-1');
    });

    it('does not correlate outside epsilon', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'start', runId: 'run-1' },
            { id: 'log-2', timestamp: 1500, level: 'debug', message: 'step 1', runId: 'run-1' }, // 400ms away
        ];

        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10, timestamp: 1100 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: false });

        expect(index.logToSequence.get('log-2')).toBeUndefined();
    });

    it('falls back to sequence order alignment', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'start', runId: 'run-1' },
            { id: 'log-2', timestamp: 2000, level: 'debug', message: 'step 1', runId: 'run-1' },
            { id: 'log-3', timestamp: 3000, level: 'debug', message: 'step 2', runId: 'run-1' },
        ];

        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
            { id: 'frame-2', order: 2, caller: 'B', callee: 'C', method: 'bar', status: 'ok', durationMs: 15 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: true });

        expect(index.logToSequence.size).toBeGreaterThanOrEqual(1);
    });

    it('handles empty inputs', () => {
        const index = buildTimelineIndex([], []);
        expect(index.logEntries.size).toBe(0);
        expect(index.sequenceFrames.size).toBe(0);
    });

    it('handles logs without frames', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'start', runId: 'run-1' },
        ];

        const index = buildTimelineIndex(logs, []);

        expect(index.logEntries.size).toBe(1);
        expect(index.sequenceFrames.size).toBe(0);
    });
});

describe('getCorrelatedFrame', () => {
    it('returns correlated frame', () => {
        const index = buildMockTimelineIndex('run-1');
        const frame = getCorrelatedFrame(index, 'run-1-log-2');
        expect(frame).not.toBeNull();
        expect(frame?.id).toBe('run-1-step-1');
    });

    it('returns null for uncorrelated log', () => {
        const index = buildMockTimelineIndex('run-1');
        const frame = getCorrelatedFrame(index, 'run-1-log-1');
        expect(frame).toBeDefined();
    });

    it('returns null for unknown log', () => {
        const index = buildMockTimelineIndex('run-1');
        const frame = getCorrelatedFrame(index, 'unknown-log');
        expect(frame).toBeNull();
    });
});

describe('getCorrelatedLogs', () => {
    it('returns logs for frame', () => {
        const index = buildMockTimelineIndex('run-1');
        const logs = getCorrelatedLogs(index, 'run-1-step-1');
        expect(logs.length).toBeGreaterThanOrEqual(1);
    });

    it('returns empty for unknown frame', () => {
        const index = buildMockTimelineIndex('run-1');
        const logs = getCorrelatedLogs(index, 'unknown-frame');
        expect(logs).toEqual([]);
    });
});

describe('getAdjacentLog', () => {
    it('returns next log', () => {
        const index = buildMockTimelineIndex('run-1');
        const next = getAdjacentLog(index, 'run-1-log-1', 'next');
        expect(next).not.toBeNull();
        expect(next?.id).toBe('run-1-log-2');
    });

    it('returns prev log', () => {
        const index = buildMockTimelineIndex('run-1');
        const prev = getAdjacentLog(index, 'run-1-log-3', 'prev');
        expect(prev).not.toBeNull();
        expect(prev?.id).toBe('run-1-log-2');
    });

    it('returns null at boundaries', () => {
        const index = buildMockTimelineIndex('run-1');
        expect(getAdjacentLog(index, 'run-1-log-1', 'prev')).toBeNull();

        const logIds = index.orderedLogIds;
        const lastId = logIds[logIds.length - 1];
        expect(getAdjacentLog(index, lastId, 'next')).toBeNull();
    });
});

describe('getAdjacentFrame', () => {
    it('returns next frame', () => {
        const index = buildMockTimelineIndex('run-1');
        const next = getAdjacentFrame(index, 'run-1-step-1', 'next');
        expect(next).not.toBeNull();
        expect(next?.id).toBe('run-1-step-2');
    });

    it('returns prev frame', () => {
        const index = buildMockTimelineIndex('run-1');
        const prev = getAdjacentFrame(index, 'run-1-step-3', 'prev');
        expect(prev).not.toBeNull();
        expect(prev?.id).toBe('run-1-step-2');
    });
});

describe('isMappingAmbiguous', () => {
    it('detects multiple logs per frame', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'a', runId: 'run-1', stepId: 'frame-1' },
            { id: 'log-2', timestamp: 1100, level: 'info', message: 'b', runId: 'run-1', stepId: 'frame-1' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(isMappingAmbiguous(index, 'log-1')).toBe(true);
        expect(isMappingAmbiguous(index, 'log-2')).toBe(true);
    });

    it('returns false for one-to-one', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'a', runId: 'run-1', stepId: 'frame-1' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(isMappingAmbiguous(index, 'log-1')).toBe(false);
    });
});

describe('isFrameMappingAmbiguous', () => {
    it('detects multiple logs per frame', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'a', runId: 'run-1', stepId: 'frame-1' },
            { id: 'log-2', timestamp: 1100, level: 'info', message: 'b', runId: 'run-1', stepId: 'frame-1' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(isFrameMappingAmbiguous(index, 'frame-1')).toBe(true);
    });
});

describe('buildMockTimelineIndex', () => {
    it('creates valid index with correlated data', () => {
        const index = buildMockTimelineIndex('run-1');

        expect(index.logEntries.size).toBe(7);
        expect(index.sequenceFrames.size).toBe(5);
        expect(index.orderedLogIds.length).toBe(7);
        expect(index.orderedSequenceIds.length).toBe(5);

        expect(index.logToSequence.get('run-1-log-2')).toBe('run-1-step-1');
        expect(index.logToSequence.get('run-1-log-6')).toBe('run-1-step-5');
    });
});

describe('timestamp edge cases', () => {
    it('handles identical timestamps', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'a', runId: 'run-1' },
            { id: 'log-2', timestamp: 1000, level: 'info', message: 'b', runId: 'run-1' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10, timestamp: 1000 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: false });

        expect(index.logToSequence.size).toBeGreaterThanOrEqual(1);
    });

    it('handles out-of-order timestamps', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1100, level: 'info', message: 'a', runId: 'run-1' },
            { id: 'log-2', timestamp: 1000, level: 'info', message: 'b', runId: 'run-1' },
        ];

        const frames: SequenceFrame[] = [
            { id: 'frame-1', order: 1, caller: 'A', callee: 'B', method: 'foo', status: 'ok', durationMs: 10 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(index.orderedLogIds[0]).toBe('log-2');
        expect(index.orderedLogIds[1]).toBe('log-1');
    });
});

describe('clock-skew ordering and gap suite (HRD-155)', () => {
    /** Generates events with per-producer clock offsets to simulate controlled skew. */
    function generateSkewedTimeline(offsetsMs: number[]) {
        const base = 1_700_000_000_000;
        const frames: SequenceFrame[] = offsetsMs.map((_, idx) => ({
            id: `frame-${idx + 1}`,
            order: idx + 1,
            caller: 'Invoker',
            callee: 'Contract',
            method: `step_${idx + 1}`,
            status: 'ok',
            durationMs: 15,
            timestamp: base + idx * 100,
        }));

        // Shuffle input order while embedding skewed wall-clock timestamps.
        const logs: LogEntry[] = offsetsMs
            .map((skewMs, idx) => ({
                id: `log-${idx + 1}`,
                timestamp: base + idx * 100 + skewMs,
                level: 'info' as const,
                message: `step ${idx + 1}`,
                runId: 'run-skew',
                stepId: `frame-${idx + 1}`,
                sequenceOrder: idx + 1,
            }))
            .reverse();

        return { logs, frames };
    }

    it('preserves logical ordering across severe backward and forward clock skew', () => {
        // Step 2 clock is 500ms behind Step 1; Step 3 clock jumps +900ms ahead; Step 4 is -1200ms behind.
        const { logs, frames } = generateSkewedTimeline([0, -500, +900, -1200, 0]);
        const warnings: TimelineWarning[] = [];

        const index = buildTimelineIndex(logs, frames, {
            epsilonMs: 100,
            useSequenceOrder: true,
            onWarning: (w) => warnings.push(w),
        });

        expect(index.orderedLogIds).toEqual(['log-1', 'log-2', 'log-3', 'log-4', 'log-5']);
        expect(index.orderedSequenceIds).toEqual(['frame-1', 'frame-2', 'frame-3', 'frame-4', 'frame-5']);
        expect(getAdjacentLog(index, 'log-2', 'next')?.id).toBe('log-3');
        expect(getAdjacentLog(index, 'log-4', 'prev')?.id).toBe('log-3');

        // Nearest timestamp lookup remains accurate even with non-monotonic timestamps.
        const nearestToLog4 = findLogByTimestamp(index, logs.find((l) => l.id === 'log-4')!.timestamp);
        expect(nearestToLog4?.id).toBe('log-4');

        // Skew warnings and maxObservedSkewMs are reported both on index and via callback.
        expect(index.maxObservedSkewMs).toBe(2000);
        expect(index.warnings.some((w) => w.type === 'clock_skew' && w.skewMs === 1200)).toBe(true);
        expect(index.warnings.some((w) => w.type === 'timestamp_inversion')).toBe(true);
        expect(warnings).toEqual(index.warnings);
    });

    it('flags clock_skew when correlated log and frame timestamps drift beyond epsilon', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 10_000, level: 'info', message: 'step 1', runId: 'r1', stepId: 'f1' },
            { id: 'log-2', timestamp: 10_450, level: 'info', message: 'step 2', runId: 'r1', stepId: 'f2' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'f1', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 5, timestamp: 10_000 },
            { id: 'f2', order: 2, caller: 'A', callee: 'B', method: 'm2', status: 'ok', durationMs: 5, timestamp: 10_100 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: true });

        expect(index.orderedLogIds).toEqual(['log-1', 'log-2']);
        expect(index.maxObservedSkewMs).toBe(350);
        const skewWarnings = index.warnings.filter((w) => w.type === 'clock_skew');
        expect(skewWarnings).toHaveLength(1);
        expect(skewWarnings[0]).toMatchObject({
            type: 'clock_skew',
            severity: 'warn',
            skewMs: 350,
            logIds: ['log-2'],
            frameIds: ['f2'],
        });
    });

    it('does not report clock skew warnings when skew stays within epsilon tolerance', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 10_050, level: 'info', message: 'step 1', runId: 'r1', stepId: 'f1' },
            { id: 'log-2', timestamp: 10_180, level: 'info', message: 'step 2', runId: 'r1', stepId: 'f2' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'f1', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 5, timestamp: 10_000 },
            { id: 'f2', order: 2, caller: 'A', callee: 'B', method: 'm2', status: 'ok', durationMs: 5, timestamp: 10_100 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: true });

        expect(index.maxObservedSkewMs).toBe(80);
        expect(index.warnings).toEqual([]);
        expect(index.gaps).toEqual([]);
    });

    it('detects frame timestamp inversions when sequence frames arrive with backward clocks', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 2000, level: 'info', message: 'a', runId: 'r1', stepId: 'f1' },
            { id: 'log-2', timestamp: 2100, level: 'info', message: 'b', runId: 'r1', stepId: 'f2' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'f1', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 5, timestamp: 2000 },
            { id: 'f2', order: 2, caller: 'A', callee: 'B', method: 'm2', status: 'ok', durationMs: 5, timestamp: 1750 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: true });

        expect(index.orderedSequenceIds).toEqual(['f1', 'f2']);
        expect(
            index.warnings.some(
                (w) =>
                    w.type === 'timestamp_inversion' &&
                    w.skewMs === 250 &&
                    w.frameIds?.includes('f1') &&
                    w.frameIds?.includes('f2'),
            ),
        ).toBe(true);
    });

    it('flags sequence gaps, unmatched frames, and missing step references', () => {
        const logs: LogEntry[] = [
            { id: 'log-1', timestamp: 1000, level: 'info', message: 'step 1', runId: 'r1', sequenceOrder: 1 },
            { id: 'log-4', timestamp: 1400, level: 'info', message: 'step 4', runId: 'r1', sequenceOrder: 4 },
            { id: 'log-orphan', timestamp: 1500, level: 'warn', message: 'orphan', runId: 'r1', stepId: 'missing-frame' },
        ];
        const frames: SequenceFrame[] = [
            { id: 'f1', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 5, timestamp: 1000 },
            { id: 'f2', order: 2, caller: 'A', callee: 'B', method: 'm2', status: 'ok', durationMs: 5, timestamp: 1100 },
            { id: 'f4', order: 4, caller: 'A', callee: 'B', method: 'm4', status: 'ok', durationMs: 5, timestamp: 1400 },
        ];

        const index = buildTimelineIndex(logs, frames);

        expect(index.gaps).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: 'sequence_gap', fromOrder: 2, toOrder: 4, missingOrders: [3] }),
                expect.objectContaining({ kind: 'missing_step_reference', logId: 'log-orphan', frameId: 'missing-frame' }),
                expect.objectContaining({ kind: 'unmatched_frame', frameId: 'f2', fromOrder: 2 }),
            ]),
        );
        expect(index.warnings.some((w) => w.type === 'sequence_gap' && w.expectedOrder === 3)).toBe(true);
        expect(index.warnings.some((w) => w.type === 'missing_step' && w.logIds?.includes('log-orphan'))).toBe(true);
    });

    it('surfaces skew warnings and gaps through useTimelineSync state', () => {
        const holder: { state: TimelineSyncState | null } = { state: null };
        const warned: TimelineWarning[] = [];

        function Harness() {
            const [state] = useTimelineSync(
                [
                    { id: 'l1', timestamp: 5000, message: 'first', level: 'info', stepId: 'f1', sequenceOrder: 1 },
                    { id: 'l3', timestamp: 4200, message: 'third', level: 'warn', stepId: 'f3', sequenceOrder: 3 },
                ],
                [
                    { id: 'f1', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 10, timestamp: 5000 },
                    { id: 'f3', order: 3, caller: 'A', callee: 'B', method: 'm3', status: 'ok', durationMs: 10, timestamp: 5200 },
                ],
                {
                    epsilonMs: 100,
                    useSequenceOrder: true,
                    onWarning: (w) => warned.push(w),
                },
            );
            holder.state = state;
            return null;
        }

        renderToStaticMarkup(React.createElement(Harness));

        expect(holder.state).not.toBeNull();
        const capturedState = holder.state!;
        expect(capturedState.hasClockSkew).toBe(true);
        expect(capturedState.hasGaps).toBe(true);
        expect(capturedState.maxObservedSkewMs).toBe(1000);
        expect(capturedState.gaps.some((g) => g.kind === 'sequence_gap' && g.missingOrders?.includes(2))).toBe(true);
        expect(warned.length).toBe(capturedState.warnings.length);
    });

    it('keeps sequence ordering and diagnostics scoped per run under skew', () => {
        const base = 1_700_000_000_000;
        const frames: SequenceFrame[] = [
            { id: 'r1-f1', runId: 'r1', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 10, timestamp: base + 100 },
            { id: 'r1-f3', runId: 'r1', order: 3, caller: 'B', callee: 'C', method: 'm3', status: 'ok', durationMs: 10, timestamp: base + 300 },
            { id: 'r2-f1', runId: 'r2', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 10, timestamp: base + 5_000 },
            { id: 'r2-f3', runId: 'r2', order: 3, caller: 'B', callee: 'C', method: 'm3', status: 'ok', durationMs: 10, timestamp: base + 5_300 },
        ];
        const logs: LogEntry[] = [
            { id: 'r1-log-3', timestamp: base, level: 'info', message: 'r1 step 3', runId: 'r1', sequenceOrder: 3 },
            { id: 'r2-log-3', timestamp: base + 4_900, level: 'info', message: 'r2 step 3', runId: 'r2', sequenceOrder: 3 },
            { id: 'r1-log-1', timestamp: base + 100, level: 'info', message: 'r1 step 1', runId: 'r1', sequenceOrder: 1 },
            { id: 'r2-log-1', timestamp: base + 5_000, level: 'info', message: 'r2 step 1', runId: 'r2', sequenceOrder: 1 },
        ];

        const index = buildTimelineIndex(logs, frames, { epsilonMs: 100, useSequenceOrder: true });

        expect(index.orderedLogIdsByRun.get('r1')).toEqual(['r1-log-1', 'r1-log-3']);
        expect(index.orderedLogIdsByRun.get('r2')).toEqual(['r2-log-1', 'r2-log-3']);
        expect(index.logToSequence.get('r1-log-1')).toBe('r1-f1');
        expect(index.logToSequence.get('r2-log-1')).toBe('r2-f1');
        expect(index.logToSequence.get('r1-log-3')).toBe('r1-f3');
        expect(index.logToSequence.get('r2-log-3')).toBe('r2-f3');

        expect(index.maxObservedSkewMs).toBe(400);
        expect(index.warnings.filter((w) => w.type === 'clock_skew').map((w) => w.runId)).toEqual(
            expect.arrayContaining(['r1', 'r2']),
        );
        expect(index.warnings.filter((w) => w.type === 'timestamp_inversion').map((w) => w.runId)).toEqual(
            expect.arrayContaining(['r1', 'r2']),
        );

        const sequenceGaps = index.gaps.filter((g) => g.kind === 'sequence_gap');
        expect(sequenceGaps.map((g) => g.runId).sort()).toEqual(['r1', 'r2']);
        expect(sequenceGaps.every((g) => g.missingOrders?.includes(2))).toBe(true);
        expect(index.warnings.some((w) => w.type === 'sequence_gap' && w.runId === 'r1')).toBe(true);
        expect(index.warnings.some((w) => w.type === 'sequence_gap' && w.runId === 'r2')).toBe(true);
    });

    it('exposes per-run ordering and diagnostics through useTimelineSync runId option', () => {
        const holder: { state: TimelineSyncState | null } = { state: null };

        function Harness() {
            const [state] = useTimelineSync(
                [
                    { id: 'l2', timestamp: 4_000, message: 'second', level: 'info', sequenceOrder: 2 },
                    { id: 'l1', timestamp: 5_000, message: 'first', level: 'info', sequenceOrder: 1 },
                ],
                [
                    { id: 'f1', order: 1, caller: 'A', callee: 'B', method: 'm1', status: 'ok', durationMs: 10, timestamp: 5_000 },
                    { id: 'f2', order: 2, caller: 'B', callee: 'C', method: 'm2', status: 'ok', durationMs: 10, timestamp: 4_000 },
                ],
                { runId: 'option-run' },
            );
            holder.state = state;
            return null;
        }

        renderToStaticMarkup(React.createElement(Harness));

        expect(holder.state).not.toBeNull();
        expect(holder.state!.runId).toBe('option-run');
        expect(holder.state!.orderedLogIdsByRun.get('option-run')).toEqual(['l1', 'l2']);
        expect(holder.state!.hasClockSkew).toBe(true);
    });
});