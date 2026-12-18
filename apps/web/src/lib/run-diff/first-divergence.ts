/**
 * Deterministic trace alignment for run diffs (#2287).
 *
 * Two runs are compared event-by-event in recorded order. An event matches
 * when its anchor (instruction / event / phase id) and its payload are equal,
 * where payloads are compared through a key-sorted JSON form so that object
 * key order never produces a false divergence. The first mismatch is the
 * first-cause candidate; its confidence is a simple heuristic, documented on
 * `scoreDivergence`.
 */

export interface TraceEvent {
  /** Semantic anchor: instruction, event or phase identifier. */
  anchor: string;
  /** Arbitrary payload (args, state, result). Compared structurally. */
  payload?: unknown;
}

export type DivergenceKind =
  /** Both traces have an event here, but anchor or payload differs. */
  | 'mismatch'
  /** The base trace ended before the candidate did. */
  | 'base-ended'
  /** The candidate trace ended before the base did. */
  | 'candidate-ended';

export interface FirstDivergence {
  kind: DivergenceKind;
  /** Index of the first differing event (in both traces). */
  index: number;
  /** Count of events that matched before the divergence. */
  matchedPrefix: number;
  /** Heuristic confidence in [0, 1] that this event is the first cause. */
  confidence: number;
}

/** Stable JSON: object keys sorted recursively, so key order is ignored. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

export function eventsEqual(a: TraceEvent, b: TraceEvent): boolean {
  return a.anchor === b.anchor && stableStringify(a.payload) === stableStringify(b.payload);
}

/**
 * Heuristic confidence that the divergence point is the root cause.
 *  - A payload/anchor mismatch on an otherwise-aligned prefix is the strongest
 *    signal (0.5 base), a trace that simply ends is weaker (0.25 base).
 *  - The longer the matched prefix relative to the trace, the more the
 *    divergence stands out from background noise (up to +0.5).
 */
export function scoreDivergence(kind: DivergenceKind, matchedPrefix: number, totalEvents: number): number {
  const base = kind === 'mismatch' ? 0.5 : 0.25;
  const prefixRatio = totalEvents === 0 ? 0 : matchedPrefix / totalEvents;
  const score = base + prefixRatio * 0.5;
  return Math.round(Math.min(1, Math.max(0, score)) * 100) / 100;
}

/**
 * Returns the first point where `candidate` departs from `base`, or `null`
 * when the two traces are identical.
 *
 * Throws {@link MissingTraceError} instead of a raw `TypeError` when either
 * trace is nullish (#2550): callers comparing artifacts may hand us a side
 * whose artifact was deleted, and a typed error with remediation is what the
 * run-diff endpoint turns into an actionable response.
 */
export function findFirstDivergence(
  base: readonly TraceEvent[],
  candidate: readonly TraceEvent[],
): FirstDivergence | null {
  // Guard before touching `.length`: a nullish trace means the artifact
  // content never arrived, which is an expected (not exceptional) state.
  if (base == null || candidate == null) {
    const missingSides: ('base' | 'candidate')[] = [];
    if (base == null) missingSides.push('base');
    if (candidate == null) missingSides.push('candidate');
    throw missingTraceError(missingSides);
  }

  const shared = Math.min(base.length, candidate.length);
  let matchedPrefix = 0;

  for (let index = 0; index < shared; index += 1) {
    if (!eventsEqual(base[index], candidate[index])) {
      return {
        kind: 'mismatch',
        index,
        matchedPrefix,
        confidence: scoreDivergence('mismatch', matchedPrefix, shared),
      };
    }
    matchedPrefix += 1;
  }

  if (base.length === candidate.length) return null;

  const kind: DivergenceKind = base.length < candidate.length ? 'base-ended' : 'candidate-ended';
  return {
    kind,
    index: shared,
    matchedPrefix,
    confidence: scoreDivergence(kind, matchedPrefix, shared),
  };
}

// ---------------------------------------------------------------------------
// Artifact-aware comparison (#2550): run diffs must degrade gracefully when
// one (or both) of the compared trace artifacts has been deleted, purged by
// retention, or is otherwise unreadable. The comparison entry point used to
// crash with a raw `TypeError` on a nullish trace; it now reports structured,
// actionable errors and still yields everything that is knowable about the
// surviving side ("partial comparison").
// ---------------------------------------------------------------------------

/** Whether the content behind a trace artifact can actually be used. */
export type ArtifactAvailability =
  /** Events were loaded and are ready to compare. */
  | 'available'
  /** The artifact is known to be gone (deleted, expired, never produced). */
  | 'missing'
  /** The artifact exists (or is expected) but its content could not be read. */
  | 'unreadable';

/** Which side of the diff an artifact belongs to. */
export type DiffSide = 'base' | 'candidate';

/**
 * One side of a run diff after artifact resolution. `events` being null or
 * undefined means "content not there" regardless of `availability`, so a
 * half-populated artifact can never be mistaken for an empty trace.
 */
export interface TraceArtifact {
  side: DiffSide;
  artifactId?: string;
  availability: ArtifactAvailability;
  /** `null`/`undefined` ⇒ the artifact content is not present. */
  events?: readonly TraceEvent[] | null;
  /** Structured reason token (e.g. `loader-rejected:ENOENT`) for diagnostics. */
  reason?: string;
  /** True when the stored trace was cut short (retention/truncation). */
  truncated?: boolean;
}

/**
 * A structured, safe-to-display failure from the run diff. `message` is a
 * human-useful sentence that never embeds raw loader output (paths, stack
 * traces, storage internals); those live only in `TraceArtifact.reason`.
 */
export interface StructuredDiffError {
  code: 'ARTIFACT_MISSING' | 'ARTIFACT_UNREADABLE' | 'ARTIFACTS_UNAVAILABLE' | 'PARTIAL_COMPARISON';
  message: string;
  side: DiffSide | 'both';
  artifactId?: string;
  /** Concrete next steps the operator can take to fix the comparison. */
  remediation: string[];
}

/**
 * Typed replacement for the raw `TypeError` that a nullish trace used to
 * produce. Carries the same `code`/`remediation` shape as
 * {@link StructuredDiffError} so route handlers can render it directly.
 */
export class MissingTraceError extends Error {
  readonly code: StructuredDiffError['code'];
  readonly remediation: string[];

  constructor(message: string, code: StructuredDiffError['code'], remediation: string[]) {
    super(message);
    // Keeps `instanceof` and stack frames readable across transpilation.
    this.name = 'MissingTraceError';
    this.code = code;
    this.remediation = remediation;
  }
}

/**
 * What survives on one side of a partial (or fully available) comparison.
 * `truncated` tells callers the result is degraded-but-usable.
 */
export interface AvailableArtifactSummary {
  side: DiffSide;
  eventCount: number;
  truncated: boolean;
}

/**
 * Result of {@link compareArtifacts}. Discriminated on `status`:
 *  - `compared`    — both sides readable; `divergence` is `null` iff identical.
 *  - `partial`     — exactly one side readable; `divergence` is always `null`
 *                    (there is nothing to diff against) but `available`
 *                    reports everything knowable about the surviving side.
 *  - `unavailable` — neither side readable; `errors` has one structured error
 *                    per side.
 */
export type ArtifactCompareOutcome =
  | { status: 'compared'; divergence: FirstDivergence | null; available: AvailableArtifactSummary[] }
  | {
      status: 'partial';
      error: StructuredDiffError;
      available: AvailableArtifactSummary;
      divergence: null;
    }
  | { status: 'unavailable'; errors: StructuredDiffError[]; divergence: null };

/**
 * Concrete next steps for a failed comparison. Kept deliberately actionable:
 * regenerate, pick another run, or restore from backup — never a raw error
 * string that only a storage engineer can parse.
 */
function remediationSteps(side: DiffSide | 'both', availability: ArtifactAvailability, artifactId?: string): string[] {
  const where = side === 'both' ? 'missing trace artifacts' : `the ${side} trace artifact`;
  const regenerate = artifactId
    ? `Re-run the campaign to regenerate artifact ${artifactId}`
    : `Re-run the campaign to regenerate ${where}`;
  const steps = [
    regenerate,
    'Choose a different run in the comparison picker',
    'Restore the artifact from the retention backup before comparing',
  ];
  // Unreadable-but-present artifacts are often a transient storage problem,
  // so an extra check-the-storage step is worth surfacing.
  if (availability === 'unreadable') steps.push('Verify the artifact storage is reachable and readable');
  return steps;
}

/** Safe, human-useful message; never interpolates loader output or paths. */
function artifactMessage(side: DiffSide | 'both', availability: ArtifactAvailability): string {
  const who = side === 'both' ? 'The trace artifacts' : `The ${side} trace artifact`;
  if (availability === 'unreadable') return `${who} could not be read, so the run diff is degraded.`;
  return `${who} ${side === 'both' ? 'are' : 'is'} unavailable, so the run diff cannot be computed.`;
}

/**
 * Builds the structured error for one unusable side. Malformed artifacts
 * (missing `side`, wrong types) fall back to the caller-provided position so
 * the error always names a valid side.
 */
function errorForSide(
  artifact: TraceArtifact | null | undefined,
  position: DiffSide,
  availability: ArtifactAvailability,
): StructuredDiffError {
  const side: DiffSide = artifact && (artifact.side === 'base' || artifact.side === 'candidate') ? artifact.side : position;
  const code = availability === 'unreadable' ? 'ARTIFACT_UNREADABLE' : 'ARTIFACT_MISSING';
  const artifactId = artifact && typeof artifact.artifactId === 'string' ? artifact.artifactId : undefined;
  return {
    code,
    message: artifactMessage(side, availability),
    side,
    ...(artifactId !== undefined ? { artifactId } : {}),
    remediation: remediationSteps(side, availability, artifactId),
  };
}

/**
 * Classifies one side as usable (with events) or unusable (with a structured
 * error). Never throws: nullish/malformed artifacts and nullish event arrays
 * all resolve to an error instead of a crash.
 */
function assessSide(
  artifact: TraceArtifact | null | undefined,
  position: DiffSide,
): { usable: true; summary: AvailableArtifactSummary; events: readonly TraceEvent[] } | { usable: false; error: StructuredDiffError } {
  if (artifact == null || typeof artifact !== 'object') {
    // Position tells us which side vanished even when the artifact object
    // itself is gone (e.g. the API returned nothing).
    return { usable: false, error: errorForSide(null, position, 'missing') };
  }

  const side: DiffSide = artifact.side === 'base' || artifact.side === 'candidate' ? artifact.side : position;

  if (artifact.availability === 'missing') {
    return { usable: false, error: errorForSide(artifact, side, 'missing') };
  }
  if (artifact.availability === 'unreadable') {
    return { usable: false, error: errorForSide(artifact, side, 'unreadable') };
  }

  // Marked available: verify the content actually made it into the object.
  // (`reason` stays in diagnostics-land; the public message is composed from
  // fixed vocabulary only, so raw loader output can never leak into it.)
  const events = artifact.events;
  if (events == null) {
    return { usable: false, error: errorForSide(artifact, side, 'missing') };
  }
  if (!Array.isArray(events)) {
    // A non-array "events" is a malformed read, not an empty trace.
    return { usable: false, error: errorForSide(artifact, side, 'unreadable') };
  }

  return {
    usable: true,
    summary: { side, eventCount: events.length, truncated: artifact.truncated === true },
    events,
  };
}

/**
 * Compares two resolved trace artifacts, degrading gracefully (#2550).
 *
 * Guarantees:
 *  - never throws, for any input — nullish, malformed, empty, or duplicated
 *    sides all resolve to a structured outcome;
 *  - exactly one readable side yields `partial` with everything knowable
 *    about that side (`eventCount`, `truncated`) instead of a crash;
 *  - `truncated: true` on a readable side still compares the common prefix
 *    that was stored, with `available[].truncated` flagging the result as
 *    degraded-but-usable.
 */
export function compareArtifacts(base: TraceArtifact, candidate: TraceArtifact): ArtifactCompareOutcome {
  try {
    const baseSide = assessSide(base, 'base');
    const candidateSide = assessSide(candidate, 'candidate');

    // Nested single-condition checks (not conjunctions) so TypeScript's
    // control-flow analysis can narrow each side to its usable/unusable
    // variant at every access below.
    if (baseSide.usable) {
      if (candidateSide.usable) {
        let divergence: FirstDivergence | null;
        try {
          divergence = findFirstDivergence(baseSide.events, candidateSide.events);
        } catch {
          // Element-level corruption (null events inside an array) can still
          // make alignment throw; report it as an unavailable comparison
          // rather than leaking the exception to the route.
          return {
            status: 'unavailable',
            divergence: null,
            errors: [bothSidesUnavailableError('The stored trace data on both sides is malformed, so the run diff cannot be computed.')],
          };
        }
        return { status: 'compared', divergence, available: [baseSide.summary, candidateSide.summary] };
      }
      // Partial comparison (#2550): no cross-side divergence is possible, but
      // the caller learns everything knowable about the surviving side.
      return { status: 'partial', divergence: null, error: candidateSide.error, available: baseSide.summary };
    }

    if (candidateSide.usable) {
      return { status: 'partial', divergence: null, error: baseSide.error, available: candidateSide.summary };
    }

    // Neither side usable: one structured error per side.
    return { status: 'unavailable', divergence: null, errors: [baseSide.error, candidateSide.error] };
  } catch {
    // Belt-and-braces: `compareArtifacts` must never throw, even for exotic
    // inputs (throwing getters, proxies). Degrade to a structured error.
    return {
      status: 'unavailable',
      divergence: null,
      errors: [bothSidesUnavailableError('The trace artifacts could not be inspected, so the run diff cannot be computed.')],
    };
  }
}

/** Shared structured error for outcomes where neither side could be used. */
function bothSidesUnavailableError(message: string): StructuredDiffError {
  return {
    code: 'ARTIFACTS_UNAVAILABLE',
    message,
    side: 'both',
    remediation: [
      'Re-run the campaign to regenerate the trace artifacts',
      'Choose a different run in the comparison picker',
      'Restore the artifacts from the retention backup before comparing',
    ],
  };
}

/** Stable reason token for a loader rejection, without leaking free text. */
function loaderRejectionReason(error: unknown): string {
  if (error == null) return 'loader-rejected:unknown';
  const code =
    typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
  const message = error instanceof Error ? error.message : '';
  // ENOENT-style failures mean the artifact file itself is gone, which is a
  // "missing" (expected, fixable-by-regeneration) state, not a corrupt read.
  const notFound = code === 'ENOENT' || code === 'ENOTFOUND' || /no such file|not found|does not exist/i.test(message);
  if (notFound) return 'loader-rejected:ENOENT';
  return `loader-rejected:${code ?? (error instanceof Error ? error.name : 'unknown')}`;
}

/**
 * Resolves a trace artifact through an async loader, converting failures
 * into availability instead of propagating them (#2550):
 *
 *  - loader resolves with events → `available`;
 *  - loader resolves with `null`/`undefined` → `missing` (content not there);
 *  - loader rejects with ENOENT-style error → `missing` (artifact deleted);
 *  - loader rejects otherwise → `unreadable`.
 *
 * The rejection's raw text is preserved only in the structured `reason`
 * token, never in user-facing messages.
 */
export async function loadTraceArtifact(
  side: DiffSide,
  artifactId: string | undefined,
  load: () => Promise<readonly TraceEvent[] | null | undefined>,
): Promise<TraceArtifact> {
  try {
    const events = await load();
    if (events == null) {
      return { side, ...(artifactId !== undefined ? { artifactId } : {}), availability: 'missing', reason: 'loader-returned-no-events' };
    }
    if (!Array.isArray(events)) {
      return { side, ...(artifactId !== undefined ? { artifactId } : {}), availability: 'unreadable', reason: 'loader-returned-non-array' };
    }
    return { side, ...(artifactId !== undefined ? { artifactId } : {}), availability: 'available', events };
  } catch (error) {
    const reason = loaderRejectionReason(error);
    const availability: ArtifactAvailability = reason === 'loader-rejected:ENOENT' ? 'missing' : 'unreadable';
    return { side, ...(artifactId !== undefined ? { artifactId } : {}), availability, reason };
  }
}

/** Shared constructor for the typed error thrown by {@link findFirstDivergence}. */
function missingTraceError(sides: DiffSide[]): MissingTraceError {
  const side: DiffSide | 'both' = sides.length === 2 ? 'both' : sides[0];
  const availability: ArtifactAvailability = 'missing';
  return new MissingTraceError(
    artifactMessage(side, availability),
    side === 'both' ? 'ARTIFACTS_UNAVAILABLE' : 'ARTIFACT_MISSING',
    remediationSteps(side, availability),
  );
}
