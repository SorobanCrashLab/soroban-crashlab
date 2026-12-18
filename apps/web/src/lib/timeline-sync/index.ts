/**
 * Timeline Sync Index Builder - correlates log entries with sequence diagram frames.
 * Provides bidirectional navigation between log scrubber and sequence diagram.
 */


export interface LogEntry {
    id: string;
    timestamp: number; // ISO timestamp as number
    level: 'debug' | 'info' | 'warn' | 'error';
    message: string;
    runId: string;
    stepId?: string; // correlation to sequence step
    sequenceOrder?: number;
}

export interface SequenceFrame {
    id: string;
    order: number;
    caller: string;
    callee: string;
    method: string;
    status: 'ok' | 'error' | 'pending';
    durationMs: number;
    timestamp?: number; // estimated timestamp
    logEntryIds?: string[]; // correlated log entries
    runId?: string;
}

export type TimelineWarningType =
    | 'clock_skew'
    | 'timestamp_inversion'
    | 'sequence_gap'
    | 'missing_step';

export interface TimelineWarning {
    type: TimelineWarningType;
    severity: 'warn' | 'error';
    runId?: string;
    message: string;
    skewMs?: number;
    logIds?: string[];
    frameIds?: string[];
    expectedOrder?: number;
    actualOrder?: number;
}

export interface TimelineGap {
    kind: 'sequence_gap' | 'unmatched_frame' | 'missing_step_reference';
    runId?: string;
    fromOrder?: number;
    toOrder?: number;
    missingOrders?: number[];
    frameId?: string;
    logId?: string;
    message: string;
}

export interface TimelineIndex {
    logEntries: Map<string, LogEntry>;
    sequenceFrames: Map<string, SequenceFrame>;
    // Correlation mapping: logEntryId -> sequenceFrameId
    logToSequence: Map<string, string>;
    sequenceToLogs: Map<string, string[]>;
    // Timeline ordering
    orderedLogIds: string[];
    orderedSequenceIds: string[];
    orderedLogIdsByRun: Map<string, string[]>;
    orderedSequenceIdsByRun: Map<string, string[]>;
    // Clock skew & gap diagnostics
    warnings: TimelineWarning[];
    gaps: TimelineGap[];
    maxObservedSkewMs: number;
}

export interface CorrelationConfig {
    epsilonMs: number; // tolerance for timestamp matching
    useSequenceOrder: boolean; // prefer sequence order over timestamps
    runId?: string;
    onWarning?: (warning: TimelineWarning) => void;
}

function effectiveRunId(value: string | undefined, config: CorrelationConfig): string {
    return value || config.runId || '';
}

function runIdsMatch(logRunId: string, frameRunId: string): boolean {
    return !logRunId || !frameRunId || logRunId === frameRunId;
}

/**
 * Default correlation configuration.
 * epsilon: 100ms tolerance for clock skew between logs and sequence frames.
 */
export const DEFAULT_CORRELATION_CONFIG: CorrelationConfig = {
    epsilonMs: 100,
    useSequenceOrder: true,
};

function computeLogicalOrderedLogIds(
    logEntries: LogEntry[],
    explicitOrderByLogId: Map<string, number>,
    inputIndexByLogId: Map<string, number>,
    useSequenceOrder: boolean,
): string[] {
    if (logEntries.length === 0) return [];

    if (!useSequenceOrder) {
        return [...logEntries]
            .sort((a, b) => a.timestamp - b.timestamp || (inputIndexByLogId.get(a.id) ?? 0) - (inputIndexByLogId.get(b.id) ?? 0))
            .map((e) => e.id);
    }

    // Group ordered logs by their logical order rank so every lower order precedes every higher order,
    // while unordered logs interleave deterministically by timestamp without violating causal order.
    const distinctOrders = [...new Set(explicitOrderByLogId.values())].sort((a, b) => a - b);
    if (distinctOrders.length <= 1) {
        return [...logEntries]
            .sort((a, b) => a.timestamp - b.timestamp || (inputIndexByLogId.get(a.id) ?? 0) - (inputIndexByLogId.get(b.id) ?? 0))
            .map((e) => e.id);
    }

    const orderBuckets = new Map<number, LogEntry[]>();
    const ready: LogEntry[] = [];

    for (const entry of logEntries) {
        const order = explicitOrderByLogId.get(entry.id);
        if (order === undefined || order === distinctOrders[0]) {
            ready.push(entry);
        } else {
            const bucket = orderBuckets.get(order) ?? [];
            bucket.push(entry);
            orderBuckets.set(order, bucket);
        }
    }

    const compareReady = (a: LogEntry, b: LogEntry): number => {
        const orderA = explicitOrderByLogId.get(a.id);
        const orderB = explicitOrderByLogId.get(b.id);
        if (orderA !== undefined && orderB !== undefined && orderA !== orderB) {
            return orderA - orderB;
        }
        if (a.timestamp !== b.timestamp) {
            return a.timestamp - b.timestamp;
        }
        return (inputIndexByLogId.get(a.id) ?? 0) - (inputIndexByLogId.get(b.id) ?? 0);
    };

    const ordered: string[] = [];
    let currentOrderIdx = 0;
    let remainingInCurrentOrder = ready.filter(
        (e) => explicitOrderByLogId.get(e.id) === distinctOrders[0],
    ).length;

    while (ready.length > 0) {
        ready.sort(compareReady);
        const next = ready.shift()!;
        ordered.push(next.id);

        const nextOrder = explicitOrderByLogId.get(next.id);
        if (nextOrder !== undefined && nextOrder === distinctOrders[currentOrderIdx]) {
            remainingInCurrentOrder -= 1;
            if (remainingInCurrentOrder === 0 && currentOrderIdx + 1 < distinctOrders.length) {
                currentOrderIdx += 1;
                const unlocked = orderBuckets.get(distinctOrders[currentOrderIdx]) ?? [];
                remainingInCurrentOrder = unlocked.length;
                ready.push(...unlocked);
            }
        }
    }

    return ordered;
}

/**
 * Builds a timeline index from log entries and sequence frames.
 * Correlates entries by timestamp/sequence order with tolerance matching,
 * preserves logical ordering under clock skew, and reports skew warnings and gaps.
 */
export function buildTimelineIndex(
    logEntries: LogEntry[],
    sequenceFrames: SequenceFrame[],
    config: CorrelationConfig = DEFAULT_CORRELATION_CONFIG
): TimelineIndex {
    const logMap = new Map<string, LogEntry>();
    const sequenceMap = new Map<string, SequenceFrame>();
    const logToSequence = new Map<string, string>();
    const sequenceToLogs = new Map<string, string[]>();
    const inputIndexByLogId = new Map<string, number>();
    const explicitOrderByLogId = new Map<string, number>();
    const warnings: TimelineWarning[] = [];
    const gaps: TimelineGap[] = [];
    let maxObservedSkewMs = 0;

    // Build lookup maps
    logEntries.forEach((entry, idx) => {
        logMap.set(entry.id, entry);
        inputIndexByLogId.set(entry.id, idx);
    });
    for (const frame of sequenceFrames) {
        sequenceMap.set(frame.id, frame);
    }

    const runIdForLog = (entry: LogEntry) => effectiveRunId(entry.runId, config);
    const runIdForFrame = (frame: SequenceFrame) => effectiveRunId(frame.runId, config);

    const framesByRun = new Map<string, SequenceFrame[]>();
    for (const frame of sequenceFrames) {
        const runId = runIdForFrame(frame);
        const group = framesByRun.get(runId) ?? [];
        group.push(frame);
        framesByRun.set(runId, group);
    }

    const sortedFramesByRun = new Map<string, SequenceFrame[]>();
    const frameByRunOrder = new Map<string, Map<number, SequenceFrame>>();
    for (const [runId, frames] of framesByRun) {
        const sorted = [...frames].sort((a, b) => a.order - b.order);
        sortedFramesByRun.set(runId, sorted);
        const byOrder = new Map<number, SequenceFrame>();
        for (const frame of sorted) {
            if (!byOrder.has(frame.order)) byOrder.set(frame.order, frame);
        }
        frameByRunOrder.set(runId, byOrder);
    }

    const sortedFrames = [...sequenceFrames].sort((a, b) => a.order - b.order);
    const orderedSequenceIdsByRun = new Map(
        [...sortedFramesByRun].map(([runId, frames]) => [runId, frames.map(f => f.id)]),
    );
    const orderedSequenceIds = [...orderedSequenceIdsByRun.values()].flat();

    const hasFrameForOrder = (runId: string, order: number): boolean =>
        (frameByRunOrder.get(runId)?.has(order) ?? false) ||
        (runId !== '' && (frameByRunOrder.get('')?.has(order) ?? false));

    // First pass: explicit correlations (stepId / sequenceOrder)
    for (const entry of logEntries) {
        const entryRunId = runIdForLog(entry);
        if (entry.stepId) {
            const targetFrame = sequenceMap.get(entry.stepId);
            if (targetFrame && runIdsMatch(entryRunId, runIdForFrame(targetFrame))) {
                logToSequence.set(entry.id, entry.stepId);
                const existing = sequenceToLogs.get(entry.stepId) || [];
                existing.push(entry.id);
                sequenceToLogs.set(entry.stepId, existing);
                explicitOrderByLogId.set(entry.id, entry.sequenceOrder ?? targetFrame.order);
            } else {
                const gapMsg = `Log "${entry.id}" references missing sequence step "${entry.stepId}"`;
                gaps.push({
                    kind: 'missing_step_reference',
                    runId: entryRunId || undefined,
                    logId: entry.id,
                    frameId: entry.stepId,
                    message: gapMsg,
                });
                warnings.push({
                    type: 'missing_step',
                    severity: 'warn',
                    runId: entryRunId || undefined,
                    message: gapMsg,
                    logIds: [entry.id],
                    frameIds: [entry.stepId],
                });
                if (entry.sequenceOrder !== undefined) {
                    explicitOrderByLogId.set(entry.id, entry.sequenceOrder);
                }
            }
        } else if (entry.sequenceOrder !== undefined) {
            explicitOrderByLogId.set(entry.id, entry.sequenceOrder);
            const candidates = sortedFrames.filter(
                (frame) => frame.order === entry.sequenceOrder && runIdsMatch(entryRunId, runIdForFrame(frame)),
            );
            const frame = candidates.find((candidate) => runIdForFrame(candidate) === entryRunId) ?? candidates[0];
            if (frame) {
                logToSequence.set(entry.id, frame.id);
                const existing = sequenceToLogs.get(frame.id) || [];
                existing.push(entry.id);
                sequenceToLogs.set(frame.id, existing);
            } else {
                const gapMsg = `Log "${entry.id}" references missing sequence order ${entry.sequenceOrder}`;
                gaps.push({
                    kind: 'missing_step_reference',
                    runId: entryRunId || undefined,
                    logId: entry.id,
                    fromOrder: entry.sequenceOrder,
                    message: gapMsg,
                });
                warnings.push({
                    type: 'missing_step',
                    severity: 'warn',
                    runId: entryRunId || undefined,
                    message: gapMsg,
                    logIds: [entry.id],
                    expectedOrder: entry.sequenceOrder,
                });
            }
        }
    }

    // Second pass: timestamp-based correlation for unmatched logs
    const unmatchedLogs = logEntries.filter(e => !logToSequence.has(e.id));

    for (const entry of unmatchedLogs) {
        let bestMatch: SequenceFrame | null = null;
        let bestDiff = config.epsilonMs + 1;

        for (const frame of sortedFrames) {
            if (frame.timestamp === undefined) continue;
            if (!runIdsMatch(runIdForLog(entry), runIdForFrame(frame))) continue;
            const diff = Math.abs(entry.timestamp - frame.timestamp);
            if (diff < bestDiff && diff <= config.epsilonMs) {
                bestDiff = diff;
                bestMatch = frame;
            }
        }

        if (bestMatch) {
            logToSequence.set(entry.id, bestMatch.id);
            const existing = sequenceToLogs.get(bestMatch.id) || [];
            existing.push(entry.id);
            sequenceToLogs.set(bestMatch.id, existing);
        }
    }

    // Third pass: sequence order alignment for remaining unmatched
    const stillUnmatched = unmatchedLogs
        .filter(e => !logToSequence.has(e.id))
        .sort((a, b) => a.timestamp - b.timestamp || (inputIndexByLogId.get(a.id) ?? 0) - (inputIndexByLogId.get(b.id) ?? 0));

    if (config.useSequenceOrder && stillUnmatched.length > 0 && sortedFrames.length > 0) {
        for (let i = 0; i < stillUnmatched.length; i++) {
            const entry = stillUnmatched[i];
            const entryRunId = runIdForLog(entry);
            const candidateFrames = sortedFrames.filter(
                (frame) => runIdsMatch(entryRunId, runIdForFrame(frame)),
            );
            if (candidateFrames.length === 0) continue;
            const frameIdx = Math.min(
                Math.floor((i / stillUnmatched.length) * candidateFrames.length),
                candidateFrames.length - 1
            );
            const frame = candidateFrames[frameIdx];
            logToSequence.set(entry.id, frame.id);
            const existing = sequenceToLogs.get(frame.id) || [];
            existing.push(entry.id);
            sequenceToLogs.set(frame.id, existing);
        }
    }

    const logsByRun = new Map<string, LogEntry[]>();
    for (const entry of logEntries) {
        const runId = runIdForLog(entry);
        const group = logsByRun.get(runId) ?? [];
        group.push(entry);
        logsByRun.set(runId, group);
    }
    const orderedLogIdsByRun = new Map(
        [...logsByRun].map(([runId, entries]) => [
            runId,
            computeLogicalOrderedLogIds(
                entries,
                explicitOrderByLogId,
                inputIndexByLogId,
                config.useSequenceOrder,
            ),
        ]),
    );
    const orderedLogIds = [...orderedLogIdsByRun.values()].flat();

    // Detect cross-entity clock skew between correlated logs and frames
    for (const [logId, frameId] of logToSequence.entries()) {
        const entry = logMap.get(logId);
        const frame = sequenceMap.get(frameId);
        if (!entry || !frame || frame.timestamp === undefined) continue;

        const skewMs = Math.abs(entry.timestamp - frame.timestamp);
        if (skewMs > maxObservedSkewMs) maxObservedSkewMs = skewMs;

        if (skewMs > config.epsilonMs) {
            warnings.push({
                type: 'clock_skew',
                severity: 'warn',
                runId: runIdForLog(entry) || runIdForFrame(frame) || undefined,
                skewMs,
                logIds: [entry.id],
                frameIds: [frame.id],
                message: `Clock skew of ${skewMs}ms between log "${entry.id}" and frame "${frame.id}" (tolerance ${config.epsilonMs}ms)`,
            });
        }
    }

    // Detect causal timestamp inversions across logically ordered logs
    const rankedLogsByRun = new Map<string, LogEntry[]>();
    for (const entry of logEntries) {
        if (!explicitOrderByLogId.has(entry.id)) continue;
        const runId = runIdForLog(entry);
        const group = rankedLogsByRun.get(runId) ?? [];
        group.push(entry);
        rankedLogsByRun.set(runId, group);
    }

    for (const [runId, rankedLogs] of rankedLogsByRun) {
        const orderedRankedLogs = [...rankedLogs].sort((a, b) => {
            const orderDiff = explicitOrderByLogId.get(a.id)! - explicitOrderByLogId.get(b.id)!;
            if (orderDiff !== 0) return orderDiff;
            return a.timestamp - b.timestamp || (inputIndexByLogId.get(a.id) ?? 0) - (inputIndexByLogId.get(b.id) ?? 0);
        });

        let maxSeenLog: { entry: LogEntry; order: number } | null = null;
        for (const entry of orderedRankedLogs) {
            const order = explicitOrderByLogId.get(entry.id)!;
            if (maxSeenLog && order > maxSeenLog.order && entry.timestamp < maxSeenLog.entry.timestamp) {
                const skewMs = maxSeenLog.entry.timestamp - entry.timestamp;
                if (skewMs > maxObservedSkewMs) maxObservedSkewMs = skewMs;
                warnings.push({
                    type: 'timestamp_inversion',
                    severity: 'warn',
                    runId: runId || undefined,
                    skewMs,
                    logIds: [maxSeenLog.entry.id, entry.id],
                    expectedOrder: maxSeenLog.order,
                    actualOrder: order,
                    message: `Timestamp inversion of ${skewMs}ms: log "${entry.id}" (order ${order}, ts ${entry.timestamp}) precedes "${maxSeenLog.entry.id}" (order ${maxSeenLog.order}, ts ${maxSeenLog.entry.timestamp})`,
                });
            }
            if (!maxSeenLog || entry.timestamp >= maxSeenLog.entry.timestamp) {
                maxSeenLog = { entry, order };
            }
        }
    }

    // Detect causal timestamp inversions across ordered sequence frames
    for (const [runId, frames] of sortedFramesByRun) {
        let maxSeenFrame: SequenceFrame | null = null;
        for (const frame of frames) {
            if (frame.timestamp === undefined) continue;
            if (maxSeenFrame && maxSeenFrame.timestamp !== undefined && frame.order > maxSeenFrame.order && frame.timestamp < maxSeenFrame.timestamp) {
                const skewMs = maxSeenFrame.timestamp - frame.timestamp;
                if (skewMs > maxObservedSkewMs) maxObservedSkewMs = skewMs;
                warnings.push({
                    type: 'timestamp_inversion',
                    severity: 'warn',
                    runId: runId || undefined,
                    skewMs,
                    frameIds: [maxSeenFrame.id, frame.id],
                    expectedOrder: maxSeenFrame.order,
                    actualOrder: frame.order,
                    message: `Frame timestamp inversion of ${skewMs}ms: frame "${frame.id}" (order ${frame.order}) precedes "${maxSeenFrame.id}" (order ${maxSeenFrame.order})`,
                });
            }
            if (!maxSeenFrame || maxSeenFrame.timestamp === undefined || frame.timestamp >= maxSeenFrame.timestamp) {
                maxSeenFrame = frame;
            }
        }
    }

    // Detect sequence order gaps in frames
    const reportedMissingOrders = new Map<string, Set<number>>();
    for (const [runId, frames] of sortedFramesByRun) {
        const reported = new Set<number>();
        reportedMissingOrders.set(runId, reported);
        for (let i = 1; i < frames.length; i++) {
            const prev = frames[i - 1];
            const curr = frames[i];
            if (curr.order - prev.order > 1) {
                const missingOrders: number[] = [];
                for (let o = prev.order + 1; o < curr.order; o++) {
                    missingOrders.push(o);
                    reported.add(o);
                }
                const msg = `Sequence gap detected between order ${prev.order} and ${curr.order} (missing: ${missingOrders.join(', ')})`;
                gaps.push({
                    kind: 'sequence_gap',
                    runId: runId || undefined,
                    fromOrder: prev.order,
                    toOrder: curr.order,
                    missingOrders,
                    message: msg,
                });
                warnings.push({
                    type: 'sequence_gap',
                    severity: 'warn',
                    runId: runId || undefined,
                    expectedOrder: prev.order + 1,
                    actualOrder: curr.order,
                    frameIds: [prev.id, curr.id],
                    message: msg,
                });
            }
        }
    }

    // Detect sequence order gaps in logs not already captured by frame sequence gaps
    const logOrdersByRun = new Map<string, Set<number>>();
    for (const entry of logEntries) {
        if (entry.sequenceOrder === undefined) continue;
        const runId = runIdForLog(entry);
        const orders = logOrdersByRun.get(runId) ?? new Set<number>();
        orders.add(entry.sequenceOrder);
        logOrdersByRun.set(runId, orders);
    }
    for (const [runId, orderSet] of logOrdersByRun) {
        const distinctLogOrders = [...orderSet].sort((a, b) => a - b);
        const reported = reportedMissingOrders.get(runId) ?? new Set<number>();
        for (let i = 1; i < distinctLogOrders.length; i++) {
            const prevOrder = distinctLogOrders[i - 1];
            const currOrder = distinctLogOrders[i];
            if (currOrder - prevOrder > 1) {
                const missingOrders: number[] = [];
                for (let o = prevOrder + 1; o < currOrder; o++) {
                    if (!hasFrameForOrder(runId, o) && !reported.has(o)) {
                        missingOrders.push(o);
                        reported.add(o);
                    }
                }
                if (missingOrders.length > 0) {
                    const msg = `Log sequence gap detected between order ${prevOrder} and ${currOrder} (missing: ${missingOrders.join(', ')})`;
                    gaps.push({
                        kind: 'sequence_gap',
                        runId: runId || undefined,
                        fromOrder: prevOrder,
                        toOrder: currOrder,
                        missingOrders,
                        message: msg,
                    });
                    warnings.push({
                        type: 'sequence_gap',
                        severity: 'warn',
                        runId: runId || undefined,
                        expectedOrder: prevOrder + 1,
                        actualOrder: currOrder,
                        message: msg,
                    });
                }
            }
        }
    }

    // Flag frames with no correlated logs
    if (sortedFrames.length > 0 && logEntries.length > 0) {
        for (const frame of sortedFrames) {
            const correlated = sequenceToLogs.get(frame.id);
            if (!correlated || correlated.length === 0) {
                gaps.push({
                    kind: 'unmatched_frame',
                    runId: runIdForFrame(frame) || undefined,
                    frameId: frame.id,
                    fromOrder: frame.order,
                    message: `Sequence frame "${frame.id}" (order ${frame.order}) has no correlated log entries`,
                });
            }
        }
    }

    if (config.onWarning) {
        for (const warning of warnings) {
            config.onWarning(warning);
        }
    }

    return {
        logEntries: logMap,
        sequenceFrames: sequenceMap,
        logToSequence,
        sequenceToLogs,
        orderedLogIds,
        orderedSequenceIds,
        orderedLogIdsByRun,
        orderedSequenceIdsByRun,
        warnings,
        gaps,
        maxObservedSkewMs,
    };
}

/**
 * Gets the sequence frame correlated to a log entry.
 */
export function getCorrelatedFrame(index: TimelineIndex, logEntryId: string): SequenceFrame | null {
    const frameId = index.logToSequence.get(logEntryId);
    if (!frameId) return null;
    return index.sequenceFrames.get(frameId) || null;
}

/**
 * Gets the log entries correlated to a sequence frame.
 */
export function getCorrelatedLogs(index: TimelineIndex, frameId: string): LogEntry[] {
    const logIds = index.sequenceToLogs.get(frameId) || [];
    return logIds.map(id => index.logEntries.get(id)).filter(Boolean) as LogEntry[];
}

/**
 * Finds the log index for a given timestamp (nearest neighbor).
 * Scans orderedLogIds directly so clock-skewed timelines remain accurate.
 */
export function findLogByTimestamp(index: TimelineIndex, timestamp: number): LogEntry | null {
    if (index.orderedLogIds.length === 0) return null;

    let best: LogEntry | null = null;
    let bestDiff = Infinity;

    for (const id of index.orderedLogIds) {
        const entry = index.logEntries.get(id);
        if (!entry) continue;
        const diff = Math.abs(entry.timestamp - timestamp);
        if (diff < bestDiff) {
            bestDiff = diff;
            best = entry;
            if (diff === 0) break;
        }
    }

    return best;
}

/**
 * Finds the sequence frame for a given order.
 */
export function findFrameByOrder(index: TimelineIndex, order: number, runId?: string): SequenceFrame | null {
    if (runId !== undefined) {
        for (const frameId of index.orderedSequenceIdsByRun.get(runId) ?? []) {
            const frame = index.sequenceFrames.get(frameId);
            if (frame?.order === order) return frame;
        }
    }
    for (const frame of index.sequenceFrames.values()) {
        if (frame.order === order && (runId === undefined || !frame.runId || frame.runId === runId)) return frame;
    }
    return null;
}

/**
 * Gets the next/previous log entry in timeline order.
 */
export function getAdjacentLog(
    index: TimelineIndex,
    logEntryId: string,
    direction: 'next' | 'prev'
): LogEntry | null {
    const idx = index.orderedLogIds.indexOf(logEntryId);
    if (idx === -1) return null;

    const newIdx = direction === 'next' ? idx + 1 : idx - 1;
    if (newIdx < 0 || newIdx >= index.orderedLogIds.length) return null;

    return index.logEntries.get(index.orderedLogIds[newIdx]) || null;
}

/**
 * Gets the next/previous sequence frame in order.
 */
export function getAdjacentFrame(
    index: TimelineIndex,
    frameId: string,
    direction: 'next' | 'prev'
): SequenceFrame | null {
    const idx = index.orderedSequenceIds.indexOf(frameId);
    if (idx === -1) return null;

    const newIdx = direction === 'next' ? idx + 1 : idx - 1;
    if (newIdx < 0 || newIdx >= index.orderedSequenceIds.length) return null;

    return index.sequenceFrames.get(index.orderedSequenceIds[newIdx]) || null;
}

/**
 * Checks if a log-sequence mapping is ambiguous (multiple logs mapped to same frame or vice versa).
 */
export function isMappingAmbiguous(index: TimelineIndex, logEntryId: string): boolean {
    const frameId = index.logToSequence.get(logEntryId);
    if (!frameId) return false;
    
    const logCount = index.sequenceToLogs.get(frameId)?.length || 0;
    return logCount > 1;
}

/**
 * Checks if a sequence frame has ambiguous log mappings.
 */
export function isFrameMappingAmbiguous(index: TimelineIndex, frameId: string): boolean {
    const logCount = index.sequenceToLogs.get(frameId)?.length || 0;
    return logCount > 1;
}

/**
 * Builds mock timeline data for testing/development.
 */
export function buildMockTimelineIndex(runId: string): TimelineIndex {
    const baseTime = Date.now() - 3600000; // 1 hour ago

    // Mock log entries
    const logs: LogEntry[] = [
        { id: `${runId}-log-1`, timestamp: baseTime + 0, level: 'info', message: 'Run started', runId },
        { id: `${runId}-log-2`, timestamp: baseTime + 100, level: 'debug', message: 'Invoking token.transfer', runId, stepId: `${runId}-step-1` },
        { id: `${runId}-log-3`, timestamp: baseTime + 150, level: 'debug', message: 'Auth check passed', runId, stepId: `${runId}-step-2` },
        { id: `${runId}-log-4`, timestamp: baseTime + 200, level: 'debug', message: 'Reading balance', runId, stepId: `${runId}-step-3` },
        { id: `${runId}-log-5`, timestamp: baseTime + 250, level: 'debug', message: 'Writing balance', runId, stepId: `${runId}-step-4` },
        { id: `${runId}-log-6`, timestamp: baseTime + 300, level: 'info', message: 'Transfer completed', runId, stepId: `${runId}-step-5` },
        { id: `${runId}-log-7`, timestamp: baseTime + 350, level: 'info', message: 'Run completed', runId },
    ];

    // Mock sequence frames
    const frames: SequenceFrame[] = [
        { id: `${runId}-step-1`, order: 1, caller: 'Invoker', callee: 'token', method: 'transfer', status: 'ok', durationMs: 12, timestamp: baseTime + 100, runId },
        { id: `${runId}-step-2`, order: 2, caller: 'token', callee: 'auth', method: 'require_auth', status: 'ok', durationMs: 8, timestamp: baseTime + 150, runId },
        { id: `${runId}-step-3`, order: 3, caller: 'token', callee: 'ledger', method: 'get_balance', status: 'ok', durationMs: 15, timestamp: baseTime + 200, runId },
        { id: `${runId}-step-4`, order: 4, caller: 'token', callee: 'ledger', method: 'set_balance', status: 'ok', durationMs: 20, timestamp: baseTime + 250, runId },
        { id: `${runId}-step-5`, order: 5, caller: 'token', callee: 'events', method: 'publish', status: 'ok', durationMs: 10, timestamp: baseTime + 300, runId },
    ];

    return buildTimelineIndex(logs, frames);
}