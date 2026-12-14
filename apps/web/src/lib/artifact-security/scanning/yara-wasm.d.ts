/**
 * Type-only shim for the optional YARA WASM module. The package is not on the
 * public registry; loadWasmModule() reports a clear error when it is missing.
 */
declare module '@yara-wasm/yara' {
  const value: unknown;
  export default value;
}
