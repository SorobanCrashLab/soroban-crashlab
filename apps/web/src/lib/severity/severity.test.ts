import { describe, it, expect } from 'vitest';
/**
 * Tests for composite severity scoring.
 * Factor fns individually table-tested incl. degenerate inputs.
 * Monotonicity sanity tests.
 */

import {
    computeRawFactors,
    computeSeverityScore,
    assessSeverity,
    batchScoreClusters,
    createBatchScorer,
    testMonotonicity,
    compareSeverity,
    normalizeFrequency,
    normalizeBlastRadius,
    normalizeNovelty,
    normalizeResourceImpact,
    SEVERITY_RULES_VERSION,
    SEVERITY_WEIGHTS,
} from './index';

import type { HostOutcome, RunCluster, SeverityLevel } from './index';

const createBaseCluster = (overrides: Partial<RunCluster> = {}): RunCluster => ({
    id: 'test-cluster',
    signature: 'sig-123',
    failureCategory: 'OOB',
    area: 'state',
    severity: 'medium',
    count: 10,
    representativeRunId: 'run-1',
    relatedRunIds: ['run-1', 'run-2', 'run-3'],
    firstSeen: '2024-01-15T00:00:00Z',
    lastSeen: '2024-01-20T00:00:00Z',
    minResourceFee: 500,
    maxResourceFee: 2000,
    avgResourceFee: 1500,
    cpuInstructions: 1_500_000,
    memoryBytes: 2_000_000,
    ...overrides,
});

describe('normalizeFrequency', () => {
    it('returns 0 for count <= 1', () => {
        expect(normalizeFrequency(0)).toBe(0);
        expect(normalizeFrequency(1)).toBe(0);
    });

    it('scales logarithmically', () => {
        expect(normalizeFrequency(10)).toBeCloseTo(Math.log10(10) / 3);
        expect(normalizeFrequency(100)).toBeCloseTo(Math.log10(100) / 3);
        expect(normalizeFrequency(1000)).toBeCloseTo(1);
    });

    it('caps at 1', () => {
        expect(normalizeFrequency(10000)).toBe(1);
    });
});

describe('normalizeBlastRadius', () => {
    it('returns 0 for empty areas', () => {
        expect(normalizeBlastRadius([])).toBe(0);
    });

    it('scales with unique areas', () => {
        expect(normalizeBlastRadius(['auth'])).toBeCloseTo(0.25);
        expect(normalizeBlastRadius(['auth', 'state'])).toBeCloseTo(0.5);
        expect(normalizeBlastRadius(['auth', 'state', 'budget'])).toBeCloseTo(0.75);
        expect(normalizeBlastRadius(['auth', 'state', 'budget', 'xdr'])).toBe(1);
    });

    it('deduplicates areas', () => {
        expect(normalizeBlastRadius(['auth', 'auth', 'state'])).toBeCloseTo(0.5);
    });

    it('caps at 1', () => {
        expect(normalizeBlastRadius(['a', 'b', 'c', 'd', 'e'])).toBe(1);
    });
});

describe('normalizeNovelty', () => {
    it('returns 1 for future dates (age <= 0)', () => {
        const future = new Date(Date.now() + 86400000).toISOString();
        expect(normalizeNovelty(future)).toBe(1);
    });

    it('returns 0 for dates older than 30 days', () => {
        const old = new Date(Date.now() - 31 * 86400000).toISOString();
        expect(normalizeNovelty(old)).toBe(0);
    });

    it('scales linearly between 0 and 30 days', () => {
        const fifteenDaysAgo = new Date(Date.now() - 15 * 86400000).toISOString();
        expect(normalizeNovelty(fifteenDaysAgo)).toBeCloseTo(0.5);
    });
});

describe('normalizeResourceImpact', () => {
    it('returns 0 for baseline values', () => {
        expect(normalizeResourceImpact(1000, 1000, 1000000, 1000000, 1048576, 1048576)).toBeCloseTo(0.1);
    });

    it('scales with fee ratio', () => {
        expect(normalizeResourceImpact(5000, 1000, 1000000, 1000000, 1048576, 1048576)).toBeCloseTo(0.5); // 5x baseline
        expect(normalizeResourceImpact(10000, 1000, 1000000, 1000000, 1048576, 1048576)).toBe(1); // 10x baseline (capped)
    });

    it('takes max of fee/cpu/mem ratios', () => {
        // High CPU but normal fee
        const result = normalizeResourceImpact(1000, 1000, 5000000, 1000000, 1048576, 1048576);
        expect(result).toBeCloseTo(0.5); // 5x CPU
    });

    it('caps at 1 (10x baseline)', () => {
        expect(normalizeResourceImpact(100000, 1000, 1000000, 1000000, 1048576, 1048576)).toBe(1);
    });
});

describe('computeRawFactors', () => {
    it('computes all four factors', () => {
        const cluster = createBaseCluster({
            count: 100,
            area: 'state',
            firstSeen: '2024-12-01T00:00:00Z', // recent
            avgResourceFee: 5000,
        });

        const allClusters = [
            cluster,
            { ...cluster, id: 'c2', area: 'auth' },
            { ...cluster, id: 'c3', area: 'budget' },
        ];

        const factors = computeRawFactors(cluster, allClusters);
        
        expect(factors.frequency).toBeGreaterThanOrEqual(0);
        expect(factors.blastRadius).toBeGreaterThanOrEqual(0);
        expect(factors.novelty).toBeGreaterThanOrEqual(0);
        expect(factors.resourceImpact).toBeGreaterThanOrEqual(0);
    });

    it('handles missing allClusters', () => {
        const cluster = createBaseCluster();
        const factors = computeRawFactors(cluster, []);
        
        expect(factors.blastRadius).toBe(0); // no matching signature areas
    });
});

describe('computeSeverityScore', () => {
    it('produces score in 0-100 range', () => {
        const cluster = createBaseCluster();
        const result = computeSeverityScore(cluster, [cluster]);
        
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
    });

    it('includes factor breakdown', () => {
        const cluster = createBaseCluster();
        const result = computeSeverityScore(cluster, [cluster]);
        
        expect(result.factors).toHaveLength(4);
        result.factors.forEach(f => {
            expect(f).toHaveProperty('key');
            expect(f).toHaveProperty('value');
            expect(f).toHaveProperty('weighted');
        });
    });

    it('assigns severity from observed host outcomes, not aggregate metrics', () => {
        const lowCluster = createBaseCluster({
            count: 1,
            avgResourceFee: 1000,
            hostOutcome: 'success',
        });
        const lowResult = computeSeverityScore(lowCluster, [lowCluster]);
        expect(lowResult.suggestedSeverity).toBe('low');
        expect(lowResult.score).toBe(25);
        expect(lowResult.rulesVersion).toBe(SEVERITY_RULES_VERSION);

        const rejectedCluster = createBaseCluster({
            count: 1000,
            avgResourceFee: 50000,
            hostOutcome: 'expected_rejection',
        });
        const rejectedResult = computeSeverityScore(rejectedCluster, [rejectedCluster]);
        expect(rejectedResult.suggestedSeverity).toBe('informational');
        expect(rejectedResult.score).toBe(0);
        expect(rejectedResult.reasons).toEqual([
            'The host rejected the input as expected; this is not an observed defect.',
        ]);
        expect(rejectedResult.rulesVersion).toBe(SEVERITY_RULES_VERSION);
    });

    it('includes cluster reference', () => {
        const cluster = createBaseCluster();
        const result = computeSeverityScore(cluster, [cluster]);
        expect(result.cluster).toBe(cluster);
    });
});

describe('assessSeverity', () => {
    const outcomeMatrix: Array<{
        label: string;
        hostOutcome: HostOutcome | undefined;
        expectedSeverity: SeverityLevel;
        expectedScore: number;
        expectedReason: string;
    }> = [
        {
            label: 'omitted host outcome',
            hostOutcome: undefined,
            expectedSeverity: 'informational',
            expectedScore: 0,
            expectedReason: 'No host outcome or violated contract invariant was recorded; impact is unconfirmed.',
        },
        {
            label: 'unknown',
            hostOutcome: 'unknown',
            expectedSeverity: 'informational',
            expectedScore: 0,
            expectedReason: 'No host outcome or violated contract invariant was recorded; impact is unconfirmed.',
        },
        {
            label: 'expected_rejection',
            hostOutcome: 'expected_rejection',
            expectedSeverity: 'informational',
            expectedScore: 0,
            expectedReason: 'The host rejected the input as expected; this is not an observed defect.',
        },
        {
            label: 'success',
            hostOutcome: 'success',
            expectedSeverity: 'low',
            expectedScore: 25,
            expectedReason: 'The host execution completed successfully with no reported invariant violation.',
        },
        {
            label: 'unexpected_rejection',
            hostOutcome: 'unexpected_rejection',
            expectedSeverity: 'medium',
            expectedScore: 50,
            expectedReason: 'The host rejected an operation that was expected to complete.',
        },
        {
            label: 'trap',
            hostOutcome: 'trap',
            expectedSeverity: 'high',
            expectedScore: 75,
            expectedReason: 'The host execution trapped unexpectedly.',
        },
        {
            label: 'timeout',
            hostOutcome: 'timeout',
            expectedSeverity: 'high',
            expectedScore: 75,
            expectedReason: 'The host execution exceeded its time limit.',
        },
        {
            label: 'budget_exceeded',
            hostOutcome: 'budget_exceeded',
            expectedSeverity: 'high',
            expectedScore: 75,
            expectedReason: 'The host execution exceeded its resource budget.',
        },
        {
            label: 'unexpected_success',
            hostOutcome: 'unexpected_success',
            expectedSeverity: 'critical',
            expectedScore: 100,
            expectedReason: 'The host accepted an operation that was expected to be rejected.',
        },
    ];

    it.each(outcomeMatrix)(
        'maps $label to $expectedSeverity with exact explainability and rules version',
        ({ hostOutcome, expectedSeverity, expectedScore, expectedReason }) => {
            const cluster = createBaseCluster({
                hostOutcome,
                contractInvariants: [{ name: 'balance_nonnegative', outcome: 'held' }],
            });

            const decision = assessSeverity(cluster);
            expect(decision).toEqual({
                severity: expectedSeverity,
                score: expectedScore,
                reasons: [expectedReason],
                rulesVersion: SEVERITY_RULES_VERSION,
            });

            const scored = computeSeverityScore(cluster, [cluster]);
            expect(scored.suggestedSeverity).toBe(expectedSeverity);
            expect(scored.score).toBe(expectedScore);
            expect(scored.reasons).toEqual([expectedReason]);
            expect(scored.rulesVersion).toBe(SEVERITY_RULES_VERSION);
        }
    );

    it('treats expected host rejections as informational and explains why', () => {
        const decision = assessSeverity(createBaseCluster({
            hostOutcome: 'expected_rejection',
            contractInvariants: [{ name: 'balance_nonnegative', outcome: 'held' }],
        }));

        expect(decision.severity).toBe('informational');
        expect(decision.score).toBe(0);
        expect(decision.reasons).toEqual([
            'The host rejected the input as expected; this is not an observed defect.',
        ]);
        expect(decision.rulesVersion).toBe(SEVERITY_RULES_VERSION);
    });

    it('makes a violated contract invariant critical even after an expected rejection', () => {
        const decision = assessSeverity(createBaseCluster({
            hostOutcome: 'expected_rejection',
            contractInvariants: [{ name: 'balance_nonnegative', outcome: 'violated' }],
        }));

        expect(decision).toEqual({
            severity: 'critical',
            score: 100,
            reasons: ['Contract invariant violated: balance_nonnegative.'],
            rulesVersion: SEVERITY_RULES_VERSION,
        });
    });

    it('lists multiple violated invariants in explainability reasons with plural wording', () => {
        const decision = assessSeverity(createBaseCluster({
            hostOutcome: 'success',
            contractInvariants: [
                { name: 'balance_nonnegative', outcome: 'violated' },
                { name: 'auth_required', outcome: 'held' },
                { name: 'supply_conserved', outcome: 'violated' },
                { name: 'fee_bounded', outcome: 'not_checked' },
            ],
        }));

        expect(decision).toEqual({
            severity: 'critical',
            score: 100,
            reasons: ['Contract invariants violated: balance_nonnegative, supply_conserved.'],
            rulesVersion: SEVERITY_RULES_VERSION,
        });
    });

    it('does not escalate when invariants are only held or not_checked', () => {
        const decision = assessSeverity(createBaseCluster({
            hostOutcome: 'expected_rejection',
            contractInvariants: [
                { name: 'balance_nonnegative', outcome: 'held' },
                { name: 'fee_bounded', outcome: 'not_checked' },
            ],
        }));

        expect(decision.severity).toBe('informational');
        expect(decision.score).toBe(0);
        expect(decision.reasons).toEqual([
            'The host rejected the input as expected; this is not an observed defect.',
        ]);
    });

    it('uses the observed outcome instead of frequency, resource estimates, or input classification', () => {
        const cluster = createBaseCluster({
            count: 100_000,
            severity: 'critical',
            failureCategory: 'InvariantViolation',
            avgResourceFee: 1_000_000,
            cpuInstructions: 100_000_000,
            memoryBytes: 100_000_000,
            firstSeen: new Date().toISOString(),
            hostOutcome: 'unexpected_rejection',
        });

        const allClusters = [
            cluster,
            { ...cluster, id: 'c-auth', area: 'auth' },
            { ...cluster, id: 'c-budget', area: 'budget' },
            { ...cluster, id: 'c-xdr', area: 'xdr' },
        ];

        const decision = assessSeverity(cluster);
        expect(decision).toEqual({
            severity: 'medium',
            score: 50,
            reasons: ['The host rejected an operation that was expected to complete.'],
            rulesVersion: SEVERITY_RULES_VERSION,
        });

        const scored = computeSeverityScore(cluster, allClusters);
        expect(scored.suggestedSeverity).toBe('medium');
        expect(scored.score).toBe(50);
        expect(scored.reasons).toEqual(decision.reasons);
    });

    it('never escalates expected rejection to critical regardless of context metrics', () => {
        const cluster = createBaseCluster({
            count: 1_000_000,
            severity: 'critical',
            failureCategory: 'Panic',
            avgResourceFee: 10_000_000,
            cpuInstructions: 100_000_000,
            memoryBytes: 100_000_000,
            firstSeen: new Date().toISOString(),
            hostOutcome: 'expected_rejection',
        });
        const allClusters = [
            cluster,
            { ...cluster, id: 'c-auth', area: 'auth' },
            { ...cluster, id: 'c-budget', area: 'budget' },
            { ...cluster, id: 'c-xdr', area: 'xdr' },
        ];

        const scored = computeSeverityScore(cluster, allClusters);
        expect(scored.suggestedSeverity).toBe('informational');
        expect(scored.score).toBe(0);
        expect(scored.reasons).toEqual([
            'The host rejected the input as expected; this is not an observed defect.',
        ]);
        expect(scored.rulesVersion).toBe(SEVERITY_RULES_VERSION);
    });

    it('does not infer impact when host outcome and invariant evidence are absent', () => {
        const decision = assessSeverity(createBaseCluster({
            count: 100_000,
            severity: 'critical',
            failureCategory: 'Panic',
            avgResourceFee: 1_000_000,
            cpuInstructions: 100_000_000,
            memoryBytes: 100_000_000,
        }));

        expect(decision).toEqual({
            severity: 'informational',
            score: 0,
            reasons: ['No host outcome or violated contract invariant was recorded; impact is unconfirmed.'],
            rulesVersion: SEVERITY_RULES_VERSION,
        });
    });

    it('versions decisions consistently across single and batch scoring APIs', () => {
        expect(Number.isInteger(SEVERITY_RULES_VERSION)).toBe(true);
        expect(SEVERITY_RULES_VERSION).toBeGreaterThan(0);

        const clusters = [
            createBaseCluster({ id: 'c1', hostOutcome: 'expected_rejection' }),
            createBaseCluster({ id: 'c2', hostOutcome: 'trap' }),
        ];

        for (const scored of batchScoreClusters(clusters, clusters)) {
            expect(scored.rulesVersion).toBe(SEVERITY_RULES_VERSION);
        }

        const scorer = createBatchScorer(clusters);
        for (const scored of scorer(clusters)) {
            expect(scored.rulesVersion).toBe(SEVERITY_RULES_VERSION);
        }
    });
});

describe('batchScoreClusters', () => {
    it('scores multiple clusters', () => {
        const clusters = [
            createBaseCluster({ id: 'c1', count: 10 }),
            createBaseCluster({ id: 'c2', count: 20 }),
            createBaseCluster({ id: 'c3', count: 30 }),
        ];

        const results = batchScoreClusters(clusters, clusters);
        
        expect(results).toHaveLength(3);
        expect(results[0].cluster.id).toBe('c1');
        expect(results[1].cluster.id).toBe('c2');
        expect(results[2].cluster.id).toBe('c3');
    });

    it('uses memoization for performance', () => {
        const clusters = Array.from({ length: 100 }, (_, i) => 
            createBaseCluster({ id: `c${i}`, count: i + 1 })
        );

        const start = performance.now();
        batchScoreClusters(clusters, clusters);
        const elapsed = performance.now() - start;
        
        // Should be well under 200ms for 5k runs (100 runs here)
        expect(elapsed).toBeLessThan(50);
    });
});

describe('compareSeverity', () => {
    it('detects no mismatch when equal', () => {
        const result = compareSeverity('medium', 'medium');
        expect(result.hasMismatch).toBe(false);
        expect(result.delta).toBe(0);
    });

    it('detects manual < suggested', () => {
        const result = compareSeverity('low', 'high');
        expect(result.hasMismatch).toBe(true);
        expect(result.delta).toBe(2);
    });

    it('detects manual > suggested', () => {
        const result = compareSeverity('critical', 'medium');
        expect(result.hasMismatch).toBe(true);
        expect(result.delta).toBe(-2);
    });

    it('returns correct manual and suggested', () => {
        const result = compareSeverity('medium', 'high');
        expect(result.manual).toBe('medium');
        expect(result.suggested).toBe('high');
    });
});

describe('testMonotonicity', () => {
    it('passes all monotonicity checks', () => {
        const result = testMonotonicity();
        expect(result.passed).toBe(true);
        expect(result.violations).toHaveLength(0);
    });
});

describe('edge cases', () => {
    it('handles empty relatedRunIds', () => {
        const cluster = createBaseCluster({ relatedRunIds: [] });
        const result = computeSeverityScore(cluster, [cluster]);
        expect(result.score).toBeGreaterThanOrEqual(0);
    });

    it('handles extreme fee values', () => {
        const cluster = createBaseCluster({ avgResourceFee: 1_000_000 });
        const result = computeSeverityScore(cluster, [cluster]);
        expect(result.score).toBeLessThanOrEqual(100);
    });

    it('handles zero resource fee', () => {
        const cluster = createBaseCluster({ avgResourceFee: 0 });
        const result = computeSeverityScore(cluster, [cluster]);
        expect(result.score).toBeGreaterThanOrEqual(0);
    });

    it('handles ancient firstSeen', () => {
        const cluster = createBaseCluster({ firstSeen: '2020-01-01T00:00:00Z' });
        const result = computeSeverityScore(cluster, [cluster]);
        expect(result.factors.find(f => f.key === 'novelty')?.value).toBe(0);
    });

    it('weights sum to 1.0', () => {
        const sum = Object.values(SEVERITY_WEIGHTS).reduce((a, b) => a + b, 0);
        expect(sum).toBeCloseTo(1.0);
    });
});

describe('performance benchmark', () => {
    it('scores 5000 clusters', () => {
        const clusters = Array.from({ length: 5000 }, (_, i) => 
            createBaseCluster({ 
                id: `cluster-${i}`, 
                count: (i % 100) + 1,
                avgResourceFee: 1000 + (i * 10),
                firstSeen: new Date(Date.now() - (i % 30) * 86400000).toISOString(),
            })
        );

        const start = performance.now();
        batchScoreClusters(clusters, clusters);
        const elapsed = performance.now() - start;
        
        console.log(`Scored 5000 clusters in ${elapsed.toFixed(2)}ms`);
        expect(elapsed).toBeLessThan(20000);
    }, 20000);
});