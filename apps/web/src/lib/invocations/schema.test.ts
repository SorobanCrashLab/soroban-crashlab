import { describe, expect, it } from 'vitest';
import { LegacyScenarioError, SAMPLE_CONTRACT, parseScenarioBundle, redactScenario, validateScenario, validateValue } from './schema';
import { serializeScenario } from './serialize';
import { InvocationScenario } from './schema';

const base: InvocationScenario = {
  version: 2,
  name: 'demo',
  network: 'testnet',
  invoker: '',
  budget: 10_000_000,
  ledger: { sequence: 123456, timestamp: '2026-01-02T03:04:05Z', networkPassphrase: 'Test SDF Network ; September 2015' },
  auth: { mode: 'simulate' },
  artifactHash: 'a'.repeat(64),
  steps: [{ id: 'one', contractId: SAMPLE_CONTRACT.contractId, functionName: 'increment', args: { by: 3 } }],
};

describe('invocation composer schema', () => {
  it('validates typed scalar, struct, enum, vector, and address values', () => {
    expect(validateValue({ kind: 'u32' }, 4)).toEqual([]);
    expect(validateValue({ kind: 'u32' }, -1).length).toBeGreaterThan(0);
    expect(validateValue({ kind: 'struct', fields: [{ name: 'n', type: { kind: 'string' } }] }, { n: 'ok' })).toEqual([]);
    expect(validateValue({ kind: 'enum', variants: ['a', 'b'] }, 'a')).toEqual([]);
    expect(validateValue({ kind: 'vec', element: { kind: 'bool' } }, [true, false])).toEqual([]);
    expect(validateValue({ kind: 'address' }, 'not-an-address').length).toBeGreaterThan(0);
  });
  it('rejects unknown functions and forward dependencies', () => {
    expect(validateScenario({ ...base, steps: [{ ...base.steps[0], functionName: 'missing' }] }, [SAMPLE_CONTRACT]).length).toBeGreaterThan(0);
    expect(validateScenario({ ...base, steps: [{ ...base.steps[0], dependsOn: 'later' }] }, [SAMPLE_CONTRACT]).length).toBeGreaterThan(0);
  });
  it('serializes object keys deterministically', () => {
    expect(serializeScenario({ ...base, steps: [{ ...base.steps[0], args: { z: 1, a: 2 } }] })).toBe(serializeScenario({ ...base, steps: [{ ...base.steps[0], args: { a: 2, z: 1 } }] }));
  });
  it('round-trips a versioned scenario with full replay context', () => {
    const parsed = parseScenarioBundle(JSON.stringify(base));
    expect(parsed.version).toBe(2);
    expect(parsed.ledger).toEqual(base.ledger);
    expect(parsed.auth).toEqual({ mode: 'simulate' });
    expect(parsed.artifactHash).toBe(base.artifactHash);
    expect(parsed).toEqual(base);
  });
  it('rejects legacy bundles missing ledger/auth/artifact context', () => {
    const { ledger: _l, auth: _a, artifactHash: _h, ...legacy } = base;
    expect(() => parseScenarioBundle(JSON.stringify({ ...legacy, version: 1 }))).toThrow(LegacyScenarioError);
    expect(() => parseScenarioBundle(JSON.stringify({ ...legacy, version: 1 }))).toThrow(/ledger\/auth\/artifact/);
  });
  it('redacts sensitive auth material but preserves replay context', () => {
    const withSecret: InvocationScenario = { ...base, auth: { mode: 'source_account', secret: 'SSECRETKEYSHOULDNOTLEAK' } };
    const redacted = redactScenario(withSecret);
    expect(redacted.auth).toEqual({ mode: 'source_account' });
    expect((redacted.auth as Record<string, unknown>).secret).toBeUndefined();
    // full replay context still present
    expect(redacted.ledger).toEqual(base.ledger);
    expect(redacted.artifactHash).toBe(base.artifactHash);
    const parsed = parseScenarioBundle(JSON.stringify(withSecret));
    expect((parsed.auth as Record<string, unknown>).secret).toBeUndefined();
  });
  it('validates required replay context fields', () => {
    expect(validateScenario({ ...base, ledger: { ...base.ledger, sequence: -1 } }, [SAMPLE_CONTRACT])).toContain('Ledger sequence must be a non-negative integer.');
    expect(validateScenario({ ...base, artifactHash: 'bad' }, [SAMPLE_CONTRACT])).toContain('Artifact hash must be a 64-char hex SHA-256.');
    expect(validateScenario({ ...base, auth: { mode: 'oops' as never } }, [SAMPLE_CONTRACT])).toContain('Auth mode is invalid.');
  });
});
