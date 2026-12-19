import { describe, expect, it } from 'vitest';
import {
  compareArtifacts,
  eventsEqual,
  findFirstDivergence,
  loadTraceArtifact,
  MissingTraceError,
  scoreDivergence,
  stableStringify,
  type StructuredDiffError,
  type TraceArtifact,
  type TraceEvent,
} from './first-divergence';

const trace: TraceEvent[] = [
  { anchor: 'phase:init', payload: { seed: 1 } },
  { anchor: 'instr:call', payload: { fn: 'transfer', args: [1, 2] } },
  { anchor: 'event:emit', payload: { topic: 'ok' } },
];

describe('stableStringify', () => {
  it('ignores object key order', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it('keeps array order significant', () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
  });
});

describe('eventsEqual', () => {
  it('treats reordered payload keys as equal', () => {
    expect(eventsEqual({ anchor: 'a', payload: { x: 1, y: 2 } }, { anchor: 'a', payload: { y: 2, x: 1 } })).toBe(true);
  });

  it('detects anchor and payload differences', () => {
    expect(eventsEqual({ anchor: 'a', payload: 1 }, { anchor: 'b', payload: 1 })).toBe(false);
    expect(eventsEqual({ anchor: 'a', payload: 1 }, { anchor: 'a', payload: 2 })).toBe(false);
  });
});

describe('findFirstDivergence', () => {
  it('returns null for identical traces', () => {
    expect(findFirstDivergence(trace, trace.map((e) => ({ ...e })))).toBeNull();
  });

  it('pinpoints the first payload mismatch and counts the matched prefix', () => {
    const candidate = trace.map((e) => ({ ...e }));
    candidate[1] = { anchor: 'instr:call', payload: { fn: 'transfer', args: [1, 3] } };
    candidate[2] = { anchor: 'event:emit', payload: { topic: 'fail' } };

    const result = findFirstDivergence(trace, candidate);
    expect(result).not.toBeNull();
    expect(result!.kind).toBe('mismatch');
    expect(result!.index).toBe(1);
    expect(result!.matchedPrefix).toBe(1);
  });

  it('reports a base trace that ends early', () => {
    const result = findFirstDivergence(trace.slice(0, 2), trace);
    expect(result).toMatchObject({ kind: 'base-ended', index: 2, matchedPrefix: 2 });
  });

  it('reports a candidate trace that ends early', () => {
    const result = findFirstDivergence(trace, trace.slice(0, 1));
    expect(result).toMatchObject({ kind: 'candidate-ended', index: 1, matchedPrefix: 1 });
  });

  it('is deterministic for repeated calls', () => {
    const candidate = [trace[0], { anchor: 'x' }, trace[2]];
    expect(findFirstDivergence(trace, candidate)).toEqual(findFirstDivergence(trace, candidate));
  });
});

describe('scoreDivergence', () => {
  it('keeps confidence within [0, 1]', () => {
    expect(scoreDivergence('mismatch', 0, 0)).toBeGreaterThanOrEqual(0);
    expect(scoreDivergence('mismatch', 100, 100)).toBeLessThanOrEqual(1);
  });

  it('scores a mismatch above a trace that merely ends', () => {
    expect(scoreDivergence('mismatch', 2, 4)).toBeGreaterThan(scoreDivergence('base-ended', 2, 4));
  });
});

// ---------------------------------------------------------------------------
// #2550 — missing artifacts must not crash the run diff; failures come back
// as structured errors with remediation, and partial comparison stays possible.
// ---------------------------------------------------------------------------

/** An artifact whose content loaded successfully. */
function availableArtifact(side: 'base' | 'candidate', events: readonly TraceEvent[], extra: Partial<TraceArtifact> = {}): TraceArtifact {
  return { side, availability: 'available', events, ...extra };
}

/** An artifact whose content is known to be gone. */
function missingArtifact(side: 'base' | 'candidate', artifactId?: string): TraceArtifact {
  return { side, availability: 'missing', ...(artifactId !== undefined ? { artifactId } : {}) };
}

describe('MissingTraceError', () => {
  it('throws a typed error (not a TypeError) for a nullish base trace', () => {
    let caught: unknown;
    try {
      findFirstDivergence(null as never, trace);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MissingTraceError);
    expect(caught).not.toBeInstanceOf(TypeError);
    const typed = caught as MissingTraceError;
    expect(typed.code).toBe('ARTIFACT_MISSING');
    expect(typed.remediation.length).toBeGreaterThan(0);
    // Remediation must be actionable next steps, not an empty placeholder.
    expect(typed.remediation.join(' ')).toMatch(/regenerate|comparison picker|retention backup/i);
  });

  it('throws a typed error for a nullish candidate trace and for both sides', () => {
    expect(() => findFirstDivergence(trace, null as never)).toThrow(MissingTraceError);
    let both: unknown;
    try {
      findFirstDivergence(null as never, undefined as never);
    } catch (error) {
      both = error;
    }
    expect((both as MissingTraceError).code).toBe('ARTIFACTS_UNAVAILABLE');
    expect((both as MissingTraceError).remediation.length).toBeGreaterThan(0);
  });
});

describe('compareArtifacts', () => {
  it('degrades to a partial comparison when the base artifact is missing', () => {
    const outcome = compareArtifacts(missingArtifact('base', 'run-1-base'), availableArtifact('candidate', trace));

    expect(outcome.status).toBe('partial');
    if (outcome.status !== 'partial') return;
    expect(outcome.divergence).toBeNull();
    expect(outcome.error.code).toBe('ARTIFACT_MISSING');
    expect(outcome.error.side).toBe('base');
    expect(outcome.error.artifactId).toBe('run-1-base');
    expect(outcome.error.message).toMatch(/base trace artifact/i);
    // Remediation must be concrete next steps.
    expect(outcome.error.remediation.length).toBeGreaterThan(0);
    expect(outcome.error.remediation.join(' ')).toMatch(/run-1-base/);
    expect(outcome.error.remediation.join(' ')).toMatch(/comparison picker/i);
    expect(outcome.error.remediation.join(' ')).toMatch(/retention backup/i);
    // Everything knowable about the surviving side is still reported.
    expect(outcome.available).toEqual({ side: 'candidate', eventCount: trace.length, truncated: false });
  });

  it('reports one structured error per side when both artifacts are missing', () => {
    const outcome = compareArtifacts(missingArtifact('base', 'a-base'), missingArtifact('candidate', 'a-cand'));

    expect(outcome.status).toBe('unavailable');
    if (outcome.status !== 'unavailable') return;
    expect(outcome.divergence).toBeNull();
    expect(outcome.errors).toHaveLength(2);
    expect(outcome.errors.map((e) => e.side)).toEqual(['base', 'candidate']);
    for (const error of outcome.errors) {
      expect(error.code).toBe('ARTIFACT_MISSING');
      expect(error.message.length).toBeGreaterThan(0);
      expect(error.remediation.length).toBeGreaterThan(0);
    }
  });

  it('never throws for an unreadable artifact and keeps raw loader text out of the message', async () => {
    const rawLoaderText = "ENOENT: no such file or directory, open '/var/data/artifacts/run-1.json'";
    const artifact = await loadTraceArtifact('base', 'run-1', async () => {
      throw new Error(rawLoaderText);
    });

    const outcome = compareArtifacts(artifact, availableArtifact('candidate', trace));

    expect(outcome.status).toBe('partial');
    if (outcome.status !== 'partial') return;
    expect(outcome.error.message).not.toContain('/var/data/artifacts');
    expect(outcome.error.message).not.toContain('ENOENT');
    expect(outcome.error.message).not.toContain('run-1.json');
    expect(outcome.error.message).not.toContain(rawLoaderText);
    expect(outcome.error.remediation.length).toBeGreaterThan(0);
  });

  it('maps a non-ENOENT loader rejection to an unreadable artifact', async () => {
    const artifact = await loadTraceArtifact('candidate', 'run-2', async () => {
      throw new Error('EACCES: permission denied, read');
    });

    expect(artifact.availability).toBe('unreadable');
    const outcome = compareArtifacts(availableArtifact('base', trace), artifact);
    expect(outcome.status).toBe('partial');
    if (outcome.status !== 'partial') return;
    expect(outcome.error.code).toBe('ARTIFACT_UNREADABLE');
    expect(outcome.error.message).not.toContain('EACCES');
    expect(outcome.error.message).not.toContain('permission denied');
  });

  it('reports a full comparison as identical when both artifacts match', () => {
    const outcome = compareArtifacts(availableArtifact('base', trace), availableArtifact('candidate', trace.map((e) => ({ ...e }))));

    expect(outcome.status).toBe('compared');
    if (outcome.status !== 'compared') return;
    expect(outcome.divergence).toBeNull();
    expect(outcome.available.map((a) => a.eventCount)).toEqual([trace.length, trace.length]);
  });

  it('reports the first divergence when both artifacts are available and differ', () => {
    const candidate = trace.map((e) => ({ ...e }));
    candidate[1] = { anchor: 'instr:call', payload: { fn: 'transfer', args: [1, 3] } };

    const outcome = compareArtifacts(availableArtifact('base', trace), availableArtifact('candidate', candidate));

    expect(outcome.status).toBe('compared');
    if (outcome.status !== 'compared') return;
    expect(outcome.divergence).not.toBeNull();
    expect(outcome.divergence).toMatchObject({ kind: 'mismatch', index: 1, matchedPrefix: 1 });
  });

  it('still yields a usable comparison when one side is truncated', () => {
    const truncated = availableArtifact('base', trace.slice(0, 2), { truncated: true });
    const outcome = compareArtifacts(truncated, availableArtifact('candidate', trace));

    // Degraded but usable: the stored common prefix is compared and the
    // truncation is surfaced so callers can flag the result.
    expect(outcome.status).toBe('compared');
    if (outcome.status !== 'compared') return;
    expect(outcome.available[0]).toEqual({ side: 'base', eventCount: 2, truncated: true });
    expect(outcome.available[1]).toEqual({ side: 'candidate', eventCount: 3, truncated: false });
    expect(outcome.divergence).toMatchObject({ kind: 'base-ended', index: 2, matchedPrefix: 2 });
  });

  it('surfaces truncation on the surviving side of a partial comparison', () => {
    const outcome = compareArtifacts(missingArtifact('base'), availableArtifact('candidate', trace, { truncated: true }));

    expect(outcome.status).toBe('partial');
    if (outcome.status !== 'partial') return;
    expect(outcome.available).toEqual({ side: 'candidate', eventCount: trace.length, truncated: true });
  });

  it('never throws, whatever malformed inputs it receives', () => {
    const malformed: [TraceArtifact, TraceArtifact][] = [
      [null as never, null as never],
      [undefined as never, undefined as never],
      [{} as never, {} as never],
      // Marked available but with no content, or with non-array content.
      [{ side: 'base', availability: 'available' } as never, availableArtifact('candidate', trace)],
      [{ side: 'candidate', availability: 'available', events: 'nope' } as never, availableArtifact('base', trace)],
      // Duplicated sides and empty traces are valid comparisons, not crashes.
      [availableArtifact('base', trace), availableArtifact('base', trace)],
      [availableArtifact('base', []), availableArtifact('candidate', [])],
      [availableArtifact('base', [null as never]), availableArtifact('candidate', trace)],
    ];

    for (const [base, candidate] of malformed) {
      expect(() => compareArtifacts(base, candidate)).not.toThrow();
      const outcome = compareArtifacts(base, candidate);
      expect(['compared', 'partial', 'unavailable']).toContain(outcome.status);
      expect(outcome.divergence === null || outcome.status === 'compared').toBe(true);
    }
  });
});

describe('loadTraceArtifact', () => {
  it('maps a rejecting ENOENT loader to a missing artifact', async () => {
    const artifact = await loadTraceArtifact('base', 'run-1', async () => {
      throw new Error("ENOENT: no such file or directory, open '/var/data/artifacts/run-1.json'");
    });

    expect(artifact.availability).toBe('missing');
    expect(artifact.side).toBe('base');
    expect(artifact.artifactId).toBe('run-1');
    expect(artifact.reason).toBe('loader-rejected:ENOENT');
    expect(artifact.events).toBeUndefined();
  });

  it('maps a null-returning loader to a missing artifact', async () => {
    const artifact = await loadTraceArtifact('candidate', 'run-2', async () => null);

    expect(artifact.availability).toBe('missing');
    expect(artifact.reason).toBe('loader-returned-no-events');
    expect(artifact.events).toBeUndefined();
  });

  it('maps a resolving loader to an available artifact', async () => {
    const artifact = await loadTraceArtifact('base', 'run-3', async () => trace);

    expect(artifact.availability).toBe('available');
    expect(artifact.events).toEqual(trace);
  });
});
