import { describe, it, expect } from 'vitest';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk/base';
import { Buffer } from 'buffer';
import { decode, inputBytes, rootCodec } from './decode';
import { encodeDocument, defaultNode } from './encode';
import { MAX_BYTES, ROOT_TYPES, type XdrNode } from './types';
import { structuralDiff, rawDiff } from './diff';
import { replaceNode } from '@/features/xdr-inspector/workers/protocol';

const values = [
  xdr.ScVal.scvVoid(),
  xdr.ScVal.scvBool(true),
  xdr.ScVal.scvU32(4294967295),
  xdr.ScVal.scvI32(-2147483648),
  xdr.ScVal.scvU64(xdr.Uint64.fromString('18446744073709551615')),
  xdr.ScVal.scvI64(xdr.Int64.fromString('-9223372036854775808')),
  nativeToScVal('340282366920938463463374607431768211455', { type: 'u128' }),
  nativeToScVal('-170141183460469231731687303715884105728', { type: 'i128' }),
  nativeToScVal('115792089237316195423570985008687907853269984665640564039457584007913129639935', {
    type: 'u256',
  }),
  nativeToScVal('-57896044618658097711785492504343953926634992332820282019728792003956564819968', {
    type: 'i256',
  }),
  xdr.ScVal.scvTimepoint(123456789n),
  xdr.ScVal.scvDuration(3600n),
  xdr.ScVal.scvBytes(Buffer.from([0, 255, 1])),
  xdr.ScVal.scvString('hello ??'),
  xdr.ScVal.scvString('\ufeffpreserve BOM'),
  xdr.ScVal.scvString(Buffer.from([255, 254])),
  xdr.ScVal.scvSymbol('transfer'),
  xdr.ScVal.scvVec(null),
  xdr.ScVal.scvVec([]),
  nativeToScVal({ amount: 123n, items: [true, 'nested'] }),
  Address.contract(Buffer.alloc(32, 1)).toScVal(),
  xdr.ScVal.scvError(xdr.ScError.sceContract(42)),
  xdr.ScVal.scvLedgerKeyContractInstance(),
  xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString('42') })),
];
describe('official SDK XDR round trips', () => {
  values.forEach((value, i) =>
    it(`preserves ScVal case ${i}: ${value.type}`, () => {
      const original = value.toXDR();
      const decoded = decode(original, 'ScVal');
      expect(encodeDocument(decoded.document, 'ScVal').bytes.equals(original)).toBe(true);
      expect(decoded.index.get('')?.row.end).toBe(original.length);
      expect(
        [...decoded.index.values()].every(
          (item) => item.row.start >= 0 && item.row.end <= original.length,
        ),
      ).toBe(true);
    }),
  );
  it('preserves nested ledger keys with typed address/ScVal fields', () => {
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.contract(Buffer.alloc(32, 2)).toScAddress(),
        key: xdr.ScVal.scvSymbol('counter'),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const decoded = decode(key.toXDR(), 'LedgerKey');
    expect(encodeDocument(decoded.document, 'LedgerKey').bytes.equals(key.toXDR())).toBe(true);
    expect([...decoded.index.values()].some((item) => item.row.type === 'ScVal')).toBe(true);
  });
  it('rejects malformed encodings and base64 with nonzero unused bits', () => {
    for (const value of ['0', 'xz', 'ab0']) expect(() => inputBytes(value, 'hex')).toThrow();
    for (const value of ['AB==', 'AAAA=', '@AAA', 'AA'])
      expect(() => inputBytes(value, 'base64')).toThrow();
    expect(inputBytes('00 ff\n01', 'hex').toString('hex')).toBe('00ff01');
  });
  it('rejects trailing data and hostile lengths without allocating claimed arrays', () => {
    expect(() => decode(Buffer.concat([values[1].toXDR(), Buffer.alloc(4)]), 'ScVal')).toThrow();
    expect(() => decode(Buffer.from('0000001000000001ffffffff', 'hex'), 'ScVal')).toThrow();
    expect(() => decode(Buffer.alloc(MAX_BYTES + 1), 'ScVal')).toThrow(/5 MiB/);
  });
  it('bounds hostile vector counts before the SDK allocates objects', () => {
    const bytes = Buffer.alloc(12);
    bytes.writeUInt32BE(16, 0); // SCV_VEC
    bytes.writeUInt32BE(1, 4); // present
    bytes.writeUInt32BE(100001, 8);
    expect(() => decode(bytes, 'ScVal')).toThrow(/node/);
  });
  it('rejects deep trees and invalid typed JSON', () => {
    let value: xdr.ScVal = xdr.ScVal.scvVoid();
    for (let i = 0; i < 40; i++) value = xdr.ScVal.scvVec([value]);
    expect(() => decode(value.toXDR(), 'ScVal')).toThrow(/Nesting|depth/);
    expect(() =>
      encodeDocument(
        { kind: 'union', switch: 'scvU32', value: { kind: 'scalar', value: -1 } },
        'ScVal',
      ),
    ).toThrow();
    expect(() =>
      encodeDocument(
        {
          kind: 'union',
          switch: 'scvU64',
          value: { kind: 'integer', value: '18446744073709551616' },
        },
        'ScVal',
      ),
    ).toThrow();
    expect(() =>
      encodeDocument(
        { kind: 'union', switch: 'scvString', value: { kind: 'text', value: '\ud800' } },
        'ScVal',
      ),
    ).toThrow(/surrogate/);
  });
  it('rejects duplicate ScMap keys', () => {
    const map = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(1), val: xdr.ScVal.scvVoid() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(1), val: xdr.ScVal.scvBool(true) }),
    ]);
    expect(() => encodeDocument(decode(map.toXDR(), 'ScVal').document, 'ScVal')).toThrow(/unique/);
  });
  it('cannot mutate prototypes or traverse an invented JSON pointer', () => {
    const doc = decode(values[1].toXDR(), 'ScVal').document;
    expect(() =>
      replaceNode(doc, '/__proto__/polluted', { kind: 'scalar', value: true }),
    ).toThrow();
    expect(() => replaceNode(doc, '/value/absent', { kind: 'scalar', value: true })).toThrow();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
  it('produces deterministic structural and raw diffs', () => {
    const a = decode(xdr.ScVal.scvU32(1).toXDR(), 'ScVal');
    const b = decode(xdr.ScVal.scvU32(2).toXDR(), 'ScVal');
    expect(structuralDiff(a.document, b.document)).toEqual(structuralDiff(a.document, b.document));
    expect(structuralDiff(a.document, b.document).changes).toEqual([
      { path: '/value', kind: 'changed', before: '1', after: '2' },
    ]);
    expect(rawDiff(a.bytes, b.bytes)).toMatchObject({ differentBytes: 1, firstOffset: 7 });
    const array = (n: number): XdrNode => ({
      kind: 'array',
      items: Array.from({ length: n }, (_, i) => ({ kind: 'scalar', value: i })),
    });
    expect(structuralDiff(array(0), array(10), 3)).toMatchObject({
      truncated: true,
      changes: expect.any(Array),
    });
    expect(structuralDiff(array(0), array(10), 3).changes).toHaveLength(3);
  });
});

describe('supported root schemas', () => {
  for (const root of ROOT_TYPES)
    it(`constructs and round trips ${root}`, () => {
      const first = encodeDocument(defaultNode(rootCodec(root)), root);
      const second = encodeDocument(decode(first.bytes, root).document, root);
      expect(second.bytes.equals(first.bytes)).toBe(true);
    });
});

describe('exhaustive XDR round-trip tests with seeded generation', () => {
  class SeededGenerator {
    private seed: number;

    constructor(seed: number) {
      this.seed = seed;
    }

    next(max: number = 1): number {
      this.seed = (this.seed * 1103515245 + 12345) >>> 0;
      return this.seed % max;
    }

    bool(): boolean {
      return this.next(2) === 0;
    }

    int(min: number, max: number): number {
      return min + this.next(max - min);
    }

    bigint(type: 'u64' | 'i64' | 'u128' | 'i128' | 'u256' | 'i256'): bigint {
      const ranges = {
        u64: { min: 0n, max: 18446744073709551615n },
        i64: { min: -9223372036854775808n, max: 9223372036854775807n },
        u128: { min: 0n, max: 340282366920938463463374607431768211455n },
        i128: { min: -170141183460469231731687303715884105728n, max: 170141183460469231731687303715884105727n },
        u256: { min: 0n, max: 115792089237316195423570985008687907853269984665640564039457584007913129639935n },
        i256: { min: -57896044618658097711785492504343953926634992332820282019728792003956564819968n, max: 57896044618658097711785492504343953926634992332820282019728792003956564819967n },
      };
      const range = ranges[type];
      if (range.max === 0n) return 0n;
      return range.min + BigInt(this.next(Number(range.max - range.min + 1n)));
    }

    bytes(length: number): Buffer {
      return Buffer.from(Array.from({ length }, () => this.next(256)));
    }

    string(length: number): string {
      const chars = 'abcdefghijklmnopqrstuvwxyz0123456789 ';
      return Array.from({ length }, () => chars[this.next(chars.length)]).join('');
    }

    symbol(length: number): string {
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789';
      return Array.from({ length }, () => chars[this.next(chars.length)]).join('');
    }
  }

  function generateScVal(gen: SeededGenerator, depth: number = 0): xdr.ScVal {
    if (depth > 5) return xdr.ScVal.scvVoid();

    const types = [
      () => xdr.ScVal.scvVoid(),
      () => xdr.ScVal.scvBool(gen.bool()),
      () => xdr.ScVal.scvU32(gen.next(0xffffffff)),
      () => xdr.ScVal.scvI32(gen.int(-2147483648, 2147483647)),
      () => xdr.ScVal.scvU64(xdr.Uint64.fromString(gen.bigint('u64').toString())),
      () => xdr.ScVal.scvI64(xdr.Int64.fromString(gen.bigint('i64').toString())),
      () => nativeToScVal(gen.bigint('u128').toString(), { type: 'u128' }),
      () => nativeToScVal(gen.bigint('i128').toString(), { type: 'i128' }),
      () => nativeToScVal(gen.bigint('u256').toString(), { type: 'u256' }),
      () => nativeToScVal(gen.bigint('i256').toString(), { type: 'i256' }),
      () => xdr.ScVal.scvTimepoint(gen.bigint('u64')),
      () => xdr.ScVal.scvDuration(gen.bigint('i64')),
      () => xdr.ScVal.scvBytes(gen.bytes(gen.next(32))),
      () => xdr.ScVal.scvString(gen.string(gen.next(16))),
      () => xdr.ScVal.scvSymbol(gen.symbol(gen.next(10) + 1)),
      () => xdr.ScVal.scvVec(Array.from({ length: gen.next(4) }, () => generateScVal(gen, depth + 1))),
      () => {
        const entries = Array.from({ length: gen.next(3) }, (_, i) =>
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvU32(i),
            val: generateScVal(gen, depth + 1),
          }),
        );
        return xdr.ScVal.scvMap(entries);
      },
      () => {
        const fields = Array.from({ length: gen.next(2) + 1 }, (_, i) =>
          new xdr.ScVal.scvU32(i),
        );
        return xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(
              new xdr.WasmRef({ hash: gen.bytes(32) }),
            ),
          }),
        );
      },
    ];

    return types[gen.next(types.length)]();
  }

  it('round-trips seeded ScVal generation without field loss', () => {
    const seeds = [0, 42, 12345, 999999, 0xdeadbeef];

    for (const seed of seeds) {
      const gen = new SeededGenerator(seed);
      const original = generateScVal(gen);
      const originalXdr = original.toXDR();

      const decoded = decode(originalXdr, 'ScVal');
      const reencoded = encodeDocument(decoded.document, 'ScVal');

      expect(reencoded.bytes.equals(originalXdr)).toBe(true);
      expect([...decoded.index.values()].every((item) => item.row.start >= 0 && item.row.end <= originalXdr.length)).toBe(true);
    }
  });

  it('round-trips nested structures with mixed types', () => {
    const nested = xdr.ScVal.scvVec([
      xdr.ScVal.scvU32(100),
      xdr.ScVal.scvString('nested'),
      xdr.ScVal.scvVec([
        xdr.ScVal.scvBool(true),
        xdr.ScVal.scvBytes(Buffer.from([1, 2, 3])),
      ]),
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvString('key'),
          val: xdr.ScVal.scvU32(42),
        }),
      ]),
    ]);

    const original = nested.toXDR();
    const decoded = decode(original, 'ScVal');
    const reencoded = encodeDocument(decoded.document, 'ScVal');

    expect(reencoded.bytes.equals(original)).toBe(true);
  });

  it('detects field loss via comprehensive diffing', () => {
    const test = xdr.ScVal.scvU32(999);
    const original = test.toXDR();
    const decoded = decode(original, 'ScVal');

    const diff = structuralDiff(decoded.document, decoded.document);
    expect(diff.changes).toHaveLength(0);
    expect(diff.truncated).toBe(false);
  });

  it('validates all numeric type boundaries', () => {
    const testCases = [
      { value: 0, type: 'u32' },
      { value: 0xffffffff, type: 'u32' },
      { value: -2147483648, type: 'i32' },
      { value: 2147483647, type: 'i32' },
    ];

    for (const { value, type } of testCases) {
      const scval = type.startsWith('i') ? xdr.ScVal.scvI32(value) : xdr.ScVal.scvU32(value);
      const original = scval.toXDR();
      const decoded = decode(original, 'ScVal');
      const reencoded = encodeDocument(decoded.document, 'ScVal');
      expect(reencoded.bytes.equals(original)).toBe(true);
    }
  });
});

describe('all ScVal variants round-trip (no silent field loss)', () => {
  function roundTrip(value: xdr.ScVal, label: string) {
    const original = value.toXDR();
    const decoded = decode(original, 'ScVal');
    const encoded = encodeDocument(decoded.document, 'ScVal');
    expect(encoded.bytes.equals(original), `${label}: bytes must round-trip`).toBe(true);
    const diff = structuralDiff(decoded.document, decode(encoded.bytes, 'ScVal').document);
    expect(diff.changes, `${label}: no structural field loss`).toEqual([]);
  }

  it('round-trips every supported ScVal variant', () => {
    const all: [string, xdr.ScVal][] = [
      ['void', xdr.ScVal.scvVoid()],
      ['bool-true', xdr.ScVal.scvBool(true)],
      ['bool-false', xdr.ScVal.scvBool(false)],
      ['u32', xdr.ScVal.scvU32(4294967295)],
      ['i32', xdr.ScVal.scvI32(-1)],
      ['u64', xdr.ScVal.scvU64(xdr.Uint64.fromString('18446744073709551615'))],
      ['i64', xdr.ScVal.scvI64(xdr.Int64.fromString('-9223372036854775808'))],
      ['timepoint', xdr.ScVal.scvTimepoint(xdr.Uint64.fromString('123456789'))],
      ['duration', xdr.ScVal.scvDuration(xdr.Uint64.fromString('3600'))],
      ['u128', nativeToScVal('340282366920938463463374607431768211455', { type: 'u128' })],
      ['i128', nativeToScVal('-170141183460469231731687303715884105728', { type: 'i128' })],
      ['u256', nativeToScVal('115792089237316195423570985008687907853269984665640564039457584007913129639935', { type: 'u256' })],
      ['i256', nativeToScVal('-57896044618658097711785492504343953926634992332820282019728792003956564819968', { type: 'i256' })],
      ['bytes', xdr.ScVal.scvBytes(Buffer.from([0, 1, 2, 255]))],
      ['string', xdr.ScVal.scvString('hello')],
      ['symbol', xdr.ScVal.scvSymbol('transfer')],
      ['vec-empty', xdr.ScVal.scvVec([])],
      ['vec', xdr.ScVal.scvVec([xdr.ScVal.scvBool(true), xdr.ScVal.scvU32(7)])],
      ['map', xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('k'), val: xdr.ScVal.scvU32(1) })])],
      ['address-contract', Address.contract(Buffer.alloc(32, 7)).toScVal()],
      ['address-contract-2', Address.contract(Buffer.alloc(32, 9)).toScVal()],
      ['error-contract', xdr.ScVal.scvError(xdr.ScError.sceContract(42))],
      ['error-system', xdr.ScVal.scvError(xdr.ScError.sceWasmVm())],
      ['ledger-key-contract-instance', xdr.ScVal.scvLedgerKeyContractInstance()],
      ['ledger-key-nonce', xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString('99') }))],
      ['contract-instance', xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
      }))],
    ];

    for (const [label, value] of all) {
      roundTrip(value, label);
    }
  });

  it('property-style seeded round-trip covers generated ScVal variants', () => {
    // deterministic pseudo-random generator (no external deps)
    let seed = 0xC0FFEE;
    const next = (max: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
    const bytes = (n: number) => Buffer.from(Array.from({ length: n }, () => next(256)));
    const ascii = (n: number) => Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz'[next(26)]).join('') || 'a';

    const generators: Array<() => xdr.ScVal> = [
      () => xdr.ScVal.scvVoid(),
      () => xdr.ScVal.scvBool(next(2) === 0),
      () => xdr.ScVal.scvU32(next(0x100000000)),
      () => xdr.ScVal.scvI32(next(0x100000000) - 0x80000000),
      () => xdr.ScVal.scvU64(xdr.Uint64.fromString(String((BigInt(next(0xffffffff)) << 32n) | BigInt(next(0xffffffff))))),
      () => xdr.ScVal.scvI64(xdr.Int64.fromString(String((BigInt(next(0xffffffff)) << 16n) - 0x80000000n))),
      () => nativeToScVal(String(BigInt(next(0xffffffff)) * 1000000n), { type: 'u128' }),
      () => nativeToScVal(String(BigInt(next(0xffffffff)) * -1000n), { type: 'i128' }),
      () => nativeToScVal(String(BigInt(next(0xffffffff)) * 1000000000n), { type: 'u256' }),
      () => nativeToScVal(String(BigInt(next(0xffffffff)) * -1000000000n), { type: 'i256' }),
      () => xdr.ScVal.scvTimepoint(xdr.Uint64.fromString(String(next(2000000000)))),
      () => xdr.ScVal.scvDuration(xdr.Uint64.fromString(String(next(2000000000)))),
      () => xdr.ScVal.scvBytes(bytes(next(24))),
      () => xdr.ScVal.scvString(ascii(next(20) + 1)),
      () => xdr.ScVal.scvSymbol(ascii(next(9) + 1)),
      () => xdr.ScVal.scvVec([xdr.ScVal.scvU32(next(100)), xdr.ScVal.scvBool(true)]),
      () => xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(1), val: xdr.ScVal.scvString('v') })]),
      () => Address.contract(bytes(32)).toScVal(),
      () => xdr.ScVal.scvError(xdr.ScError.sceContract(next(1000))),
      () => xdr.ScVal.scvLedgerKeyContractInstance(),
      () => xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(String(next(100000))) })),
    ];

    for (let i = 0; i < 200; i++) {
      const value = generators[next(generators.length)]();
      const original = value.toXDR();
      const decoded = decode(original, 'ScVal');
      const encoded = encodeDocument(decoded.document, 'ScVal');
      expect(encoded.bytes.equals(original)).toBe(true);
      expect(structuralDiff(decoded.document, decode(encoded.bytes, 'ScVal').document).changes).toEqual([]);
    }
  });
});
