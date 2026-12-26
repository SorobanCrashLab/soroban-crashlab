import { describe, it, expect, vi } from 'vitest';
/**
 * Hostile corpus tests for WASM parser.
 * Mutation-generated garbage binaries - parser must return clean typed errors, never throw.
 */

import {
    parseContractWasm,
    parseContractWasmFile,
    MAX_MODULE_SIZE,
    MAX_SECTIONS,
    MAX_EXPORTS,
    MAX_TYPE_FIELDS,
    MAX_NAME_ENTRIES,
    proposeFuzzTargets,
    type ParsedContract,
} from './index';
import {
    readULEB128,
    readSLEB128,
    readString,
    readBytes,
    readU32,
    readU64,
    readByte,
    WasmParseError,
    MAX_STRING_BYTES,
    MAX_BYTES_ALLOC,
} from './binary-reader';

describe('WASM binary reader primitives', () => {
    describe('readULEB128', () => {
        it('decodes small values', () => {
            expect(readULEB128(new Uint8Array([0x00]), 0)).toEqual({ value: 0, offset: 1 });
            expect(readULEB128(new Uint8Array([0x7f]), 0)).toEqual({ value: 127, offset: 1 });
        });

        it('decodes multi-byte values', () => {
            // 128 = 0x80 0x01
            expect(readULEB128(new Uint8Array([0x80, 0x01]), 0)).toEqual({ value: 128, offset: 2 });
            // 16384 = 0x80 0x80 0x01
            expect(readULEB128(new Uint8Array([0x80, 0x80, 0x01]), 0)).toEqual({ value: 16384, offset: 3 });
        });

        it('throws on truncated input', () => {
            expect(() => readULEB128(new Uint8Array([0x80]), 0)).toThrow('ULEB128: unexpected end of buffer');
        });

        it('throws on overflow', () => {
            // 10 bytes all with high bit set = overflow
            const buf = new Uint8Array(10).fill(0x80);
            buf[9] = 0x01;
            expect(() => readULEB128(buf, 0)).toThrow('ULEB128: integer overflow');
        });
    });

    describe('readSLEB128', () => {
        it('decodes positive values', () => {
            expect(readSLEB128(new Uint8Array([0x00]), 0)).toEqual({ value: 0, offset: 1 });
            expect(readSLEB128(new Uint8Array([0x7f]), 0)).toEqual({ value: -1, offset: 1 });
        });

        it('decodes negative values', () => {
            // -1 = 0x7f
            expect(readSLEB128(new Uint8Array([0x7f]), 0)).toEqual({ value: -1, offset: 1 });
            // -128 = 0x80 0x7f
            expect(readSLEB128(new Uint8Array([0x80, 0x7f]), 0)).toEqual({ value: -128, offset: 2 });
        });

        it('throws on overflow', () => {
            const buf = new Uint8Array(10).fill(0x80);
            buf[9] = 0x01;
            expect(() => readSLEB128(buf, 0)).toThrow('SLEB128: integer overflow');
        });
    });

    describe('readString', () => {
        it('reads empty string', () => {
            expect(readString(new Uint8Array([0x00]), 0)).toEqual({ value: '', offset: 1 });
        });

        it('reads simple string', () => {
            const buf = new Uint8Array([0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f]); // "hello"
            expect(readString(buf, 0)).toEqual({ value: 'hello', offset: 6 });
        });

        it('throws on underflow', () => {
            const buf = new Uint8Array([0x05, 0x68, 0x65]); // claims 5 bytes, only 2
            expect(() => readString(buf, 0)).toThrow('String: buffer underflow');
        });
    });

    describe('readBytes', () => {
        it('reads empty bytes', () => {
            const { value, offset } = readBytes(new Uint8Array([0x00]), 0);
            expect(value).toEqual(new Uint8Array(0));
            expect(offset).toBe(1);
        });

        it('reads bytes', () => {
            const buf = new Uint8Array([0x03, 0x01, 0x02, 0x03]);
            const { value, offset } = readBytes(buf, 0);
            expect(value).toEqual(new Uint8Array([1, 2, 3]));
            expect(offset).toBe(4);
        });

        it('throws on underflow', () => {
            const buf = new Uint8Array([0x05, 0x01, 0x02]);
            expect(() => readBytes(buf, 0)).toThrow('Bytes: buffer underflow');
        });
    });

    describe('readU32', () => {
        it('reads little-endian u32', () => {
            const buf = new Uint8Array([0x78, 0x56, 0x34, 0x12]); // 0x12345678
            expect(readU32(buf, 0)).toEqual({ value: 0x12345678, offset: 4 });
        });

        it('throws on underflow', () => {
            expect(() => readU32(new Uint8Array([1, 2, 3]), 0)).toThrow('U32: buffer underflow');
        });
    });

    describe('readU64', () => {
        it('reads little-endian u64 within safe range', () => {
            const buf = new Uint8Array([0x78, 0x56, 0x34, 0x12, 0x00, 0x00, 0x00, 0x00]);
            expect(readU64(buf, 0)).toEqual({ value: 0x12345678, offset: 8 });
        });

        it('throws on overflow beyond MAX_SAFE_INTEGER', () => {
            const buf = new Uint8Array(8).fill(0xff);
            expectWasmError(
                () => readU64(buf, 0),
                'WASM_OVERFLOW',
                /U64: value exceeds MAX_SAFE_INTEGER/,
            );
        });

        it('throws on underflow', () => {
            expect(() => readU64(new Uint8Array(4), 0)).toThrow('U64: buffer underflow');
        });
    });

    describe('readByte', () => {
        it('reads single byte', () => {
            expect(readByte(new Uint8Array([0x42]), 0)).toEqual({ value: 0x42, offset: 1 });
        });

        it('throws on empty buffer', () => {
            expect(() => readByte(new Uint8Array(0), 0)).toThrow('Byte: buffer underflow');
        });
    });
});

describe('WASM module parser - hostile corpus', () => {
    it('rejects empty buffer', () => {
        expect(() => parseContractWasm(new Uint8Array(0))).toThrow('Module header: buffer too small');
    });

    it('rejects invalid magic', () => {
        const buf = new Uint8Array([0x01, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        expect(() => parseContractWasm(buf)).toThrow('Invalid magic number');
    });

    it('rejects unsupported version', () => {
        const buf = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]);
        expect(() => parseContractWasm(buf)).toThrow('Unsupported WASM version');
    });

    it('rejects module exceeding 16MB', () => {
        const buf = new Uint8Array(MAX_MODULE_SIZE + 1);
        buf[0] = 0x00; buf[1] = 0x61; buf[2] = 0x73; buf[3] = 0x6d;
        buf[4] = 0x01; buf[5] = 0x00; buf[6] = 0x00; buf[7] = 0x00;
        expect(() => parseContractWasm(buf)).toThrow('exceeds');
    });

    it('handles truncated module header', () => {
        expect(() => parseContractWasm(new Uint8Array([0x00, 0x61, 0x73]))).toThrow('Module header: buffer too small');
    });

    it('handles truncated section size', () => {
        // Valid header + section id but truncated size
        const buf = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x07, 0x80]);
        expect(() => parseContractWasm(buf)).toThrow();
    });

    it('handles section size exceeding buffer', () => {
        const buf = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x07, 0x05, 0x01, 0x02]);
        expect(() => parseContractWasm(buf)).toThrow('exceeds buffer bounds');
    });

    it('handles truncated export section', () => {
        // Valid header + export section with count but no entries
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // header
            0x07, 0x03, 0x01, 0x00, // export section, size=3, count=1, then truncated
        ]);
        expect(() => parseContractWasm(buf)).toThrow();
    });

    it('handles truncated type section', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x01, 0x04, 0x01, 0x60, 0x02, // type section, size=4, count=1, func form, 2 params... truncated
        ]);
        expect(() => parseContractWasm(buf)).toThrow();
    });

    it('handles truncated custom name section', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x00, 0x07, 0x04, 0x6e, 0x61, 0x6d, 0x65, // custom section "name"
            0x01, 0x00, // subsection type 1 (func names), size 0 - truncated
        ]);
        // Should not throw, just return empty name map
        const result = parseContractWasm(buf);
        expect(result).toBeDefined();
    });

    it('handles malformed LEB128 in export count', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x07, 0x02, 0x80, 0x80, 0x80, 0x80, 0x80, // export section, overflow count
        ]);
        expect(() => parseContractWasm(buf)).toThrow();
    });

    it('handles zero exports gracefully', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x07, 0x01, 0x00, // export section, count=0
        ]);
        const result = parseContractWasm(buf);
        expect(result.exportedFunctions).toEqual([]);
    });

    it('handles export with unknown kind', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x07, 0x07, 0x01, 0x03, 0x66, 0x6f, 0x6f, 0x05, 0x00, // export section, kind=5 (invalid)
        ]);
        const result = parseContractWasm(buf);
        // Should filter out non-function exports
        expect(result.exportedFunctions).toEqual([]);
    });

    it('handles multiple sections out of order', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x07, 0x01, 0x00, // export section first
            0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type section second
        ]);
        const result = parseContractWasm(buf);
        expect(result.types).toHaveLength(1);
    });

    it('handles very large section count', () => {
        // Many sections - stress test walker
        let buf = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        // Add 100 empty custom sections
        for (let i = 0; i < 100; i++) {
            const section = new Uint8Array([0x00, 0x01, 0x00]); // custom, size 1, empty name
            buf = new Uint8Array([...buf, ...section]);
        }
        const result = parseContractWasm(buf);
        expect(result.module.sections.length).toBe(100);
    });

    it('handles name subsection with truncated function name', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x00, 0x0c, 0x04, 0x6e, 0x61, 0x6d, 0x65, // custom "name"
            0x01, 0x05, // func names subsection, size 5
            0x01, 0x03, 0x66, 0x6f, 0x6f, // count=1, func idx=1, name 'foo'
        ]);
        // Should not throw
        const result = parseContractWasm(buf);
        expect(result).toHaveProperty('module');
    });

    it('handles export index out of type section bounds', () => {
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x07, 0x07, 0x01, 0x03, 0x66, 0x6f, 0x6f, 0x00, 0x05, // export func idx 5
            0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type section with only 1 type
        ]);
        const result = parseContractWasm(buf);
        // Should handle gracefully - empty type fallback
        expect(result).toHaveProperty('exportedFunctions');
    });
});

describe('Fuzz target proposer', () => {
    it('generates descriptors for exported functions', () => {
        
        // Create a mock parsed contract
        const mockContract = {
            exportedFunctions: [
                {
                    name: 'transfer',
                    exportIndex: 0,
                    funcIndex: 0,
                    paramTypes: [0x7f, 0x7f, 0x7e], // i32, i32, i64
                    resultTypes: [0x7f],
                    paramNames: ['from', 'to', 'amount'],
                },
            ],
        };
        
        const targets = proposeFuzzTargets(mockContract as unknown as ParsedContract);
        expect(targets).toHaveLength(1);
        expect(targets[0].method).toBe('transfer');
        expect(targets[0].argTemplates).toHaveLength(3);
        expect(targets[0].argTemplates[0].type).toBe('i32');
        expect(targets[0].argTemplates[1].type).toBe('i32');
        expect(targets[0].argTemplates[2].type).toBe('i64');
        expect(targets[0].argTemplates.every(a => a.isGuess)).toBe(true);
    });

    it('handles functions with no params', () => {
        
        const mockContract = {
            exportedFunctions: [
                {
                    name: 'get_balance',
                    exportIndex: 0,
                    funcIndex: 0,
                    paramTypes: [],
                    resultTypes: [0x7f],
                    paramNames: [],
                },
            ],
        };
        
        const targets = proposeFuzzTargets(mockContract as unknown as ParsedContract);
        expect(targets[0].argTemplates).toHaveLength(0);
    });

    it('handles all valtype codes', () => {
        
        const mockContract = {
            exportedFunctions: [
                {
                    name: 'test_all',
                    exportIndex: 0,
                    funcIndex: 0,
                    paramTypes: [0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f],
                    resultTypes: [],
                    paramNames: [],
                },
            ],
        };
        
        const targets = proposeFuzzTargets(mockContract as unknown as ParsedContract);
        expect(targets[0].argTemplates).toHaveLength(7);
        const types = targets[0].argTemplates.map(a => a.type);
        expect(types).toEqual(['i32', 'i64', 'f32', 'f64', 'v128', 'funcref', 'externref']);
    });
});
describe('WASM parser - adversarial size/count limits', () => {
    it('rejects oversized module with structured error', () => {
        const buf = new Uint8Array(MAX_MODULE_SIZE + 1);
        buf[0] = 0x00; buf[1] = 0x61; buf[2] = 0x73; buf[3] = 0x6d;
        buf[4] = 0x01; buf[5] = 0x00; buf[6] = 0x00; buf[7] = 0x00;
        try {
            parseContractWasm(buf);
            throw new Error('expected parse to fail');
        } catch (e: any) {
            expect(e.name).toBe('WasmParseError');
            expect(e.code).toBe('WASM_SIZE_LIMIT');
            expect(e.message).toMatch(/exceeds/);
        }
    });

    it('rejects section count above limit', () => {
        // header + 300 empty custom sections
        let buf: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
        for (let i = 0; i < 300; i++) {
            buf.push(0x00, 0x01, 0x00); // custom, size 1, empty name
        }
        expect(() => parseContractWasm(new Uint8Array(buf))).toThrow(/Section count exceeds limit/);
    });

    it('rejects export count that would allocate unbounded memory', () => {
        // export section declares huge count but no data
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x07, 0x05, 0xff, 0xff, 0xff, 0xff, 0x0f, // section id 7, size 5, count = u32 max-ish LEB
        ]);
        expect(() => parseContractWasm(buf)).toThrow(/exceeds limit|overflow|underflow|buffer/);
    });

    it('rejects absurd type param count before allocation', () => {
        // type section: count 1, form func, param count huge
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x01, 0x08, 0x01, 0x60, 0xff, 0xff, 0xff, 0xff, 0x0f, 0x00,
        ]);
        expect(() => parseContractWasm(buf)).toThrow(/exceeds limit|overflow|underflow|buffer/);
    });

    it('rejects oversized export name length claim', () => {
        // export section: count 1, name length huge
        const buf = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x07, 0x06, 0x01, 0xff, 0xff, 0xff, 0xff, 0x0f,
        ]);
        expect(() => parseContractWasm(buf)).toThrow(/exceeds limit|overflow|underflow|buffer/);
    });
});

function uleb(value: number): number[] {
    const out: number[] = [];
    let n = value >>> 0;
    do {
        let byte = n & 0x7f;
        n >>>= 7;
        if (n !== 0) byte |= 0x80;
        out.push(byte);
    } while (n !== 0);
    return out;
}

const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

function section(id: number, data: number[]): number[] {
    return [id, ...uleb(data.length), ...data];
}

function wasmModule(sections: number[][]): Uint8Array {
    const bytes: number[] = [...WASM_HEADER];
    for (const s of sections) bytes.push(...s);
    return new Uint8Array(bytes);
}

function expectWasmError(fn: () => unknown, code: string, pattern: RegExp): void {
    try {
        fn();
        throw new Error('expected parse to fail');
    } catch (e) {
        expect(e).toBeInstanceOf(WasmParseError);
        const err = e as WasmParseError;
        expect(err.name).toBe('WasmParseError');
        expect(err.code).toBe(code);
        expect(err.message).toMatch(pattern);
    }
}

describe('WASM parser - pathological corpus and bounded memory', () => {
    it('rejects unknown section ids with an actionable structured error', () => {
        expectWasmError(
            () => parseContractWasm(wasmModule([section(13, [0x00])])),
            'WASM_INVALID_FORMAT',
            /Unknown section id 13 at offset 8/,
        );
    });

    it('reports the section-count limit with a structured error', () => {
        const sections: number[][] = [];
        for (let i = 0; i < MAX_SECTIONS; i++) sections.push(section(0, [0x00]));
        expect(parseContractWasm(wasmModule(sections)).module.sections).toHaveLength(MAX_SECTIONS);
        sections.push(section(0, [0x00]));
        expectWasmError(
            () => parseContractWasm(wasmModule(sections)),
            'WASM_SECTION_LIMIT',
            new RegExp(`Section count exceeds limit ${MAX_SECTIONS}`),
        );
    });

    it('rejects a custom section name that exceeds its section data', () => {
        expectWasmError(
            () => parseContractWasm(wasmModule([section(0, [0x05, 0x61, 0x62])])),
            'WASM_TRUNCATED',
            /Custom section name: length 5 exceeds section data size 3/,
        );
    });

    it('rejects an export count above MAX_EXPORTS before allocating entries', () => {
        expectWasmError(
            () => parseContractWasm(wasmModule([section(7, uleb(MAX_EXPORTS + 1))])),
            'WASM_COUNT_LIMIT',
            new RegExp(`Export count: ${MAX_EXPORTS + 1} exceeds limit ${MAX_EXPORTS}`),
        );
    });

    it('rejects a truncated export table that declares the maximum count', () => {
        expectWasmError(
            () => parseContractWasm(wasmModule([section(7, [...uleb(MAX_EXPORTS), 1])])),
            'WASM_TRUNCATED',
            /Export name: buffer underflow/,
        );
    });

    it('rejects aggregate type params/results above MAX_TYPE_FIELDS', () => {
        const paramsPerType = 1024;
        const typeCount = Math.ceil(MAX_TYPE_FIELDS / paramsPerType) + 1;
        const typeData: number[] = [...uleb(typeCount)];
        for (let i = 0; i < typeCount; i++) {
            typeData.push(0x60, ...uleb(paramsPerType));
            for (let j = 0; j < paramsPerType; j++) typeData.push(0x7f);
            typeData.push(0x00);
        }
        const failingIndex = Math.floor(MAX_TYPE_FIELDS / paramsPerType);
        expectWasmError(
            () => parseContractWasm(wasmModule([section(1, typeData)])),
            'WASM_COUNT_LIMIT',
            new RegExp(`Type ${failingIndex}: total param/result entries \\d+ exceeds limit ${MAX_TYPE_FIELDS}`),
        );
    });

    it('rejects invalid valtypes with type and offset details', () => {
        expectWasmError(
            () => parseContractWasm(wasmModule([section(1, [0x01, 0x60, 0x01, 0x55, 0x00])])),
            'WASM_INVALID_FORMAT',
            /Type 0 param 0: invalid valtype 0x55 at offset 3/,
        );
    });

    it('rejects cumulative name entries across name subsections', () => {
        const entries = Math.floor(MAX_NAME_ENTRIES / 2) + 1;
        const subsectionPayload: number[] = [...uleb(entries)];
        for (let i = 0; i < entries; i++) subsectionPayload.push(0x00, 0x00);
        const subsection = [0x01, ...uleb(subsectionPayload.length), ...subsectionPayload];
        const nameData = [0x04, 0x6e, 0x61, 0x6d, 0x65, ...subsection, ...subsection];
        expectWasmError(
            () => parseContractWasm(wasmModule([section(0, nameData)])),
            'WASM_COUNT_LIMIT',
            new RegExp(`total function name entries ${entries * 2} exceeds limit ${MAX_NAME_ENTRIES}`),
        );
    });

    it('parses valid custom name subsections after the custom section prefix', () => {
        const namePayload = [0x01, 0x00, 0x03, 0x66, 0x6f, 0x6f]; // count=1, func idx 0 -> "foo"
        const nameSection = [0x04, 0x6e, 0x61, 0x6d, 0x65, 0x01, ...uleb(namePayload.length), ...namePayload];
        const result = parseContractWasm(wasmModule([section(0, nameSection)]));
        expect(result.nameMap.functionNames.get(0)).toBe('foo');
    });

    it('rejects oversized string and byte claims with structured size errors', () => {
        expectWasmError(
            () => readString(new Uint8Array(uleb(MAX_STRING_BYTES + 1)), 0),
            'WASM_SIZE_LIMIT',
            new RegExp(`String: length ${MAX_STRING_BYTES + 1} exceeds limit ${MAX_STRING_BYTES}`),
        );
        expectWasmError(
            () => readBytes(new Uint8Array(uleb(MAX_BYTES_ALLOC + 1)), 0),
            'WASM_SIZE_LIMIT',
            new RegExp(`Bytes: length ${MAX_BYTES_ALLOC + 1} exceeds limit ${MAX_BYTES_ALLOC}`),
        );
    });

    it('rejects oversized uploads before reading the file into memory', async () => {
        const arrayBuffer = vi.fn();
        const file = { size: MAX_MODULE_SIZE + 1, arrayBuffer } as unknown as File;
        await expect(parseContractWasmFile(file)).rejects.toMatchObject({
            name: 'WasmParseError',
            code: 'WASM_SIZE_LIMIT',
        });
        expect(arrayBuffer).not.toHaveBeenCalled();
    });

    it('keeps heap growth bounded across repeated pathological parses', () => {
        const paramsPerType = 1024;
        const typeData: number[] = [...uleb(Math.ceil(MAX_TYPE_FIELDS / paramsPerType) + 1)];
        for (let i = 0; i < Math.ceil(MAX_TYPE_FIELDS / paramsPerType) + 1; i++) {
            typeData.push(0x60, ...uleb(paramsPerType));
            for (let j = 0; j < paramsPerType; j++) typeData.push(0x7f);
            typeData.push(0x00);
        }
        const corpus: Array<[Uint8Array, string]> = [
            [wasmModule([section(1, typeData)]), 'WASM_COUNT_LIMIT'],
            [wasmModule([section(7, [...uleb(MAX_EXPORTS), 1])]), 'WASM_TRUNCATED'],
            [wasmModule([section(7, uleb(MAX_EXPORTS + 1))]), 'WASM_COUNT_LIMIT'],
            [wasmModule([section(13, [0x00])]), 'WASM_INVALID_FORMAT'],
        ];
        for (let round = 0; round < 25; round++) {
            for (const [buf, code] of corpus) {
                expectWasmError(() => parseContractWasm(buf), code, /exceeds|underflow|Unknown section|total param/);
            }
        }
        const before = process.memoryUsage().heapUsed;
        for (let round = 0; round < 25; round++) {
            for (const [buf, code] of corpus) {
                expectWasmError(() => parseContractWasm(buf), code, /exceeds|underflow|Unknown section|total param/);
            }
        }
        const growth = process.memoryUsage().heapUsed - before;
        expect(growth).toBeLessThan(24 * 1024 * 1024);
    });
});
