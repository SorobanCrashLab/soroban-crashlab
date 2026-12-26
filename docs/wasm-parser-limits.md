# WASM parser hard limits

`apps/web/src/lib/wasm-parse` parses uploaded contract WASM on hostile input.
Every failure is a `WasmParseError` with a stable `code` and an actionable
message that names the failing field and limit. The parser never throws raw
`RangeError` or out-of-memory errors for malformed input.

| Limit | Value | Error code |
|---|---|---|
| Module / file size | 16 MiB (`MAX_MODULE_SIZE`) | `WASM_SIZE_LIMIT` |
| Single string / name payload | 1 MiB (`MAX_STRING_BYTES`) | `WASM_SIZE_LIMIT` |
| Single byte vector | 16 MiB (`MAX_BYTES_ALLOC`) | `WASM_SIZE_LIMIT` |
| Sections per module | 256 (`MAX_SECTIONS`) | `WASM_SECTION_LIMIT` |
| Export names per export section | 4096 bytes (`MAX_NAME_BYTES`) | `WASM_COUNT_LIMIT` |
| Exports | 10000 (`MAX_EXPORTS`) | `WASM_COUNT_LIMIT` |
| Types | 10000 (`MAX_TYPES`) | `WASM_COUNT_LIMIT` |
| Params or results per type | 1024 (`MAX_PARAMS`, `MAX_RESULTS`) | `WASM_COUNT_LIMIT` |
| Aggregate params + results across types | 100000 (`MAX_TYPE_FIELDS`) | `WASM_COUNT_LIMIT` |
| Name subsections per custom section | 64 (`MAX_CUSTOM_SUBSECTIONS`) | `WASM_SECTION_LIMIT` |
| Function name entries across a name section | 10000 (`MAX_NAME_ENTRIES`) | `WASM_COUNT_LIMIT` |
| Section id | 0..=12 (`MAX_SECTION_ID`) | `WASM_INVALID_FORMAT` |

Additional rules:

- `parseContractWasmFile` rejects files larger than `MAX_MODULE_SIZE` before
  calling `arrayBuffer()`, so oversized uploads are never read into memory.
- Aggregate type field and name entry caps reject hostile modules that repeat
  valid small counts across many entries, before unbounded arrays or maps grow.
- Invalid valtypes, invalid magic/version, truncated LEB128, and truncated
  sections report the offending type, index, or offset.

The adversarial suite in
`apps/web/src/lib/wasm-parse/wasm-parse.test.ts` covers these limits, the
malformed corpus, and a repeated-parse heap growth bound.
