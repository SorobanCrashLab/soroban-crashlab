import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { exportScenario, scenarioDigest } from './exporters';
import { LegacyScenarioError, parseScenarioBundle, SAMPLE_CONTRACT, type InvocationScenario } from './schema';
import { serializeScenario } from './serialize';

// esbuild is a transitive dependency of vite; resolve it from there.
const { buildSync } = createRequire(createRequire(import.meta.url).resolve('vite'))('esbuild') as typeof import('esbuild');

const GADDR = 'G' + 'A'.repeat(55);
const scenario: InvocationScenario = {
  version: 1, name: 'replay me', network: 'testnet', invoker: GADDR, budget: 5_000_000,
  steps: [
    { id: 's1', contractId: SAMPLE_CONTRACT.contractId, functionName: 'increment', args: { by: 3 } },
    { id: 's2', contractId: SAMPLE_CONTRACT.contractId, functionName: 'set_owner', args: { owner: GADDR, nested: { z: 1, a: [2, { y: 1, b: 2 }] } }, dependsOn: 's1', condition: 'ok' },
  ],
};

describe('context is preserved through export and re-import', () => {
  for (const format of ['json', 'api', 'fixture'] as const) {
    it(`${format} export round-trips every context field`, () => {
      const out = exportScenario(scenario, format);
      const body = format === 'api'
        ? JSON.parse(out).body
        : format === 'fixture'
          ? JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
          : JSON.parse(out);
      const parsed = parseScenarioBundle(JSON.stringify(body));
      expect(parsed).toEqual(scenario);
      expect(serializeScenario(parsed)).toBe(serializeScenario(scenario));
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
  ];
  for (const [label, mutate] of variants) {
    it(`changing ${label} changes the digest`, async () => {
      expect(await scenarioDigest(mutate(scenario))).not.toBe(await scenarioDigest(scenario));
    });
  }
  it('key order does not change the digest', async () => {
    const reordered = JSON.parse(JSON.stringify({ steps: scenario.steps, budget: scenario.budget, invoker: scenario.invoker, network: scenario.network, name: scenario.name, version: 1 }));
    expect(await scenarioDigest(reordered)).toBe(await scenarioDigest(scenario));
  });
});

describe('legacy bundles fail clearly', () => {
  it('missing version', () => {
    const { version: _v, ...legacy } = scenario;
    expect(() => parseScenarioBundle(JSON.stringify(legacy))).toThrow(/Legacy scenario bundle: missing "version"/);
  });
  it('future / unknown version', () => {
    expect(() => parseScenarioBundle(JSON.stringify({ ...scenario, version: 2 }))).toThrow(/Unsupported scenario bundle version 2/);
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
    expect(parseScenarioBundle(child.json)).toEqual(scenario);
    expect(child.json).toBe(exportScenario(scenario, 'json'));
  });

  it('a changed artifact yields a different digest in the child process', async () => {
    const changed = { ...scenario, budget: scenario.budget + 1 };
    const child = JSON.parse(bundleAndRun(JSON.stringify(changed)));
    expect(child.digest).not.toBe(await scenarioDigest(scenario));
    expect(child.digest).toBe(await scenarioDigest(changed));
  });
});
