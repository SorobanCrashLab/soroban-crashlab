import { afterEach, describe, expect, it } from 'vitest';
import {
  STORAGE_DRIVER_REGISTRY,
  type StorageDriverRegistration,
} from './driver-registry';

export interface DriverConformanceHarness {
  readonly id: string;
  readonly name: string;
  put(key: string, bytes: Uint8Array, ttlSeconds?: number): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<boolean>;
  cleanup?(): Promise<void>;
}

export interface DriverConformanceCase {
  readonly registrationId: string;
  readonly driverName: string;
  createHarness(): Promise<DriverConformanceHarness> | DriverConformanceHarness;
}

export interface DriverConformanceRegistration extends StorageDriverRegistration {
  readonly harness: DriverConformanceCase;
}

function conformancePayload(seed: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) {
    bytes[index] = (seed * 37 + index * 17) & 0xff;
  }
  return bytes;
}

function expectBytesEqual(
  actual: Uint8Array | null,
  expected: Uint8Array,
  context: string,
): void {
  expect(actual, `${context}: value must exist`).not.toBeNull();
  expect(actual?.byteLength, `${context}: byte length`).toBe(expected.byteLength);
  expect(
    Buffer.compare(Buffer.from(actual ?? new Uint8Array()), Buffer.from(expected)),
    `${context}: bytes`,
  ).toBe(0);
}

function isOneOf(
  actual: Uint8Array | null,
  candidates: readonly Uint8Array[],
): boolean {
  if (actual === null) return true;
  return candidates.some(
    (candidate) => Buffer.compare(Buffer.from(actual), Buffer.from(candidate)) === 0,
  );
}

export function runDriverConformanceSuite(
  label: string,
  cases: readonly DriverConformanceCase[],
): void {
  describe(`${label}: registry`, () => {
    it('has a conformance harness for every registered driver', () => {
      const covered = new Set(cases.map((entry) => entry.registrationId));
      for (const registration of STORAGE_DRIVER_REGISTRY) {
        expect(
          covered.has(registration.id),
          `${registration.id} must be exercised by the shared conformance suite`,
        ).toBe(true);
        expect(
          registration.differences.length,
          `${registration.id} must document its driver differences`,
        ).toBeGreaterThan(0);
      }
    });

    it('does not register a driver with an empty name', () => {
      for (const registration of STORAGE_DRIVER_REGISTRY) {
        expect(registration.name.length).toBeGreaterThan(0);
      }
    });
  });

  for (const conformanceCase of cases) {
    describe(`${label}: ${conformanceCase.driverName}`, () => {
      let harness: DriverConformanceHarness | undefined;

      const use = async (): Promise<DriverConformanceHarness> => {
        harness = await conformanceCase.createHarness();
        return harness;
      };

      afterEach(async () => {
        const current = harness;
        harness = undefined;
        await current?.cleanup?.();
      });

      it('exposes a stable driver identity', async () => {
        const current = await use();
        expect(current.name).toBe(conformanceCase.driverName);
      });

      it('round-trips exact bytes', async () => {
        const current = await use();
        const payload = conformancePayload(1, 512);
        await current.put('rt-1', payload);
        expectBytesEqual(await current.get('rt-1'), payload, 'round trip');
      });

      it('reports a key that was never written as absent', async () => {
        const current = await use();
        expect(await current.get('missing-1')).toBeNull();
      });

      it('replaces a value wholesale on overwrite', async () => {
        const current = await use();
        await current.put('over-1', conformancePayload(2, 32));
        const replacement = conformancePayload(3, 4096);
        await current.put('over-1', replacement);
        expectBytesEqual(await current.get('over-1'), replacement, 'overwrite');
      });

      it('deletes a key and is idempotent about it', async () => {
        const current = await use();
        await current.put('del-1', conformancePayload(4, 16));
        expect(await current.delete('del-1')).toBe(true);
        expect(await current.get('del-1')).toBeNull();
        expect(await current.delete('del-1')).toBe(false);
      });

      it('accepts keys with separators, spaces, and unicode', async () => {
        const current = await use();
        const key = 'runs/run-1/artifact with spaces & symbols! ☃.bin';
        const payload = conformancePayload(5, 128);
        await current.put(key, payload);
        expectBytesEqual(await current.get(key), payload, 'special key');
      });

      it('never exposes a mixed value during concurrent writes', async () => {
        const current = await use();
        const payloads = Array.from({ length: 8 }, (_, index) =>
          conformancePayload(index + 10, 2048 + index),
        );

        const reads = Array.from({ length: 16 }, async () => {
          const raw = await current.get('hot-1');
          expect(isOneOf(raw, payloads), 'concurrent read returned mixed bytes').toBe(true);
        });
        const writes = payloads.map((payload) => current.put('hot-1', payload));
        await Promise.all([...writes, ...reads]);

        expect(isOneOf(await current.get('hot-1'), payloads), 'settled value must be whole').toBe(
          true,
        );
      });
    });
  }
}
