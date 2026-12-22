import { buildReproducerModel, type CaseBundleExport, type ReproducerModel } from '../../app/reproducer-model';
import { generateTSReproducerFromModel } from '../../app/generate-ts-reproducer';
import { generateRustReproducer } from '../../app/generate-rust-reproducer';
import { generatePythonReproducer } from '../../app/generate-python-reproducer';

export type FixtureFormat = 'ts' | 'rust' | 'python';

export interface GeneratedFixture {
  id: string;
  format: FixtureFormat;
  seed: number;
  model: ReproducerModel;
  content: string;
}

export interface FixtureSeed {
  id: string;
  bundle: CaseBundleExport;
}

function hashSeed(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function createDeterministicSeed(index: number, label: string): FixtureSeed {
  const seed = hashSeed(`${index}:${label}`);
  const sig = ((seed ^ Math.imul(index, 2654435761)) >>> 0).toString(16).padStart(8, '0');
  return {
    id: `fixture-${index}-${label}`,
    bundle: {
      seedId: seed % 100000,
      inputPayloadHex: (seed.toString(16).padStart(8, '0') + index.toString(16).padStart(4, '0')).slice(0, 12),
      failureClass: index % 2 === 0 ? 'runtime-failure' : 'assertion-mismatch',
      signatureHash: `0x${sig}`,
      mode: index % 2 === 0 ? 'invoker' : 'contract',
      envFingerprint: {
        sorobanRpcUrl: 'https://soroban-testnet.stellar.org',
        networkPassphrase: 'Test SDF Network ; September 2015',
        contractId: `C${(seed.toString(16).toUpperCase().padStart(55, 'A')).slice(0, 55)}`,
      },
      invokeArgs: [
        { name: 'amount', value: `0x${(index + 1).toString(16).padStart(2, '0')}` },
        { name: 'seed', value: `0x${seed.toString(16).padStart(8, '0')}` },
      ],
    },
  };
}

export const DETERMINISTIC_FIXTURE_SEEDS: FixtureSeed[] = [
  createDeterministicSeed(1, 'alpha'),
  createDeterministicSeed(2, 'beta'),
  createDeterministicSeed(3, 'gamma'),
];

export function buildGeneratedFixtures(seeds: FixtureSeed[] = DETERMINISTIC_FIXTURE_SEEDS): GeneratedFixture[] {
  const fixtures: GeneratedFixture[] = [];
  for (const seed of seeds) {
    const model = buildReproducerModel(seed.bundle);
    fixtures.push({
      id: `${seed.id}.ts`,
      format: 'ts',
      seed: seed.bundle.seedId,
      model,
      content: generateTSReproducerFromModel(model),
    });
    fixtures.push({
      id: `${seed.id}.rs`,
      format: 'rust',
      seed: seed.bundle.seedId,
      model,
      content: generateRustReproducer(model),
    });
    fixtures.push({
      id: `${seed.id}.py`,
      format: 'python',
      seed: seed.bundle.seedId,
      model,
      content: generatePythonReproducer(model),
    });
  }
  return fixtures;
}
