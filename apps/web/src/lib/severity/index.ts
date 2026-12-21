/**
 * Evidence-based severity decisions from host outcomes and contract invariants.
 * Pure functions for testability, no external dependencies.
 */

export interface RunCluster {
    id: string;
    signature: string;
    failureCategory: string;
    area: string;
    severity: 'low' | 'medium' | 'high' | 'critical';
    count: number;
    representativeRunId: string;
    relatedRunIds: string[];
    firstSeen: string; // ISO date
    lastSeen: string;  // ISO date
    minResourceFee: number;
    maxResourceFee: number;
    avgResourceFee: number;
    cpuInstructions: number;
    memoryBytes: number;
    hostOutcome?: HostOutcome;
    contractInvariants?: ContractInvariantEvidence[];
}

export type HostOutcome =
    | 'success'
    | 'expected_rejection'
    | 'unexpected_rejection'
    | 'unexpected_success'
    | 'trap'
    | 'budget_exceeded'
    | 'timeout'
    | 'unknown';

export interface ContractInvariantEvidence {
    name: string;
    outcome: 'held' | 'violated' | 'not_checked';
}

export type SeverityLevel = 'informational' | 'low' | 'medium' | 'high' | 'critical';

export interface ScoreFactors {
    frequency: number;       // cluster size (log-scaled)
    blastRadius: number;     // affected areas count
    novelty: number;         // recency (first-seen)
    resourceImpact: number;  // fee anomalies
}

export const SEVERITY_RULES_VERSION = 1;

export interface ScoredCluster {
    cluster: RunCluster;
    score: number;           // 0-100
    factors: {
        key: keyof ScoreFactors;
        value: number;
        weighted: number;
    }[];
    suggestedSeverity: SeverityLevel;
    reasons: string[];
    rulesVersion: number;
}

// Weight constants - sum validated at load time
export const SEVERITY_WEIGHTS = {
    frequency: 0.35,      // how many runs share this failure
    blastRadius: 0.25,    // how many product areas affected
    novelty: 0.20,        // how recently first seen
    resourceImpact: 0.20, // fee/cpu/memory anomalies
} as const;

// Validate weights sum to 1.0
const weightSum = Object.values(SEVERITY_WEIGHTS).reduce((a, b) => a + b, 0);
if (Math.abs(weightSum - 1.0) > 0.001) {
    throw new Error(`SEVERITY_WEIGHTS must sum to 1.0, got ${weightSum}`);
}

/**
 * Normalize a value to 0-1 range using log scaling for frequency.
 * Higher frequency = higher severity contribution.
 */
export function normalizeFrequency(count: number): number {
    if (count <= 1) return 0;
    // log10(count) / log10(1000) - caps at 1000 occurrences
    return Math.min(Math.log10(count) / 3, 1);
}

/**
 * Normalize blast radius - number of distinct product areas affected.
 * More areas = wider blast radius = higher severity.
 */
export function normalizeBlastRadius(areas: string[]): number {
    const uniqueAreas = new Set(areas).size;
    // 4 areas max in this system (auth, state, budget, xdr)
    return Math.min(uniqueAreas / 4, 1);
}

/**
 * Normalize novelty - recency of first occurrence.
 * Newer = higher novelty = higher severity (unknown patterns are riskier).
 */
export function normalizeNovelty(firstSeen: string, now: Date = new Date()): number {
    const first = new Date(firstSeen).getTime();
    const nowMs = now.getTime();
    const ageMs = nowMs - first;
    const ageDays = ageMs / (1000 * 60 * 60 * 24);
    
    // Novelty decays over 30 days
    if (ageDays <= 0) return 1;
    if (ageDays >= 30) return 0;
    return 1 - (ageDays / 30);
}

/**
 * Normalize resource impact - fee/cpu/memory anomalies.
 * Higher than baseline = more severe.
 */
export function normalizeResourceImpact(
    avgFee: number,
    baselineFee: number = 1000,
    cpuInstructions: number,
    baselineCpu: number = 1000000,
    memoryBytes: number,
    baselineMem: number = 1048576
): number {
    const feeRatio = baselineFee > 0 ? avgFee / baselineFee : 1;
    const cpuRatio = baselineCpu > 0 ? cpuInstructions / baselineCpu : 1;
    const memRatio = baselineMem > 0 ? memoryBytes / baselineMem : 1;
    
    // Take the maximum deviation, cap at 10x baseline
    const maxRatio = Math.max(feeRatio, cpuRatio, memRatio);
    return Math.min(maxRatio / 10, 1);
}

/**
 * Computes all raw factor values for a cluster.
 */
export function computeRawFactors(
    cluster: RunCluster,
    allClusters: RunCluster[] = [],
    now: Date = new Date()
): ScoreFactors {
    // For blast radius, we need to know all areas this signature touches
    const sameSignature = allClusters.filter(c => c.signature === cluster.signature);
    const areas = [...new Set(sameSignature.map(c => c.area))];

    return {
        frequency: normalizeFrequency(cluster.count),
        blastRadius: normalizeBlastRadius(areas),
        novelty: normalizeNovelty(cluster.firstSeen, now),
        resourceImpact: normalizeResourceImpact(
            cluster.avgResourceFee,
            1000,
            cluster.cpuInstructions,
            1000000,
            cluster.memoryBytes,
            1048576
        ),
    };
}

/**
 * Computes an evidence-based severity decision plus contextual cluster metrics.
 */
export function computeSeverityScore(
    cluster: RunCluster,
    allClusters: RunCluster[] = [],
    now: Date = new Date()
): ScoredCluster {
    const raw = computeRawFactors(cluster, allClusters, now);

    const weighted = {
        frequency: raw.frequency * SEVERITY_WEIGHTS.frequency,
        blastRadius: raw.blastRadius * SEVERITY_WEIGHTS.blastRadius,
        novelty: raw.novelty * SEVERITY_WEIGHTS.novelty,
        resourceImpact: raw.resourceImpact * SEVERITY_WEIGHTS.resourceImpact,
    };

    const decision = assessSeverity(cluster);

    const factorBreakdown = [
        { key: 'frequency' as const, value: raw.frequency, weighted: weighted.frequency },
        { key: 'blastRadius' as const, value: raw.blastRadius, weighted: weighted.blastRadius },
        { key: 'novelty' as const, value: raw.novelty, weighted: weighted.novelty },
        { key: 'resourceImpact' as const, value: raw.resourceImpact, weighted: weighted.resourceImpact },
    ];

    return {
        cluster,
        score: decision.score,
        factors: factorBreakdown,
        suggestedSeverity: decision.severity,
        reasons: decision.reasons,
        rulesVersion: decision.rulesVersion,
    };
}

export interface SeverityDecision {
    severity: SeverityLevel;
    score: number;
    reasons: string[];
    rulesVersion: number;
}

const SEVERITY_SCORE: Record<SeverityLevel, number> = {
    informational: 0,
    low: 25,
    medium: 50,
    high: 75,
    critical: 100,
};

/**
 * Assigns severity from observed host results and explicit contract invariant
 * checks. Cluster size, timestamps, resource estimates, signatures, and input
 * bytes are context only and never determine the decision.
 */
export function assessSeverity(cluster: RunCluster): SeverityDecision {
    const violatedInvariants = (cluster.contractInvariants ?? [])
        .filter(invariant => invariant.outcome === 'violated')
        .map(invariant => invariant.name);

    if (violatedInvariants.length > 0) {
        return {
            severity: 'critical',
            score: SEVERITY_SCORE.critical,
            reasons: [`Contract invariant${violatedInvariants.length === 1 ? '' : 's'} violated: ${violatedInvariants.join(', ')}.`],
            rulesVersion: SEVERITY_RULES_VERSION,
        };
    }

    let severity: SeverityLevel;
    let reason: string;
    switch (cluster.hostOutcome ?? 'unknown') {
        case 'unexpected_success':
            severity = 'critical';
            reason = 'The host accepted an operation that was expected to be rejected.';
            break;
        case 'trap':
            severity = 'high';
            reason = 'The host execution trapped unexpectedly.';
            break;
        case 'timeout':
            severity = 'high';
            reason = 'The host execution exceeded its time limit.';
            break;
        case 'budget_exceeded':
            severity = 'high';
            reason = 'The host execution exceeded its resource budget.';
            break;
        case 'unexpected_rejection':
            severity = 'medium';
            reason = 'The host rejected an operation that was expected to complete.';
            break;
        case 'expected_rejection':
            severity = 'informational';
            reason = 'The host rejected the input as expected; this is not an observed defect.';
            break;
        case 'success':
            severity = 'low';
            reason = 'The host execution completed successfully with no reported invariant violation.';
            break;
        case 'unknown':
            severity = 'informational';
            reason = 'No host outcome or violated contract invariant was recorded; impact is unconfirmed.';
            break;
    }

    return {
        severity,
        score: SEVERITY_SCORE[severity],
        reasons: [reason],
        rulesVersion: SEVERITY_RULES_VERSION,
    };
}

/**
 * Batch scores multiple clusters efficiently.
 */
export function batchScoreClusters(
    clusters: RunCluster[],
    allClusters: RunCluster[] = [],
    now: Date = new Date()
): ScoredCluster[] {
    return clusters.map(cluster => computeSeverityScore(cluster, allClusters, now));
}

/**
 * Score comparison - returns mismatch info between manual and suggested.
 */
export interface SeverityMismatch {
    hasMismatch: boolean;
    manual: SeverityLevel;
    suggested: SeverityLevel;
    delta: number; // suggested - manual (in ordinal space)
}

const severityOrder: Record<SeverityLevel, number> = {
    informational: 0,
    low: 1,
    medium: 2,
    high: 3,
    critical: 4,
};

export function compareSeverity(
    manual: SeverityLevel,
    suggested: SeverityLevel
): SeverityMismatch {
    const manualIdx = severityOrder[manual];
    const suggestedIdx = severityOrder[suggested];
    const delta = suggestedIdx - manualIdx;
    
    return {
        hasMismatch: delta !== 0,
        manual,
        suggested,
        delta,
    };
}

/**
 * Batch scoring with memoization for performance.
 * Target: 5k runs < 200ms.
 */
export function createBatchScorer(allClusters: RunCluster[], now: Date = new Date()) {
    const all = allClusters;
    const refNow = now;
    
    return function score(clusters: RunCluster[]): ScoredCluster[] {
        return clusters.map(c => computeSeverityScore(c, all, refNow));
    };
}

/**
 * Monotonicity property test helper.
 * More impactful observed host outcomes should never score lower.
 */
export function testMonotonicity(): { passed: boolean; violations: string[] } {
    const violations: string[] = [];
    
    const baseCluster: RunCluster = {
        id: 'test-1',
        signature: 'sig-1',
        failureCategory: 'OOB',
        area: 'state',
        severity: 'medium',
        count: 10,
        representativeRunId: 'run-1',
        relatedRunIds: ['run-1'],
        firstSeen: '2024-01-01T00:00:00Z',
        lastSeen: '2024-01-10T00:00:00Z',
        minResourceFee: 1000,
        maxResourceFee: 2000,
        avgResourceFee: 1500,
        cpuInstructions: 1000000,
        memoryBytes: 1048576,
    };

    const severityRank: Record<SeverityLevel, number> = {
        informational: 0,
        low: 1,
        medium: 2,
        high: 3,
        critical: 4,
    };
    const hostOutcomes: HostOutcome[] = [
        'unknown',
        'expected_rejection',
        'success',
        'unexpected_rejection',
        'trap',
        'timeout',
        'budget_exceeded',
        'unexpected_success',
    ];
    let previousRank = -1;
    for (const hostOutcome of hostOutcomes) {
        const rank = severityRank[assessSeverity({ ...baseCluster, hostOutcome }).severity];
        if (rank < previousRank) {
            violations.push(`Severity decreased for host outcome ${hostOutcome}.`);
        }
        previousRank = rank;
    }

    return { passed: violations.length === 0, violations };
}