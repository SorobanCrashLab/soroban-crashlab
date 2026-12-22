import { describe, expect, it } from 'vitest';
import {
  compareReplayEnvironments,
  mayRunReplay,
  parseReplayEnvironment,
  validateReplayContext,
  replayAgainstContext,
  REPLAY_CONTEXT_SCHEMA_VERSION,
  type ReplayHost,
  type ReplayHostInput,
} from './environment';

describe('replay environment fingerprint', () => {
  const recorded = {
    engineVersion: 'crashlab 0.9.1',
    contractWasmHash: 'abc123',
    networkConfigHash: 'testnet-2026-01',
    seedSet: 'seeds-a',
  };

  it('reports a match when every shared field agrees', () => {
    const check = compareReplayEnvironments(recorded, { ...recorded });
    expect(check.status).toBe('match');
    expect(check.mismatches).toEqual([]);
    expect(check.requiresAcknowledgement).toBe(false);
    expect(mayRunReplay(check)).toBe(true);
  });

  it('lists every field that differs', () => {
    const check = compareReplayEnvironments(recorded, {
      ...recorded,
      engineVersion: 'crashlab 0.9.2',
      networkConfigHash: 'mainnet',
    });

    expect(check.status).toBe('mismatch');
    expect(check.mismatches).toEqual([
      { field: 'engineVersion', expected: 'crashlab 0.9.1', actual: 'crashlab 0.9.2' },
      { field: 'networkConfigHash', expected: 'testnet-2026-01', actual: 'mainnet' },
    ]);
    expect(check.summary).toMatch(/engine version/i);
    expect(check.summary).toMatch(/network config/i);
    expect(check.requiresAcknowledgement).toBe(true);
    expect(mayRunReplay(check)).toBe(false);
  });

  it('allows the run once the mismatch is acknowledged', () => {
    const check = compareReplayEnvironments(recorded, { ...recorded, engineVersion: '9.9.9' }, true);
    expect(check.status).toBe('mismatch');
    expect(check.acknowledged).toBe(true);
    expect(check.requiresAcknowledgement).toBe(false);
    expect(mayRunReplay(check)).toBe(true);
  });

  it('is unknown when neither side has a fingerprint', () => {
    const check = compareReplayEnvironments(undefined, undefined);
    expect(check.status).toBe('unknown');
    expect(check.requiresAcknowledgement).toBe(false);
    expect(mayRunReplay(check)).toBe(true);
  });

  it('is unknown when only one side has a fingerprint', () => {
    expect(compareReplayEnvironments(recorded, undefined).status).toBe('unknown');
    expect(compareReplayEnvironments(undefined, recorded).status).toBe('unknown');
    expect(compareReplayEnvironments({}, recorded).status).toBe('unknown');
  });

  it('ignores fields present on only one side', () => {
    const check = compareReplayEnvironments(
      { engineVersion: '1.0.0' },
      { engineVersion: '1.0.0', seedSet: 'seeds-b' },
    );
    expect(check.status).toBe('match');
  });

  it('treats blank strings as absent', () => {
    const check = compareReplayEnvironments(
      { engineVersion: '  ' },
      { engineVersion: '1.0.0' },
    );
    expect(check.status).toBe('unknown');
  });

  it('parses a client-supplied environment without trusting shape', () => {
    expect(parseReplayEnvironment(null)).toBeUndefined();
    expect(parseReplayEnvironment([])).toBeUndefined();
    expect(parseReplayEnvironment({ engineVersion: 5 })).toBeUndefined();
    expect(parseReplayEnvironment({ engineVersion: '   ' })).toBeUndefined();

    expect(
      parseReplayEnvironment({
        engineVersion: ' 1.0.0 ',
        contractWasmHash: 'abc',
        ignored: 'dropped',
      }),
    ).toEqual({ engineVersion: '1.0.0', contractWasmHash: 'abc' });
  });

  it('bounds a hostile long value', () => {
    const parsed = parseReplayEnvironment({ engineVersion: 'x'.repeat(1_000) });
    expect(parsed?.engineVersion).toHaveLength(256);
  });
});

/* -------------------------------------------------------------------------- */
/* Host-backed replay context (#2547)                                         */
/* -------------------------------------------------------------------------- */

const ARTIFACT = { wasmHash: 'sha256:wasm-a', contractId: 'contract-1' };
const LEDGER = { ledgerRoot: 'sha256:ledger-a', entryCount: 3 };
const TOY_SEED_CHECKSUM = 1 * 1 + 2 * 2 + 3 * 3 + 4 * 4;

/**
 * Deterministic reference host: signature is derived from the artifact hash,
 * ledger root and seed bytes, so it only reproduces when all three inputs are
 * identical. It records every execution so tests can prove the replay path
 * actually re-executes the contract.
 */
function createToyHost(overrides: {
  artifact?: typeof ARTIFACT;
  ledger?: typeof LEDGER;
} = {}) {
  const calls: ReplayHostInput[] = [];
  const host: ReplayHost = {
    context: {
      artifact: overrides.artifact ?? { ...ARTIFACT },
      ledger: overrides.ledger ?? { ...LEDGER },
    },
    execute(input) {
      calls.push(input);
      const checksum = input.seed.payload.reduce((sum, byte, i) => sum + byte * (i + 1), 0);
      return {
        signature: `sig:${input.artifact.wasmHash}:${input.ledger.ledgerRoot}:${input.seed.id}:${checksum}`,
        artifactHash: input.artifact.wasmHash,
        ledgerRoot: input.ledger.ledgerRoot,
      };
    },
  };
  return { host, calls };
}

function createBundle(overrides: Record<string, unknown> = {}) {
  return {
    schema: REPLAY_CONTEXT_SCHEMA_VERSION,
    seed: { id: 42, payload: [1, 2, 3, 4] },
    signature: {
      category: 'state',
      digest: '123',
      signature_hash: `sig:${ARTIFACT.wasmHash}:${LEDGER.ledgerRoot}:42:${TOY_SEED_CHECKSUM}`,
    },
    context: {
      artifact: { ...ARTIFACT },
      ledger: { ...LEDGER },
    },
    environment: null,
    failure_payload: [1, 2, 3, 4],
    rpc_envelope: null,
    ...overrides,
  };
}

describe('host-backed replay context', () => {
  it('re-executes the seed against the recorded artifact and ledger', () => {
    const bundle = createBundle();
    const { host, calls } = createToyHost();

    const execution = replayAgainstContext(bundle, host);

    expect(execution.ok).toBe(true);
    if (!execution.ok) return;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      seed: { id: 42, payload: [1, 2, 3, 4] },
      artifact: ARTIFACT,
      ledger: LEDGER,
    });
    expect(execution.matched).toBe(true);
    expect(execution.signature).toBe(
      `sig:${ARTIFACT.wasmHash}:${LEDGER.ledgerRoot}:42:${TOY_SEED_CHECKSUM}`,
    );
    expect(execution.context.artifact.wasmHash).toBe(ARTIFACT.wasmHash);
  });

  it('never trusts the stored signature: re-execution decides the verdict', () => {
    // A bundle whose stored bytes were edited to point at another signature.
    const tampered = createBundle({
      signature: { category: 'state', digest: '1', signature_hash: 'sig:tampered' },
    });
    const { host, calls } = createToyHost();

    const execution = replayAgainstContext(tampered, host);

    expect(execution.ok).toBe(true);
    if (!execution.ok) return;
    expect(calls).toHaveLength(1);
    expect(execution.matched).toBe(false);
    expect(execution.recordedSignature).toBe('sig:tampered');
    // The returned signature is the host's recomputation, not the stored one.
    expect(execution.signature).toContain(ARTIFACT.wasmHash);
    expect(execution.signature).not.toBe('sig:tampered');
  });

  it('is deterministic: equivalent replays of the same run agree', () => {
    const first = replayAgainstContext(createBundle(), createToyHost().host);
    const second = replayAgainstContext(createBundle(), createToyHost().host);

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.signature).toBe(second.signature);
    expect(first.matched).toBe(true);
    expect(second.matched).toBe(true);
  });

  it('detects a changed artifact before executing anything', () => {
    const { host, calls } = createToyHost({
      artifact: { wasmHash: 'sha256:wasm-b', contractId: 'contract-1' },
    });

    const execution = replayAgainstContext(createBundle(), host);

    expect(execution.ok).toBe(false);
    if (execution.ok) return;
    expect(execution.error.code).toBe('artifact-changed');
    expect(execution.error.field).toBe('artifact.wasmHash');
    expect(execution.error.expected).toBe(ARTIFACT.wasmHash);
    expect(execution.error.actual).toBe('sha256:wasm-b');
    expect(execution.error.guidance).toMatch(/restore|re-record/i);
    expect(calls).toHaveLength(0);
  });

  it('rejects a host result that reports a different artifact after execution', () => {
    const { host, calls } = createToyHost();
    const execute = host.execute.bind(host);
    host.execute = (input) => ({
      ...execute(input),
      artifactHash: 'sha256:wasm-other',
    });

    const execution = replayAgainstContext(createBundle(), host);

    expect(execution.ok).toBe(false);
    if (execution.ok) return;
    expect(execution.error).toMatchObject({
      code: 'artifact-changed',
      field: 'artifact.wasmHash',
      expected: ARTIFACT.wasmHash,
      actual: 'sha256:wasm-other',
    });
    expect(calls).toHaveLength(1);
  });

  it('rejects a host result that reports a different ledger after execution', () => {
    const { host, calls } = createToyHost();
    const execute = host.execute.bind(host);
    host.execute = (input) => ({
      ...execute(input),
      ledgerRoot: 'sha256:ledger-other',
    });

    const execution = replayAgainstContext(createBundle(), host);

    expect(execution.ok).toBe(false);
    if (execution.ok) return;
    expect(execution.error).toMatchObject({
      code: 'ledger-changed',
      field: 'ledger.ledgerRoot',
      expected: LEDGER.ledgerRoot,
      actual: 'sha256:ledger-other',
    });
    expect(calls).toHaveLength(1);
  });

  it('detects a changed ledger snapshot root or entry count', () => {
    const changedRoot = createToyHost({
      ledger: { ledgerRoot: 'sha256:ledger-b', entryCount: LEDGER.entryCount },
    });
    const rootResult = replayAgainstContext(createBundle(), changedRoot.host);
    expect(rootResult.ok).toBe(false);
    if (!rootResult.ok) {
      expect(rootResult.error.code).toBe('ledger-changed');
      expect(rootResult.error.field).toBe('ledger.ledgerRoot');
      expect(rootResult.error.expected).toBe(LEDGER.ledgerRoot);
      expect(rootResult.error.actual).toBe('sha256:ledger-b');
    }
    expect(changedRoot.calls).toHaveLength(0);

    const changedCount = createToyHost({
      ledger: { ledgerRoot: LEDGER.ledgerRoot, entryCount: 99 },
    });
    const countResult = replayAgainstContext(createBundle(), changedCount.host);
    expect(countResult.ok).toBe(false);
    if (!countResult.ok) {
      expect(countResult.error.code).toBe('ledger-changed');
      expect(countResult.error.field).toBe('ledger.entryCount');
      expect(countResult.error.expected).toBe('3');
      expect(countResult.error.actual).toBe('99');
    }
    expect(changedCount.calls).toHaveLength(0);
  });

  it('rejects legacy schema-2 bundles with a clear, actionable error', () => {
    const legacy = createBundle({
      schema: 2,
      context: undefined,
      environment: null,
    });
    const { host, calls } = createToyHost();

    const execution = replayAgainstContext(legacy, host);

    expect(execution.ok).toBe(false);
    if (execution.ok) return;
    expect(execution.error.code).toBe('legacy-bundle');
    expect(execution.error.field).toBe('schema');
    expect(execution.error.expected).toBe(String(REPLAY_CONTEXT_SCHEMA_VERSION));
    expect(execution.error.message).toMatch(/schema 2/i);
    expect(execution.error.guidance).toMatch(/re-export/i);
    expect(calls).toHaveLength(0);
  });

  it('rejects malformed or incomplete contexts as context-invalid', () => {
    const { host } = createToyHost();

    const missingContext = validateReplayContext(
      createBundle({ context: undefined }),
      host.context,
    );
    expect(missingContext.ok).toBe(false);
    if (!missingContext.ok) {
      expect(missingContext.error.code).toBe('context-invalid');
      expect(missingContext.error.field).toBe('context');
    }

    const missingArtifact = validateReplayContext(
      createBundle({ context: { artifact: {}, ledger: LEDGER } }),
      host.context,
    );
    if (!missingArtifact.ok) {
      expect(missingArtifact.error.code).toBe('context-invalid');
      expect(missingArtifact.error.field).toBe('artifact.wasmHash');
    }

    const invalidLedger = validateReplayContext(
      createBundle({ context: { artifact: ARTIFACT, ledger: { ledgerRoot: 'r', entryCount: -1 } } }),
      host.context,
    );
    if (!invalidLedger.ok) {
      expect(invalidLedger.error.code).toBe('context-invalid');
      expect(invalidLedger.error.field).toBe('ledger.ledgerRoot');
    }

    const notAnObject = validateReplayContext('nope', host.context);
    expect(notAnObject.ok).toBe(false);
  });

  it('rejects bundles with an invalid seed or missing recorded signature', () => {
    const { host, calls } = createToyHost();

    const badSeed = replayAgainstContext(
      createBundle({ seed: { id: 42, payload: [1, 999] } }),
      host,
    );
    expect(badSeed.ok).toBe(false);
    if (!badSeed.ok) {
      expect(badSeed.error.code).toBe('context-invalid');
      expect(badSeed.error.field).toBe('seed');
    }

    const noSignature = replayAgainstContext(
      createBundle({ signature: { category: 'state' } }),
      host,
    );
    expect(noSignature.ok).toBe(false);
    if (!noSignature.ok) {
      expect(noSignature.error.code).toBe('context-invalid');
      expect(noSignature.error.field).toBe('signature');
    }

    expect(calls).toHaveLength(0);
  });

  it('rejects a host that does not supply its own context', () => {
    const { host } = createToyHost();
    const brokenHost = { execute: host.execute } as unknown as ReplayHost;

    const execution = replayAgainstContext(createBundle(), brokenHost);
    expect(execution.ok).toBe(false);
    if (!execution.ok) {
      expect(execution.error.code).toBe('context-invalid');
      expect(execution.error.field).toBe('context');
    }
  });
});
