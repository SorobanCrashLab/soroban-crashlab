import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { exportScenario, scenarioDigest } from './exporters';
import { LegacyScenarioError, parseScenarioBundle, SAMPLE_CONTRACT, redactScenario, type InvocationScenario } from './schema';
import { serializeScenario } from './serialize';

// esbuild is a transitive dependency of vite; resolve it from there.
const { buildSync } = createRequire(createRequire(import.meta.url).resolve('vite'))('esbuild') as typeof import('esbuild');

const GADDR = 'G' + 'A'.repeat(55);
const scenario: InvocationScenario = {
  version: 2, name: 'replay me', network: 'testnet', invoker: GADDR, budget: 5_000_000,
  ledger: { sequence: 424242, timestamp: '2026-06-01T12:00:00Z', networkPassphrase: 'Test SDF Network ; September 2015' },
  auth: { mode: 'source_account' },
  artifactHash: 'b'.repeat(64),
  steps: [
    { id: 's1', contractId: SAMPLE_CONTRACT.contractId, functionName: 'increment', args: { by: 3 } },
    { id: 's2', contractId: SAMPLE_CONTRACT.contractId, functionName: 'set_owner', args: { owner: GADDR, nested: { z: 1, a: [2, { y: 1, b: 2 }] } }, dependsOn: 's1', condition: 'ok' },
  ],
};

describe('context is preserved through export and re-import', () => {
  for (const format of ['json', 'api', 'fixture'] as const) {
    it(`${format} export round-trips every replay context field`, () => {
      const out = exportScenario(scenario, format);
      const body = format === 'api'
        ? JSON.parse(out).body
        : format === 'fixture'
          ? JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
          : JSON.parse(out);
      const parsed = parseScenarioBundle(JSON.stringify(body));
      expect(parsed).toEqual(redactScenario(scenario));
      expect(parsed.ledger).toEqual(scenario.ledger);
      expect(parsed.auth).toEqual({ mode: 'source_account' });
      expect(parsed.artifactHash).toBe(scenario.artifactHash);
      expect(serializeScenario(parsed)).toBe(serializeScenario(redactScenario(scenario)));
    });
  }
});

describe('artifact change is detected via digest', () => {
  const variants: Array<[string, (s: InvocationScenario) => InvocationScenario]> = [
    ['invoker', (s) => ({ ...s, invoker: 'G' + 'B'.repeat(55) })],
    ['network', (s) => ({ ...s, network: 'mainnet' })],
    ['budget', (s) => ({ ...s, budget: s.budget + 1 })],
    ['step argument', (s) => ({ ...s, steps: [{ ...s.steps[0], args: { by: 4 } }, s.steps[1]] })],
    ['step order', (s) => ({ ...s, steps: [s.steps[1], s.steps[0]] })],
    ['dependency', (s) => ({ ...s, steps: [s.steps[0], { ...s.steps[1], dependsOn: undefined }] })],
    ['condition', (s) => ({ ...s, steps: [s.steps[0], { ...s.steps[1], condition: 'always' }] })],
    ['ledger sequence', (s) => ({ ...s, ledger: { ...s.ledger, sequence: s.ledger.sequence + 1 } })],
    ['ledger timestamp', (s) => ({ ...s, ledger: { ...s.ledger, timestamp: '2026-06-01T12:00:01Z' } })],
    ['auth mode', (s) => ({ ...s, auth: { mode: 'wallet' } })],
    ['artifact hash', (s) => ({ ...s, artifactHash: 'c'.repeat(64) })],
  ];
  for (const [label, mutate] of variants) {
    it(`changing ${label} changes the digest`, async () => {
      expect(await scenarioDigest(mutate(scenario))).not.toBe(await scenarioDigest(scenario));
    });
  }
  it('key order does not change the digest', async () => {
    const reordered = JSON.parse(JSON.stringify({ artifactHash: scenario.artifactHash, auth: scenario.auth, steps: scenario.steps, ledger: scenario.ledger, budget: scenario.budget, invoker: scenario.invoker, network: scenario.network, name: scenario.name, version: 2 }));
    expect(await scenarioDigest(reordered)).toBe(await scenarioDigest(scenario));
  });
  it('secret material is redacted and does not leak into export', async () => {
    const withSecret: InvocationScenario = { ...scenario, auth: { mode: 'source_account', secret: 'TOPSECRET' } };
    const out = exportScenario(withSecret, 'json');
    expect(out).not.toContain('TOPSECRET');
    const parsed = parseScenarioBundle(out);
    expect((parsed.auth as Record<string, unknown>).secret).toBeUndefined();
    expect(await scenarioDigest(withSecret)).toBe(await scenarioDigest(redactScenario(withSecret)));
  });
});

describe('legacy bundles fail clearly', () => {
  it('missing version', () => {
    const { version: _v, ...legacy } = scenario;
    expect(() => parseScenarioBundle(JSON.stringify(legacy))).toThrow(/Legacy scenario bundle: missing "version"/);
  });
  it('v1 bundle missing replay context', () => {
    const { ledger: _l, auth: _a, artifactHash: _h, ...legacy } = scenario;
    expect(() => parseScenarioBundle(JSON.stringify({ ...legacy, version: 1 }))).toThrow(/missing ledger\/auth\/artifact context/);
  });
  it('future / unknown version', () => {
    expect(() => parseScenarioBundle(JSON.stringify({ ...scenario, version: 3 }))).toThrow(/Unsupported scenario bundle version 3/);
  });
  it('missing context fields', () => {
    const { invoker: _i, ...partial } = scenario;
    expect(() => parseScenarioBundle(JSON.stringify(partial))).toThrow(LegacyScenarioError);
  });
  it('non-JSON and non-object', () => {
    expect(() => parseScenarioBundle('nope')).toThrow(LegacyScenarioError);
    expect(() => parseScenarioBundle('42')).toThrow(LegacyScenarioError);
    expect(() => parseScenarioBundle('null')).toThrow(LegacyScenarioError);
  });
});

describe('cross-process determinism', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fidelity-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function bundleAndRun(scenarioJson: string): string {
    const entry = join(dir, 'entry.ts');
    writeFileSync(entry, `
      import { exportScenario, scenarioDigest } from ${JSON.stringify(resolve(__dirname, 'exporters.ts'))};
      import { parseScenarioBundle } from ${JSON.stringify(resolve(__dirname, 'schema.ts'))};
      const s = parseScenarioBundle(${JSON.stringify(scenarioJson)});
      scenarioDigest(s).then((d) => console.log(JSON.stringify({ digest: d, json: exportScenario(s, 'json') })));
    `);
    const out = join(dir, 'out.mjs');
    buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent' });
    // Different TZ and locale in the child: output must not depend on the process.
    return execFileSync(process.execPath, [out], { env: { ...process.env, TZ: 'Pacific/Auckland', LANG: 'tr_TR.UTF-8' }, encoding: 'utf8' });
  }

  it('a separate process reproduces the same digest and the same exported context', async () => {
    const child = JSON.parse(bundleAndRun(JSON.stringify(scenario)));
    expect(child.digest).toBe(await scenarioDigest(scenario));
    expect(parseScenarioBundle(child.json)).toEqual(redactScenario(scenario));
    expect(child.json).toBe(exportScenario(scenario, 'json'));
  });

  it('a changed artifact yields a different digest in the child process', async () => {
    const changed = { ...scenario, budget: scenario.budget + 1 };
    const child = JSON.parse(bundleAndRun(JSON.stringify(changed)));
    expect(child.digest).not.toBe(await scenarioDigest(scenario));
    expect(child.digest).toBe(await scenarioDigest(changed));
  });
});
