/**
 * WASM module section types and section walker.
 */

import { WasmParseError, readULEB128 } from './binary-reader';

export const MAX_SECTIONS = 256;
export const MAX_EXPORTS = 10000;
export const MAX_TYPES = 10000;
export const MAX_PARAMS = 1024;
export const MAX_RESULTS = 1024;
export const MAX_NAME_BYTES = 4096;
export const MAX_NAME_ENTRIES = 10000;
export const MAX_CUSTOM_SUBSECTIONS = 64;
// Aggregate cap on params+results across all types in one module. Each entry is
// a JS number in an array, so this bounds parser memory independent of input size.
export const MAX_TYPE_FIELDS = 100_000;
// Highest valid WASM section id (DataCount).
export const MAX_SECTION_ID = 12;

export enum SectionId {
    Custom = 0,
    Type = 1,
    Import = 2,
    Function = 3,
    Table = 4,
    Memory = 5,
    Global = 6,
    Export = 7,
    Start = 8,
    Element = 9,
    Code = 10,
    Data = 11,
    DataCount = 12,
}

export interface WasmSection {
    id: SectionId;
    name: string; // for custom sections
    start: number;
    size: number;
    data: Uint8Array;
}

export interface WasmModule {
    magic: number;
    version: number;
    sections: WasmSection[];
}

function readUlebBounded(buffer: Uint8Array, offset: number, max: number, what: string): { value: number; offset: number } {
    const { value, offset: next } = readULEB128(buffer, offset);
    if (value > max) {
        throw new WasmParseError('WASM_COUNT_LIMIT', `${what}: ${value} exceeds limit ${max}`);
    }
    return { value, offset: next };
}

/**
 * Parses the WASM module header (magic + version).
 */
export function parseModuleHeader(buffer: Uint8Array, offset: number = 0): { module: WasmModule; offset: number } {
    if (offset + 8 > buffer.length) {
        throw new WasmParseError('WASM_TRUNCATED', 'Module header: buffer too small');
    }

    const magic = buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16) | ((buffer[offset + 3] << 24) >>> 0);
    if ((magic >>> 0) !== 0x6d736100) { // '\0asm'
        throw new WasmParseError('WASM_INVALID_FORMAT', `Invalid magic number: 0x${(magic >>> 0).toString(16)}`);
    }

    const version = buffer[offset + 4] | (buffer[offset + 5] << 8) | (buffer[offset + 6] << 16) | ((buffer[offset + 7] << 24) >>> 0);
    if ((version >>> 0) !== 1) {
        throw new WasmParseError('WASM_INVALID_FORMAT', `Unsupported WASM version: ${version >>> 0}`);
    }

    return {
        module: {
            magic: magic >>> 0,
            version: version >>> 0,
            sections: [],
        },
        offset: offset + 8,
    };
}

/**
 * Walks through all sections in the module.
 * Returns array of sections with their parsed data.
 */
export function walkSections(buffer: Uint8Array, offset: number): WasmSection[] {
    const sections: WasmSection[] = [];

    while (offset < buffer.length) {
        if (sections.length >= MAX_SECTIONS) {
            throw new WasmParseError('WASM_SECTION_LIMIT', `Section count exceeds limit ${MAX_SECTIONS}`);
        }
        // Read section id
        if (offset >= buffer.length) break;
        const sectionIdOffset = offset;
        const sectionId = buffer[offset++];
        if (sectionId > MAX_SECTION_ID) {
            throw new WasmParseError(
                'WASM_INVALID_FORMAT',
                `Unknown section id ${sectionId} at offset ${sectionIdOffset} (max ${MAX_SECTION_ID})`,
            );
        }

        // Read section size (ULEB128)
        const sizeRes = readULEB128(buffer, offset);
        const size = sizeRes.value;
        offset = sizeRes.offset;

        const start = offset;

        if (size > buffer.length - offset) {
            throw new WasmParseError('WASM_TRUNCATED', `Section ${sectionId}: size ${size} exceeds buffer bounds`);
        }

        const data = buffer.slice(offset, offset + size);
        offset += size;

        let name = '';
        if (sectionId === SectionId.Custom) {
            // Custom sections have a name prefix.
            const nameLenRes = readUlebBounded(data, 0, MAX_NAME_BYTES, 'Custom section name length');
            const nameLen = nameLenRes.value;
            const nameOffset = nameLenRes.offset;
            if (nameOffset + nameLen > data.length) {
                throw new WasmParseError(
                    'WASM_TRUNCATED',
                    `Custom section name: length ${nameLen} exceeds section data size ${data.length}`,
                );
            }
            name = new TextDecoder().decode(data.slice(nameOffset, nameOffset + nameLen));
        }

        sections.push({
            id: sectionId as SectionId,
            name,
            start,
            size,
            data,
        });
    }

    return sections;
}

/**
 * Parses the export section and returns exported functions.
 */
export interface ExportEntry {
    name: string;
    kind: number; // 0=func, 1=table, 2=mem, 3=global
    index: number;
}

export function parseExportSection(data: Uint8Array): ExportEntry[] {
    const exports: ExportEntry[] = [];
    let offset = 0;

    const countRes = readUlebBounded(data, offset, MAX_EXPORTS, 'Export count');
    const count = countRes.value;
    offset = countRes.offset;

    for (let i = 0; i < count; i++) {
        const nameLenRes = readUlebBounded(data, offset, MAX_NAME_BYTES, 'Export name length');
        const nameLen = nameLenRes.value;
        offset = nameLenRes.offset;

        if (offset + nameLen > data.length) {
            throw new WasmParseError('WASM_TRUNCATED', 'Export name: buffer underflow');
        }
        const name = new TextDecoder().decode(data.slice(offset, offset + nameLen));
        offset += nameLen;

        if (offset >= data.length) {
            throw new WasmParseError('WASM_TRUNCATED', 'Export kind: buffer underflow');
        }
        const kind = data[offset++];

        const indexRes = readULEB128(data, offset);
        offset = indexRes.offset;

        exports.push({ name, kind, index: indexRes.value });
    }

    return exports;
}

/**
 * Parses the function type section.
 */
export interface FuncType {
    params: number[]; // valtype codes
    results: number[]; // valtype codes
}

function readValtype(data: Uint8Array, offset: number, what: string): number {
    if (offset >= data.length) {
        throw new WasmParseError('WASM_TRUNCATED', `${what}: buffer underflow`);
    }
    const valtype = data[offset];
    switch (valtype) {
        case 0x7f: // i32
        case 0x7e: // i64
        case 0x7d: // f32
        case 0x7c: // f64
        case 0x7b: // v128
        case 0x70: // funcref
        case 0x6f: // externref
            return valtype;
        default:
            throw new WasmParseError(
                'WASM_INVALID_FORMAT',
                `${what}: invalid valtype 0x${valtype.toString(16)} at offset ${offset}`,
            );
    }
}

export function parseTypeSection(data: Uint8Array): FuncType[] {
    const types: FuncType[] = [];
    let offset = 0;
    let totalFields = 0;

    const countRes = readUlebBounded(data, offset, MAX_TYPES, 'Type count');
    const count = countRes.value;
    offset = countRes.offset;

    for (let i = 0; i < count; i++) {
        if (offset >= data.length) {
            throw new WasmParseError('WASM_TRUNCATED', 'Type form: buffer underflow');
        }
        const form = data[offset++];
        if (form !== 0x60) {
            throw new WasmParseError('WASM_INVALID_FORMAT', `Type ${i}: invalid form 0x${form.toString(16)}`);
        }

        const paramCountRes = readUlebBounded(data, offset, MAX_PARAMS, `Type ${i} param count`);
        let paramCount = paramCountRes.value;
        offset = paramCountRes.offset;

        const params: number[] = [];
        for (let j = 0; j < paramCount; j++) {
            params.push(readValtype(data, offset, `Type ${i} param ${j}`));
            offset++;
        }

        const resultCountRes = readUlebBounded(data, offset, MAX_RESULTS, `Type ${i} result count`);
        const resultCount = resultCountRes.value;
        offset = resultCountRes.offset;

        if (totalFields + paramCount + resultCount > MAX_TYPE_FIELDS) {
            throw new WasmParseError(
                'WASM_COUNT_LIMIT',
                `Type ${i}: total param/result entries ${totalFields + paramCount + resultCount} exceeds limit ${MAX_TYPE_FIELDS}`,
            );
        }
        totalFields += paramCount + resultCount;

        const results: number[] = [];
        for (let j = 0; j < resultCount; j++) {
            results.push(readValtype(data, offset, `Type ${i} result ${j}`));
            offset++;
        }

        types.push({ params, results });
    }

    return types;
}

/**
 * Parses custom "name" subsection for function names.
 */
export interface NameMap {
    moduleName?: string;
    functionNames: Map<number, string>;
}

export function parseNameSection(data: Uint8Array): NameMap {
    const result: NameMap = { functionNames: new Map() };
    let offset = 0;
    let subsections = 0;
    let totalNameEntries = 0;

    while (offset < data.length) {
        if (subsections++ >= MAX_CUSTOM_SUBSECTIONS) {
            throw new WasmParseError('WASM_SECTION_LIMIT', `Name section subsection count exceeds limit ${MAX_CUSTOM_SUBSECTIONS}`);
        }
        if (offset >= data.length) break;
        const subsectionType = data[offset++];

        let size: number;
        try {
            const sizeRes = readULEB128(data, offset);
            size = sizeRes.value;
            offset = sizeRes.offset;
        } catch (e) {
            if (e instanceof WasmParseError && (e.code === 'WASM_COUNT_LIMIT' || e.code === 'WASM_SIZE_LIMIT' || e.code === 'WASM_SECTION_LIMIT')) throw e;
            return result;
        }

        if (offset + size > data.length) {
            // malformed/truncated custom section: ignore rather than crash
            return result;
        }

        const subData = data.slice(offset, offset + size);
        offset += size;

        try {
            if (subsectionType === 1) { // function names
                let subOffset = 0;
                const countRes = readUlebBounded(subData, subOffset, MAX_NAME_ENTRIES, 'Function name count');
                const count = countRes.value;
                subOffset = countRes.offset;
                if (totalNameEntries + count > MAX_NAME_ENTRIES) {
                    throw new WasmParseError(
                        'WASM_COUNT_LIMIT',
                        `Name section: total function name entries ${totalNameEntries + count} exceeds limit ${MAX_NAME_ENTRIES}`,
                    );
                }
                totalNameEntries += count;

                for (let i = 0; i < count; i++) {
                    const funcIdxRes = readULEB128(subData, subOffset);
                    subOffset = funcIdxRes.offset;

                    const nameLenRes = readUlebBounded(subData, subOffset, MAX_NAME_BYTES, 'Function name length');
                    const nameLen = nameLenRes.value;
                    subOffset = nameLenRes.offset;

                    if (subOffset + nameLen > subData.length) {
                        throw new WasmParseError('WASM_TRUNCATED', 'Function name: buffer underflow');
                    }
                    const name = new TextDecoder().decode(subData.slice(subOffset, subOffset + nameLen));
                    subOffset += nameLen;
                    result.functionNames.set(funcIdxRes.value, name);
                }
            } else if (subsectionType === 0) { // module name
                let subOffset = 0;
                const nameLenRes = readUlebBounded(subData, subOffset, MAX_NAME_BYTES, 'Module name length');
                const nameLen = nameLenRes.value;
                subOffset = nameLenRes.offset;

                if (subOffset + nameLen > subData.length) {
                    throw new WasmParseError('WASM_TRUNCATED', 'Module name: buffer underflow');
                }
                result.moduleName = new TextDecoder().decode(subData.slice(subOffset, subOffset + nameLen));
            }
        } catch (e) {
            if (e instanceof WasmParseError && (e.code === 'WASM_COUNT_LIMIT' || e.code === 'WASM_SIZE_LIMIT' || e.code === 'WASM_SECTION_LIMIT')) throw e;
            // Tolerate malformed name payloads; name map is best-effort.
            return result;
        }
    }

    return result;
}
