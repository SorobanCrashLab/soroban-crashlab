import { describe, expect, it } from 'vitest';
import {
  classifyReplayFailure,
  describeReplayContextError,
  describeReplayFailure,
  isRunnerUnavailableError,
} from './failure';

describe('replay failure taxonomy', () => {
  it('gives every reason its own copy and retry verdict', () => {
    const bundle = describeReplayFailure('bundle-missing');
    const runner = describeReplayFailure('runner-unavailable');
    const mismatch = describeReplayFailure('mismatch');

    expect(bundle.title).not.toBe(runner.title);
    expect(bundle.retryable).toBe(false);
    expect(runner.retryable).toBe(false);
    expect(mismatch.guidance).toMatch(/issue/i);
  });

  it('appends detail to the message without replacing guidance', () => {
    const failure = describeReplayFailure('internal', 'segmentation fault');
    expect(failure.message).toContain('segmentation fault');
    expect(failure.guidance.length).toBeGreaterThan(0);
  });

  it('only appends non-blank detail', () => {
    expect(describeReplayFailure('internal', '   ').message).toBe(
      describeReplayFailure('internal').message,
    );
  });

  it('recognises ENOENT and ENOTDIR as a missing runner', () => {
    expect(isRunnerUnavailableError({ code: 'ENOENT' })).toBe(true);
    expect(isRunnerUnavailableError({ code: 'ENOTDIR' })).toBe(true);
    expect(isRunnerUnavailableError({ code: 'EACCES' })).toBe(false);
    expect(isRunnerUnavailableError(new Error('nope'))).toBe(false);
    expect(isRunnerUnavailableError(null)).toBe(false);
  });

  it('returns null for a clean exit', () => {
    expect(classifyReplayFailure({ exitCode: 0, stderr: '' })).toBeNull();
  });

  it('classifies structured signals in priority order', () => {
    expect(
      classifyReplayFailure({ environmentMismatch: true, bundleMissing: true, exitCode: 1 })?.reason,
    ).toBe('environment-mismatch');
    expect(classifyReplayFailure({ bundleMissing: true, runnerMissing: true })?.reason).toBe(
      'bundle-missing',
    );
    expect(classifyReplayFailure({ runnerMissing: true, timedOut: true })?.reason).toBe(
      'runner-unavailable',
    );
    expect(classifyReplayFailure({ timedOut: true })?.reason).toBe('timeout');
  });

  it('recognises a signature mismatch in stderr', () => {
    expect(classifyReplayFailure({ exitCode: 1, stderr: 'replay mismatch: sig a != sig b' })?.reason).toBe(
      'mismatch',
    );
    expect(classifyReplayFailure({ exitCode: 0, stderr: 'Signature Mismatch detected' })?.reason).toBe(
      'mismatch',
    );
  });

  it('falls back to internal for an unexplained non-zero exit', () => {
    const failure = classifyReplayFailure({ exitCode: 2, stderr: '  boom  ' });
    expect(failure?.reason).toBe('internal');
    expect(failure?.message).toContain('boom');
    expect(failure?.retryable).toBe(true);
  });

  it('truncates a huge stderr tail', () => {
    const failure = classifyReplayFailure({ exitCode: 1, stderr: 'e'.repeat(2_000) });
    expect(failure?.message.length).toBeLessThan(600);
  });
});

describe('replay context failures', () => {
  it('gives legacy, invalid and drifted contexts their own copy', () => {
    const reasons = [
      'legacy-bundle',
      'context-invalid',
      'artifact-changed',
      'ledger-changed',
    ] as const;
    const titles = reasons.map((reason) => describeReplayFailure(reason).title);
    expect(new Set(titles).size).toBe(reasons.length);

    for (const reason of reasons) {
      const failure = describeReplayFailure(reason);
      expect(failure.retryable).toBe(false);
      expect(failure.guidance.length).toBeGreaterThan(0);
    }
    expect(describeReplayFailure('legacy-bundle').guidance).toMatch(/re-export/i);
  });

  it('maps structured context errors to failures with recorded/actual detail', () => {
    const failure = describeReplayContextError({
      code: 'artifact-changed',
      field: 'artifact.wasmHash',
      expected: 'sha256:old',
      actual: 'sha256:new',
      message: 'artifact differs',
      guidance: 'restore it',
    });
    expect(failure.reason).toBe('artifact-changed');
    expect(failure.message).toContain('sha256:old');
    expect(failure.message).toContain('sha256:new');

    const legacy = describeReplayContextError({
      code: 'legacy-bundle',
      field: 'schema',
      expected: '3',
      message: 'schema 2 has no recorded context',
      guidance: 're-export',
    });
    expect(legacy.reason).toBe('legacy-bundle');
    expect(legacy.message).toContain('schema 2');
  });

  it('preserves host-reported artifact drift in the failure presented to users', () => {
    const failure = describeReplayContextError({
      code: 'artifact-changed',
      field: 'artifact.wasmHash',
      expected: 'sha256:pinned',
      actual: 'sha256:host-result',
      message: 'host executed another artifact',
      guidance: 'restore the pinned artifact',
    });

    expect(failure.reason).toBe('artifact-changed');
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain('sha256:pinned');
    expect(failure.message).toContain('sha256:host-result');
  });

  it('classifies context signals before runner availability', () => {
    expect(
      classifyReplayFailure({
        environmentMismatch: true,
        legacyBundle: true,
        runnerMissing: true,
      })?.reason,
    ).toBe('environment-mismatch');
    expect(classifyReplayFailure({ legacyBundle: true, runnerMissing: true })?.reason).toBe(
      'legacy-bundle',
    );
    expect(
      classifyReplayFailure({ artifactChanged: true, ledgerChanged: true })?.reason,
    ).toBe('artifact-changed');
    expect(classifyReplayFailure({ ledgerChanged: true, contextInvalid: true })?.reason).toBe(
      'ledger-changed',
    );
    expect(classifyReplayFailure({ contextInvalid: true, runnerMissing: true })?.reason).toBe(
      'context-invalid',
    );
  });
});
