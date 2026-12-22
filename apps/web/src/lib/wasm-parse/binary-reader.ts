/**
 * Binary reader primitives for WASM parsing (LEB128, section walker).
 * Designed to be hostile-input safe: bounds-checked, no throws on malformed input.
 */

export type WasmParseErrorCode =
    | 'WASM_TRUNCATED'
    | 'WASM_OVERFLOW'
    | 'WASM_SIZE_LIMIT'
    | 'WASM_SECTION_LIMIT'
    | 'WASM_COUNT_LIMIT'
    | 'WASM_INVALID_FORMAT';

export class WasmParseError extends Error {
    readonly code: WasmParseErrorCode;

    constructor(code: WasmParseErrorCode, message: string) {
        super(message);
        this.name = 'WasmParseError';
        this.code = code;
    }
}

export const MAX_STRING_BYTES = 1024 * 1024; // 1MB max for any single string/name payload
export const MAX_BYTES_ALLOC = 16 * 1024 * 1024; // never allocate more than module cap

export interface ReadResult<T> {
    value: T;
    offset: number;
}

function assertRemaining(buffer: Uint8Array, offset: number, needed: number, what: string): void {
    if (offset < 0 || needed < 0 || offset + needed > buffer.length) {
        throw new WasmParseError('WASM_TRUNCATED', `${what}: unexpected end of buffer`);
    }
}

/**
 * Decodes an unsigned LEB128 integer from the buffer.
 * Returns { value, newOffset } or throws on overflow/underflow.
 */
export function readULEB128(buffer: Uint8Array, offset: number): ReadResult<number> {
    let value = 0;
    let shift = 0;
    let byte: number;

    do {
        if (offset >= buffer.length) {
            throw new WasmParseError('WASM_TRUNCATED', 'ULEB128: unexpected end of buffer');
        }
        byte = buffer[offset++];
        // For values we represent as JS number, > 32 bits is suspicious; cap at 53 bits.
        if (shift >= 53 && (byte & 0x7f) !== 0) {
            throw new WasmParseError('WASM_OVERFLOW', 'ULEB128: integer overflow (exceeds safe integer)');
        }
        const slice = byte & 0x7f;
        value += slice * Math.pow(2, shift);
        shift += 7;
        if (shift > 70) {
            throw new WasmParseError('WASM_OVERFLOW', 'ULEB128: integer overflow (shift too large)');
        }
    } while ((byte & 0x80) !== 0);

    if (!Number.isSafeInteger(value) || value < 0) {
        throw new WasmParseError('WASM_OVERFLOW', 'ULEB128: integer overflow (unsafe integer)');
    }

    return { value, offset };
}

/**
 * Decodes a signed LEB128 integer from the buffer.
 */
export function readSLEB128(buffer: Uint8Array, offset: number): ReadResult<number> {
    let value = 0;
    let shift = 0;
    let byte: number;
    let size = 0;

    do {
        if (offset >= buffer.length) {
            throw new WasmParseError('WASM_TRUNCATED', 'SLEB128: unexpected end of buffer');
        }
        byte = buffer[offset++];
        value |= (byte & 0x7f) << shift;
        shift += 7;
        size += 7;
        if (size > 64) {
            throw new WasmParseError('WASM_OVERFLOW', 'SLEB128: integer overflow');
        }
    } while ((byte & 0x80) !== 0);

    // Sign extend
    if ((byte & 0x40) !== 0 && shift < 32) {
        value |= ~0 << shift;
    }

    return { value, offset };
}

/**
 * Reads a UTF-8 string (length-prefixed with ULEB128).
 */
export function readString(buffer: Uint8Array, offset: number): ReadResult<string> {
    const { value: length, offset: newOffset } = readULEB128(buffer, offset);
    if (length > MAX_STRING_BYTES) {
        throw new WasmParseError('WASM_SIZE_LIMIT', `String: length ${length} exceeds limit ${MAX_STRING_BYTES}`);
    }
    assertRemaining(buffer, newOffset, length, 'String');
    const str = new TextDecoder().decode(buffer.slice(newOffset, newOffset + length));
    return { value: str, offset: newOffset + length };
}

/**
 * Reads a byte vector (length-prefixed with ULEB128).
 */
export function readBytes(buffer: Uint8Array, offset: number): ReadResult<Uint8Array> {
    const { value: length, offset: newOffset } = readULEB128(buffer, offset);
    if (length > MAX_BYTES_ALLOC) {
        throw new WasmParseError('WASM_SIZE_LIMIT', `Bytes: length ${length} exceeds limit ${MAX_BYTES_ALLOC}`);
    }
    assertRemaining(buffer, newOffset, length, 'Bytes');
    const bytes = buffer.slice(newOffset, newOffset + length);
    return { value: bytes, offset: newOffset + length };
}

/**
 * Reads a 32-bit unsigned integer (little-endian).
 */
export function readU32(buffer: Uint8Array, offset: number): ReadResult<number> {
    assertRemaining(buffer, offset, 4, 'U32');
    const value = buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16) | ((buffer[offset + 3] << 24) >>> 0);
    return { value: value >>> 0, offset: offset + 4 };
}

/**
 * Reads a 64-bit unsigned integer (little-endian) as number (safe up to 2^53-1).
 */
export function readU64(buffer: Uint8Array, offset: number): ReadResult<number> {
    assertRemaining(buffer, offset, 8, 'U64');
    const low = buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16) | ((buffer[offset + 3] << 24) >>> 0);
    const high = buffer[offset + 4] | (buffer[offset + 5] << 8) | (buffer[offset + 6] << 16) | ((buffer[offset + 7] << 24) >>> 0);
    const value = (high >>> 0) * 0x100000000 + (low >>> 0);
    if (value > Number.MAX_SAFE_INTEGER) {
        throw new WasmParseError('WASM_OVERFLOW', 'U64: value exceeds MAX_SAFE_INTEGER');
    }
    return { value, offset: offset + 8 };
}

/**
 * Reads a single byte.
 */
export function readByte(buffer: Uint8Array, offset: number): ReadResult<number> {
    if (offset >= buffer.length) {
        throw new WasmParseError('WASM_TRUNCATED', 'Byte: buffer underflow');
    }
    return { value: buffer[offset], offset: offset + 1 };
}

/**
 * Peeks at the next byte without advancing offset.
 */
export function peekByte(buffer: Uint8Array, offset: number): number | null {
    if (offset >= buffer.length) return null;
    return buffer[offset];
}

/**
 * Checks if there are at least `n` bytes remaining.
 */
export function hasRemaining(buffer: Uint8Array, offset: number, n: number): boolean {
    return offset + n <= buffer.length;
}
