/**
 * lib/replay/environment — fingerprint mismatch pre-flight (W5-B08, #1876).
 *
 * A replay against a different engine build, contract hash or network config
 * is not a reproduction — it is a new experiment wearing the same label. The
 * comparison is explicit: a mismatch blocks the run until the caller
 * acknowledges it, and the acknowledgement is recorded on the job.
 *
 * "Unknown" is a real state: if neither side has a stamp there is nothing to
 * compare, and inventing a mismatch would train users to click through warnings.
 */

export interface ReplayEnvironment {
  engineVersion?: string;
  contractWasmHash?: string;
  networkConfigHash?: string;
  seedSet?: string;
}

export type EnvironmentStatus = 'match' | 'mismatch' | 'unknown';

export interface EnvironmentMismatch {
  field: keyof ReplayEnvironment;
  expected: string;
  actual: string;
}

export interface EnvironmentCheck {
  status: EnvironmentStatus;
  mismatches: EnvironmentMismatch[];
  /** The caller explicitly accepted a mismatch. */
  acknowledged: boolean;
  /** True when a mismatch must be acknowledged before the run may proceed. */
  requiresAcknowledgement: boolean;
  /** Human summary for the inline warning. */
  summary: string;
}

const FIELDS: Array<keyof ReplayEnvironment> = [
  'engineVersion',
  'contractWasmHash',
  'networkConfigHash',
  'seedSet',
];

const FIELD_LABELS: Record<keyof ReplayEnvironment, string> = {
  engineVersion: 'engine version',
  contractWasmHash: 'contract WASM hash',
  networkConfigHash: 'network config',
  seedSet: 'seed set',
};

function hasAnyField(value: ReplayEnvironment | undefined): value is ReplayEnvironment {
  if (!value) return false;
  return FIELDS.some((field) => typeof value[field] === 'string' && value[field]!.trim().length > 0);
}

/**
 * Compares the environment the crash was recorded in (`expected`) with the one
 * the replay will run in (`actual`). Only fields present on both sides are
 * compared; a missing value is unknown, not a mismatch.
 */
export function compareReplayEnvironments(
  expected: ReplayEnvironment | undefined,
  actual: ReplayEnvironment | undefined,
  acknowledged = false,
): EnvironmentCheck {
  if (!hasAnyField(expected) || !hasAnyField(actual)) {
    return {
      status: 'unknown',
      mismatches: [],
      acknowledged: false,
      requiresAcknowledgement: false,
      summary: 'No environment fingerprint is recorded for this run, so no mismatch can be detected.',
    };
  }

  const mismatches: EnvironmentMismatch[] = [];
  for (const field of FIELDS) {
    const left = expected[field]?.trim();
    const right = actual[field]?.trim();
    if (!left || !right) continue;
    if (left !== right) {
      mismatches.push({ field, expected: left, actual: right });
    }
  }

  if (mismatches.length === 0) {
    return {
      status: 'match',
      mismatches: [],
      acknowledged: false,
      requiresAcknowledgement: false,
      summary: 'The replay environment matches the run that produced this crash.',
    };
  }

  const summary = `The replay environment differs from the recorded crash (${mismatches
    .map((mismatch) => FIELD_LABELS[mismatch.field])
    .join(', ')}). Results may not reproduce the original failure.`;

  return {
    status: 'mismatch',
    mismatches,
    acknowledged,
    requiresAcknowledgement: !acknowledged,
    summary,
  };
}

/** True when a job may proceed given the check and the caller's acknowledgement. */
export function mayRunReplay(check: EnvironmentCheck): boolean {
  return check.status !== 'mismatch' || check.acknowledged;
}

/** Parses a client-supplied environment object without trusting its shape. */
export function parseReplayEnvironment(value: unknown): ReplayEnvironment | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const parsed: ReplayEnvironment = {};
  for (const field of FIELDS) {
    const raw = record[field];
    if (typeof raw === 'string' && raw.trim()) parsed[field] = raw.trim().slice(0, 256);
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/* -------------------------------------------------------------------------- */
/* Host-backed replay context (HRD-087, #2547)                                */
/* -------------------------------------------------------------------------- */

/**
 * Schema version that introduced recorded replay context. Bundles written by
 * earlier engine versions carry `environment: null` and no artifact/ledger
 * reference; they cannot be re-executed faithfully and are rejected as
 * `legacy-bundle` instead of being silently reclassified.
 */
export const REPLAY_CONTEXT_SCHEMA_VERSION = 3;

/** The contract artifact a bundle was captured against. */
export interface ReplayArtifactRef {
  /** Content hash of the WASM artifact that was executed. */
  wasmHash: string;
  /** Optional contract or fixture identifier, for display only. */
  contractId?: string;
}

/** The ledger snapshot a bundle was captured against. */
export interface ReplayLedgerRef {
  /** Canonical root hash of the pre-execution ledger snapshot. */
  ledgerRoot: string;
  /** Number of ledger entries in the snapshot. */
  entryCount: number;
}

/** Everything a host needs to reproduce a bundle faithfully. */
export interface ReplayContext {
  schemaVersion: number;
  artifact: ReplayArtifactRef;
  ledger: ReplayLedgerRef;
}

export type ReplayContextErrorCode =
  | 'legacy-bundle'
  | 'context-invalid'
  | 'artifact-changed'
  | 'ledger-changed';

export type ReplayContextField =
  | 'schema'
  | 'context'
  | 'artifact.wasmHash'
  | 'ledger.ledgerRoot'
  | 'ledger.entryCount'
  | 'seed'
  | 'signature';

/**
 * Structured context failure. `expected` is what the bundle recorded, `actual`
 * is what the current host would execute against — both are filled for
 * mismatches so the caller can show a precise diff instead of "replay failed".
 */
export interface ReplayContextError {
  code: ReplayContextErrorCode;
  field?: ReplayContextField;
  expected?: string;
  actual?: string;
  message: string;
  guidance: string;
}

export type ReplayContextValidation =
  | { ok: true; context: ReplayContext }
  | { ok: false; error: ReplayContextError };

/** The current host's artifact + ledger, supplied by the replay runner. */
export type ReplayHostContext = {
  artifact: ReplayArtifactRef;
  ledger: ReplayLedgerRef;
};

export interface ReplayHostInput {
  seed: { id: number; payload: number[] };
  artifact: ReplayArtifactRef;
  ledger: ReplayLedgerRef;
}

export interface ReplayHostResult {
  /** Signature computed by actually executing the seed on the host. */
  signature: string;
  artifactHash: string;
  ledgerRoot: string;
}

/**
 * A host capable of executing a contract seed. The replay path always calls
 * `execute`; it never trusts the signature stored in the bundle.
 */
export interface ReplayHost {
  context: ReplayHostContext;
  execute(input: ReplayHostInput): ReplayHostResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function contextError(
  code: ReplayContextErrorCode,
  message: string,
  guidance: string,
  extra: Pick<ReplayContextError, 'field' | 'expected' | 'actual'> = {},
): { ok: false; error: ReplayContextError } {
  return { ok: false, error: { code, message, guidance, ...extra } };
}

/**
 * Validates that a bundle was recorded with enough context to be re-executed
 * and that the current host still matches it.
 *
 * Checks run in a fixed order so the caller always gets the most actionable
 * error: schema/legacy first (the bundle cannot be trusted at all), then shape,
 * then artifact (what code runs), then ledger (what state it runs against).
 */
export function validateReplayContext(
  bundle: unknown,
  host: ReplayHostContext,
): ReplayContextValidation {
  if (!isRecord(bundle)) {
    return contextError(
      'context-invalid',
      'The replay bundle is not an object, so its recorded context cannot be read.',
      'Re-export the bundle from a recorded run.',
      { field: 'context' },
    );
  }

  const schema = bundle.schema;
  if (typeof schema !== 'number' || schema < REPLAY_CONTEXT_SCHEMA_VERSION) {
    const recorded = typeof schema === 'number' ? `schema ${schema}` : 'an unversioned schema';
    return contextError(
      'legacy-bundle',
      `This bundle was written with ${recorded} and carries no artifact or ledger context, so it cannot be re-executed faithfully.`,
      `Re-export the bundle with schema ${REPLAY_CONTEXT_SCHEMA_VERSION} from the run that produced the crash, then replay again.`,
      { field: 'schema', expected: String(REPLAY_CONTEXT_SCHEMA_VERSION) },
    );
  }

  const context = bundle.context;
  if (!isRecord(context)) {
    return contextError(
      'context-invalid',
      'The bundle declares a current schema but is missing its recorded artifact/ledger context.',
      'Re-export the bundle; a partial bundle cannot be replayed.',
      { field: 'context' },
    );
  }

  const artifact = isRecord(context.artifact) ? context.artifact : null;
  const recordedWasmHash = nonEmptyString(artifact?.wasmHash);
  if (!artifact || !recordedWasmHash) {
    return contextError(
      'context-invalid',
      'The bundle does not record the WASM artifact hash it was captured against.',
      'Re-export the bundle after the run recorded its artifact hash.',
      { field: 'artifact.wasmHash' },
    );
  }

  const contractId = nonEmptyString(artifact.contractId);
  const parsedArtifact: ReplayArtifactRef = {
    wasmHash: recordedWasmHash,
    ...(contractId ? { contractId } : {}),
  };

  const ledger = isRecord(context.ledger) ? context.ledger : null;
  const recordedLedgerRoot = nonEmptyString(ledger?.ledgerRoot);
  const recordedEntryCount = ledger?.entryCount;
  if (
    !ledger ||
    !recordedLedgerRoot ||
    typeof recordedEntryCount !== 'number' ||
    !Number.isInteger(recordedEntryCount) ||
    recordedEntryCount < 0
  ) {
    return contextError(
      'context-invalid',
      'The bundle does not record a valid ledger snapshot reference.',
      'Re-export the bundle after the run recorded its ledger snapshot.',
      { field: 'ledger.ledgerRoot' },
    );
  }

  if (recordedWasmHash !== host.artifact.wasmHash) {
    return contextError(
      'artifact-changed',
      'The contract artifact on this host differs from the one recorded in the bundle; re-executing would run different code.',
      'Restore the recorded WASM artifact, or re-record the crash against the current artifact and replay the new bundle.',
      {
        field: 'artifact.wasmHash',
        expected: recordedWasmHash,
        actual: host.artifact.wasmHash,
      },
    );
  }

  if (recordedLedgerRoot !== host.ledger.ledgerRoot) {
    return contextError(
      'ledger-changed',
      'The ledger snapshot on this host differs from the snapshot the bundle was recorded against.',
      'Restore the recorded ledger snapshot, or re-record the crash against the current ledger.',
      {
        field: 'ledger.ledgerRoot',
        expected: recordedLedgerRoot,
        actual: host.ledger.ledgerRoot,
      },
    );
  }

  if (recordedEntryCount !== host.ledger.entryCount) {
    return contextError(
      'ledger-changed',
      'The ledger snapshot on this host has a different number of entries than the recorded snapshot.',
      'Restore the recorded ledger snapshot, or re-record the crash against the current ledger.',
      {
        field: 'ledger.entryCount',
        expected: String(recordedEntryCount),
        actual: String(host.ledger.entryCount),
      },
    );
  }

  return {
    ok: true,
    context: {
      schemaVersion: schema,
      artifact: parsedArtifact,
      ledger: { ledgerRoot: recordedLedgerRoot, entryCount: recordedEntryCount },
    },
  };
}

function readSeed(
  bundle: Record<string, unknown>,
): { ok: true; seed: { id: number; payload: number[] } } | { ok: false; error: ReplayContextError } {
  const seed = isRecord(bundle.seed) ? bundle.seed : null;
  const id = seed?.id;
  const payload = seed?.payload;
  if (
    !seed ||
    typeof id !== 'number' ||
    !Number.isFinite(id) ||
    !Array.isArray(payload) ||
    payload.length > 1_048_576 ||
    !payload.every((byte) => typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte <= 255)
  ) {
    return contextError(
      'context-invalid',
      'The bundle does not contain a valid seed to re-execute.',
      'Re-export the bundle from a recorded run.',
      { field: 'seed' },
    );
  }
  return { ok: true, seed: { id, payload: payload as number[] } };
}

function readRecordedSignature(bundle: Record<string, unknown>): string | null {
  const signature = isRecord(bundle.signature) ? bundle.signature : null;
  if (!signature) return null;
  const hash = signature.signature_hash;
  if (typeof hash === 'string' && hash.trim()) return hash.trim();
  if (typeof hash === 'number' && Number.isFinite(hash)) return String(hash);
  return null;
}

export type ReplayExecution =
  | {
      ok: true;
      /** Whether the host recomputed the signature recorded in the bundle. */
      matched: boolean;
      /** Signature recomputed by the host — never copied from the bundle. */
      signature: string;
      recordedSignature: string;
      context: ReplayContext;
    }
  | { ok: false; error: ReplayContextError };

/**
 * Re-executes a bundle on a host against its recorded artifact and ledger
 * context.
 *
 * The stored signature is only used as the comparison target: the returned
 * signature always comes from `host.execute`. A bundle whose recorded bytes
 * were edited therefore fails to match instead of being reclassified as a
 * reproduction.
 */
export function replayAgainstContext(bundle: unknown, host: ReplayHost): ReplayExecution {
  const hostContextValid =
    isRecord(host) &&
    isRecord(host.context) &&
    isRecord(host.context.artifact) &&
    isRecord(host.context.ledger);
  if (!hostContextValid) {
    return contextError(
      'context-invalid',
      'The replay host did not provide its artifact and ledger context.',
      'Configure the host runner with the artifact hash and ledger snapshot it will execute against.',
      { field: 'context' },
    );
  }

  const validation = validateReplayContext(bundle, host.context);
  if (!validation.ok) return validation;

  const record = bundle as Record<string, unknown>;
  const recordedSignature = readRecordedSignature(record);
  if (!recordedSignature) {
    return contextError(
      'context-invalid',
      'The bundle does not record a signature to compare the re-execution against.',
      'Re-export the bundle from the run that produced the crash.',
      { field: 'signature' },
    );
  }

  const parsedSeed = readSeed(record);
  if (!parsedSeed.ok) return parsedSeed;

  const execution = host.execute({
    seed: parsedSeed.seed,
    artifact: validation.context.artifact,
    ledger: validation.context.ledger,
  });

  if (execution.artifactHash !== validation.context.artifact.wasmHash) {
    return contextError(
      'artifact-changed',
      'The host executed a different contract artifact than the bundle records.',
      'Restore the recorded WASM artifact, or re-record the crash against the current artifact and replay the new bundle.',
      {
        field: 'artifact.wasmHash',
        expected: validation.context.artifact.wasmHash,
        actual: execution.artifactHash,
      },
    );
  }

  if (execution.ledgerRoot !== validation.context.ledger.ledgerRoot) {
    return contextError(
      'ledger-changed',
      'The host executed against a different ledger snapshot than the bundle records.',
      'Restore the recorded ledger snapshot, or re-record the crash against the current ledger.',
      {
        field: 'ledger.ledgerRoot',
        expected: validation.context.ledger.ledgerRoot,
        actual: execution.ledgerRoot,
      },
    );
  }

  return {
    ok: true,
    matched: execution.signature === recordedSignature,
    signature: execution.signature,
    recordedSignature,
    context: validation.context,
  };
}
