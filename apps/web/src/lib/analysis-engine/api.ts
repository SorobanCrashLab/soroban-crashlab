/**
 * Unified Client-Side WASM Analysis Engine API & Golden Parity Harness (#2318).
 *
 * Exposes high-level schema-validated bindings for:
 * - Trace/event normalization (`analyzeTraceNormalization`)
 * - Run & ledger state structural diffing (`analyzeRunDiff`)
 * - Entropy & security pattern scanning (`analyzeEntropyAndSecurity`)
 * - Summary statistics (`analyzeSummaryStatistics`)
 * - Log query & security insight extraction (`analyzeLogQuery`)
 * - Corpus deduplication & coverage metrics (`analyzeCorpus`)
 * - Parity validation comparing WASM vs JS reference outputs (`runGoldenParityHarness`)
 */

import {
  AnalysisArtifactCache,
  getSharedAnalysisCache,
} from './cache';
import {
  canonicalizeJson,
  computeContentHash,
} from './wasm/codecs';
import {
  configureAnalysisLoaderFlags,
  detectWasmCapabilities,
  emitAnalysisTelemetry,
  getAnalysisLoaderFlags,
  onAnalysisTelemetry,
  type LoaderFeatureFlags,
} from './wasm/loader';
import {
  AnalysisEngineError,
  AnalysisRequestPayloadSchema,
  type AnalysisLogRecord,
  type AnalysisOperation,
  type AnalysisRequestPayload,
  type AnalysisResponseEnvelope,
  type AnalysisStreamChunk,
  type CorpusSeedInput,
  type DiffEntryInput,
  type RawTraceEvent,
  type TaskPriority,
} from './wasm/types';
import {
  AnalysisWorkerPool,
  getSharedAnalysisWorkerPool,
} from './workers/pool';

export * from './wasm/types';
export * from './wasm/loader';
export * from './wasm/codecs';
export * from './workers/scheduler';
export * from './workers/analysis.worker';
export * from './workers/pool';
export * from './cache';

export interface AnalysisInvokeOptions {
  priority?: TaskPriority;
  chunkSize?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (chunk: AnalysisStreamChunk) => void;
  bypassCache?: boolean;
  pool?: AnalysisWorkerPool;
  cache?: AnalysisArtifactCache;
  flags?: LoaderFeatureFlags;
}

/**
 * Core schema-validated execution entrypoint with content-hash caching,
 * worker pool orchestration, progressive chunk callbacks, and fallback telemetry.
 */
export async function runAnalysisTask<TReq extends AnalysisRequestPayload>(
  rawRequest: TReq,
  options: AnalysisInvokeOptions = {},
): Promise<AnalysisResponseEnvelope<TReq['operation']>> {
  const startedAt = Date.now();
  const parsed = AnalysisRequestPayloadSchema.safeParse(rawRequest);
  if (!parsed.success) {
    throw new AnalysisEngineError(
      'SCHEMA_VALIDATION_FAILED',
      `Analysis request validation failed: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }

  const request = parsed.data as TReq;
  const cache = options.cache ?? getSharedAnalysisCache();
  const pool = options.pool ?? getSharedAnalysisWorkerPool();
  const flags = options.flags ?? getAnalysisLoaderFlags();
  const contentHash = computeContentHash(request);

  if (!options.bypassCache) {
    const cachedResult = await cache.get<
      AnalysisResponseEnvelope<TReq['operation']>['result']
    >(request.operation, contentHash);
    if (cachedResult !== null) {
      const capabilities = detectWasmCapabilities(flags);
      return {
        taskId: `cached-${contentHash.slice(0, 8)}`,
        operation: request.operation,
        result: cachedResult,
        backend: capabilities.recommendedBackend,
        cached: true,
        contentHash,
        durationMs: Math.max(0, Date.now() - startedAt),
        chunkCount: 0,
        memoryBytesUsed: 0,
      };
    }
  }

  const submission = pool.submit(request, {
    priority: options.priority,
    chunkSize: options.chunkSize,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    onProgress: options.onProgress,
    flags,
  });

  const output = await submission.promise;

  if (!options.bypassCache) {
    await cache.set(request.operation, output.contentHash, output.result);
  }

  return {
    taskId: submission.taskId,
    operation: request.operation,
    result: output.result,
    backend: output.backend,
    cached: false,
    contentHash: output.contentHash,
    durationMs: Math.max(0, Date.now() - startedAt),
    chunkCount: output.chunkCount,
    memoryBytesUsed: output.memoryBytesUsed,
  };
}

/** High-level binding: Trace / event normalization (`normalize_trace`). */
export async function analyzeTraceNormalization(
  events: readonly RawTraceEvent[],
  options?: AnalysisInvokeOptions,
): Promise<AnalysisResponseEnvelope<'normalize_trace'>> {
  return runAnalysisTask(
    {
      operation: 'normalize_trace',
      events: [...events],
    },
    options,
  );
}

/** High-level binding: Run state & trace structural diffing (`compute_diff`). */
export async function analyzeRunDiff(
  params: {
    entries: readonly DiffEntryInput[];
    baseTrace?: readonly RawTraceEvent[];
    candidateTrace?: readonly RawTraceEvent[];
  },
  options?: AnalysisInvokeOptions,
): Promise<AnalysisResponseEnvelope<'compute_diff'>> {
  return runAnalysisTask(
    {
      operation: 'compute_diff',
      entries: [...params.entries],
      baseTrace: params.baseTrace ? [...params.baseTrace] : undefined,
      candidateTrace: params.candidateTrace ? [...params.candidateTrace] : undefined,
    },
    options,
  );
}

/** High-level binding: Entropy & deterministic security pattern scanning (`scan_entropy`). */
export async function analyzeEntropyAndSecurity(
  payload: string | Uint8Array,
  options?: AnalysisInvokeOptions,
): Promise<AnalysisResponseEnvelope<'scan_entropy'>> {
  const result = await runAnalysisTask(
    {
      operation: 'scan_entropy',
      payload: typeof payload === 'string' ? payload : new Uint8Array(payload),
    },
    options,
  );
  // The operation is fixed by this wrapper, so narrowing the generic result is safe.
  return result as AnalysisResponseEnvelope<'scan_entropy'>;
}

/** High-level binding: Deterministic summary statistics (`compute_summary`). */
export async function analyzeSummaryStatistics(
  values: readonly number[],
  options?: AnalysisInvokeOptions,
): Promise<AnalysisResponseEnvelope<'compute_summary'>> {
  return runAnalysisTask(
    {
      operation: 'compute_summary',
      values: [...values],
    },
    options,
  );
}

/** High-level binding: Log query & security insight extraction (`analyze_logs`). */
export async function analyzeLogQuery(
  params: {
    entries: readonly AnalysisLogRecord[];
    query?: string;
    level?: 'all' | 'info' | 'warn' | 'error' | 'debug';
  },
  options?: AnalysisInvokeOptions,
): Promise<AnalysisResponseEnvelope<'analyze_logs'>> {
  return runAnalysisTask(
    {
      operation: 'analyze_logs',
      entries: [...params.entries],
      query: params.query ?? '',
      level: params.level ?? 'all',
    },
    options,
  );
}

/** High-level binding: Corpus deduplication & coverage analysis (`analyze_corpus`). */
export async function analyzeCorpus(
  seeds: readonly CorpusSeedInput[],
  options?: AnalysisInvokeOptions,
): Promise<AnalysisResponseEnvelope<'analyze_corpus'>> {
  return runAnalysisTask(
    {
      operation: 'analyze_corpus',
      seeds: [...seeds],
    },
    options,
  );
}

// ---------------------------------------------------------------------------
// Golden Parity Validation Harness (WASM vs Reference JS Fallback)
// ---------------------------------------------------------------------------

export interface ParityCaseResult {
  name: string;
  operation: AnalysisOperation;
  matches: boolean;
  wasmDigest: string;
  referenceDigest: string;
}

export interface ParitySuiteReport {
  allPassed: boolean;
  totalCases: number;
  passedCases: number;
  cases: ParityCaseResult[];
}

/** Built-in golden datasets exercising all 6 analysis kernels. */
export const GOLDEN_PARITY_DATASETS: readonly {
  name: string;
  request: AnalysisRequestPayload;
}[] = [
  {
    name: 'golden-trace-normalization',
    request: {
      operation: 'normalize_trace',
      events: [
        {
          id: 'ev-2',
          sequence: 2,
          caller: 'token_contract',
          callee: 'vault_contract',
          method: 'deposit',
          depth: 1,
          durationMs: 42.5,
          status: 'success',
          payload: { b: 200, a: 100 },
        },
        {
          id: 'ev-1',
          sequence: 1,
          caller: 'root',
          callee: 'token_contract',
          method: 'transfer',
          depth: 0,
          durationMs: 12.25,
          status: 'success',
          payload: { to: 'GABC', amount: 500 },
        },
      ],
    },
  },
  {
    name: 'golden-structural-diff',
    request: {
      operation: 'compute_diff',
      entries: [
        {
          id: 'ledger-balance-1',
          entryType: 'contract_data',
          before: JSON.stringify({ balance: 1000, owner: 'G1', nonce: 1 }),
          after: JSON.stringify({ owner: 'G1', balance: 750, paused: false }),
        },
        {
          id: 'ledger-created-2',
          entryType: 'contract_data',
          after: JSON.stringify({ initialized: true }),
        },
      ],
      baseTrace: [
        { sequence: 0, anchor: 'init', payload: { seed: 7 } },
        { sequence: 1, anchor: 'call:swap', payload: { amount: 10 } },
      ],
      candidateTrace: [
        { sequence: 0, anchor: 'init', payload: { seed: 7 } },
        { sequence: 1, anchor: 'call:swap', payload: { amount: 99 } },
      ],
    },
  },
  {
    name: 'golden-entropy-security-scan',
    request: {
      operation: 'scan_entropy',
      payload:
        'HostError: Contract Re-entry detected; require_auth failed for invoker; panic: arithmetic overflow at swap:84',
    },
  },
  {
    name: 'golden-summary-statistics',
    request: {
      operation: 'compute_summary',
      values: [10, 20, 30, 40, 50, 100, 250],
    },
  },
  {
    name: 'golden-log-query-insights',
    request: {
      operation: 'analyze_logs',
      query: 'overflow',
      level: 'all',
      entries: [
        {
          id: 'log-1',
          timestamp: 1700000001000,
          level: 'info',
          source: 'fuzzer',
          message: 'Campaign started with 4 workers',
        },
        {
          id: 'log-2',
          timestamp: 1700000002000,
          level: 'error',
          source: 'runtime',
          message: 'panic: arithmetic overflow in token.swap',
        },
      ],
    },
  },
  {
    name: 'golden-corpus-dedupe',
    request: {
      operation: 'analyze_corpus',
      seeds: [
        {
          id: 'seed-1',
          contract: 'token.swap',
          source: 'coverage-guided',
          mutation: 'havoc',
          coverage: 18.4,
          crashes: 2,
          size: 412,
          status: 'promoted',
          payloadHex: '0x53574150',
        },
        {
          id: 'seed-2-dup',
          contract: 'token.swap',
          source: 'dictionary',
          mutation: 'havoc',
          coverage: 18.4,
          crashes: 0,
          size: 412,
          status: 'active',
          payloadHex: '0x53574150',
        },
      ],
    },
  },
];

/**
 * Executes the parity suite across WASM and pure-JS fallback backends,
 * verifying that both produce identical canonical outputs and content digests.
 */
export async function runGoldenParityHarness(
  datasets = GOLDEN_PARITY_DATASETS,
): Promise<ParitySuiteReport> {
  const cases: ParityCaseResult[] = [];

  for (const item of datasets) {
    const wasmResponse = await runAnalysisTask(item.request, {
      bypassCache: true,
      flags: { forceJsFallback: false },
    });
    const referenceResponse = await runAnalysisTask(item.request, {
      bypassCache: true,
      flags: { forceJsFallback: true },
    });

    const wasmCanonical = canonicalizeJson(wasmResponse.result);
    const referenceCanonical = canonicalizeJson(referenceResponse.result);
    const wasmDigest = computeContentHash(wasmCanonical);
    const referenceDigest = computeContentHash(referenceCanonical);
    const matches =
      wasmCanonical === referenceCanonical && wasmDigest === referenceDigest;

    cases.push({
      name: item.name,
      operation: item.request.operation,
      matches,
      wasmDigest,
      referenceDigest,
    });
  }

  const passedCases = cases.filter((c) => c.matches).length;
  const allPassed = passedCases === cases.length;

  emitAnalysisTelemetry({
    type: 'parity_check',
    reason: `Parity suite ${passedCases}/${cases.length} passed`,
  });

  return {
    allPassed,
    totalCases: cases.length,
    passedCases,
    cases,
  };
}

// ---------------------------------------------------------------------------
// Sandboxed Adversarial WASM Module Execution & Guardrails (#2581 / HRD-121)
// ---------------------------------------------------------------------------

export const DEFAULT_MAX_WASM_MODULE_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_WASM_MEMORY_PAGES = 32; // 32 * 64 KiB = 2 MiB
export const DEFAULT_WASM_EXECUTION_TIMEOUT_MS = 500;

export type SandboxedWasmOutcomeKind =
  | 'ok'
  | 'malformed'
  | 'oversized'
  | 'resource_limit'
  | 'trap'
  | 'timeout';

export interface SandboxedWasmRunOptions {
  /** Exported function name to invoke (defaults to `run`). */
  exportName?: string;
  /** Numeric arguments passed to the exported function. */
  args?: readonly number[];
  /** Hard cap on input WASM binary size in bytes. */
  maxModuleBytes?: number;
  /** Hard cap on declared initial linear memory pages (64 KiB each). */
  maxMemoryPages?: number;
  /** Hard execution timeout in milliseconds. */
  timeoutMs?: number;
  /**
   * Optional isolated runner (e.g., Worker / worker_threads) capable of
   * forcefully terminating non-yielding infinite loops on hard timeout.
   */
  isolatedRunner?: (params: {
    bytes: Uint8Array;
    exportName: string;
    args: readonly number[];
    timeoutMs: number;
  }) => Promise<number>;
}

export interface SandboxedWasmOutcome {
  status: SandboxedWasmOutcomeKind;
  errorCode?: AnalysisEngineError['code'];
  errorMessage?: string;
  value?: number;
  moduleBytes: number;
  declaredInitialPages: number;
  durationMs: number;
}

function readUleb128(bytes: Uint8Array, startOffset: number): { value: number; nextOffset: number } | null {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  while (offset < bytes.length && shift < 35) {
    const byte = bytes[offset];
    offset += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: offset };
    }
    shift += 7;
  }
  return null;
}

/**
 * Inspects a WASM binary's Memory section (section id 5) before instantiation
 * and returns the maximum declared initial memory pages across memories.
 * Returns `null` if the binary header or section framing is malformed.
 */
export function inspectWasmDeclaredMemoryPages(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 8) return null;
  if (
    bytes[0] !== 0x00 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d ||
    bytes[4] !== 0x01 ||
    bytes[5] !== 0x00 ||
    bytes[6] !== 0x00 ||
    bytes[7] !== 0x00
  ) {
    return null;
  }

  let offset = 8;
  let maxInitialPages = 0;
  while (offset < bytes.byteLength) {
    const sectionId = bytes[offset];
    offset += 1;
    const size = readUleb128(bytes, offset);
    if (!size) return null;
    offset = size.nextOffset;
    const sectionEnd = offset + size.value;
    if (sectionEnd > bytes.byteLength) return null;

    if (sectionId === 5) {
      const count = readUleb128(bytes, offset);
      if (!count) return null;
      let cursor = count.nextOffset;
      for (let i = 0; i < count.value; i += 1) {
        if (cursor >= sectionEnd) return null;
        const flags = bytes[cursor];
        cursor += 1;
        const initial = readUleb128(bytes, cursor);
        if (!initial) return null;
        cursor = initial.nextOffset;
        if (initial.value > maxInitialPages) maxInitialPages = initial.value;
        if ((flags & 0x01) !== 0) {
          const max = readUleb128(bytes, cursor);
          if (!max) return null;
          cursor = max.nextOffset;
        }
      }
    }
    offset = sectionEnd;
  }

  return maxInitialPages;
}

/**
 * Validates, resource-guards, instantiates, and executes an untrusted WASM
 * module without crashing the analysis worker. Every adversarial failure mode
 * (oversized binary, excessive memory declaration, malformed bytecode, runtime
 * trap, or hard timeout) is explicitly classified.
 */
export async function executeSandboxedWasmModule(
  bytes: Uint8Array,
  options: SandboxedWasmRunOptions = {},
): Promise<SandboxedWasmOutcome> {
  const startedAt = Date.now();
  const maxModuleBytes = Math.max(8, options.maxModuleBytes ?? DEFAULT_MAX_WASM_MODULE_BYTES);
  const maxMemoryPages = Math.max(1, options.maxMemoryPages ?? DEFAULT_MAX_WASM_MEMORY_PAGES);
  const timeoutMs = Math.max(10, options.timeoutMs ?? DEFAULT_WASM_EXECUTION_TIMEOUT_MS);
  const exportName = options.exportName ?? 'run';
  const args = options.args ?? [];

  if (bytes.byteLength > maxModuleBytes) {
    emitAnalysisTelemetry({
      type: 'oom_guard_tripped',
      reason: `WASM module (${bytes.byteLength} bytes) exceeds maxModuleBytes (${maxModuleBytes})`,
    });
    return {
      status: 'oversized',
      errorCode: 'OOM_LIMIT_EXCEEDED',
      errorMessage: `WASM module size (${bytes.byteLength} bytes) exceeds limit (${maxModuleBytes} bytes).`,
      moduleBytes: bytes.byteLength,
      declaredInitialPages: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  const declaredInitialPages = inspectWasmDeclaredMemoryPages(bytes);
  if (declaredInitialPages === null || !WebAssembly.validate(bytes as BufferSource)) {
    return {
      status: 'malformed',
      errorCode: 'WASM_MALFORMED',
      errorMessage: 'WebAssembly binary failed header or bytecode validation.',
      moduleBytes: bytes.byteLength,
      declaredInitialPages: declaredInitialPages ?? 0,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  if (declaredInitialPages > maxMemoryPages) {
    emitAnalysisTelemetry({
      type: 'oom_guard_tripped',
      reason: `WASM module declares ${declaredInitialPages} initial memory pages (limit ${maxMemoryPages})`,
    });
    return {
      status: 'resource_limit',
      errorCode: 'OOM_LIMIT_EXCEEDED',
      errorMessage: `WASM module declares ${declaredInitialPages} initial memory pages, exceeding cap of ${maxMemoryPages}.`,
      moduleBytes: bytes.byteLength,
      declaredInitialPages,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  try {
    let value: number;
    if (options.isolatedRunner) {
      value = await options.isolatedRunner({ bytes, exportName, args, timeoutMs });
    } else {
      const instantiated = await WebAssembly.instantiate(bytes as BufferSource, {});
      const instance = 'instance' in instantiated ? instantiated.instance : instantiated;
      const fn = (instance as WebAssembly.Instance).exports[exportName];
      if (typeof fn !== 'function') {
        return {
          status: 'malformed',
          errorCode: 'WASM_MALFORMED',
          errorMessage: `Expected exported function "${exportName}" was not found.`,
          moduleBytes: bytes.byteLength,
          declaredInitialPages,
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }
      value = Number((fn as (...fnArgs: number[]) => unknown)(...args));
    }

    return {
      status: 'ok',
      value,
      moduleBytes: bytes.byteLength,
      declaredInitialPages,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (error) {
    if (error instanceof AnalysisEngineError && error.code === 'TASK_TIMEOUT') {
      emitAnalysisTelemetry({
        type: 'task_timeout',
        durationMs: Math.max(0, Date.now() - startedAt),
        reason: error.message,
      });
      return {
        status: 'timeout',
        errorCode: 'TASK_TIMEOUT',
        errorMessage: error.message,
        moduleBytes: bytes.byteLength,
        declaredInitialPages,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    if (
      error instanceof WebAssembly.CompileError ||
      error instanceof WebAssembly.LinkError
    ) {
      return {
        status: 'malformed',
        errorCode: 'WASM_MALFORMED',
        errorMessage: error.message,
        moduleBytes: bytes.byteLength,
        declaredInitialPages,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    const isTrap =
      error instanceof WebAssembly.RuntimeError ||
      error instanceof RangeError ||
      (error instanceof Error &&
        (error.name === 'RuntimeError' ||
          error.name === 'RangeError' ||
          /unreachable|divide by zero|out of bounds|stack size exceeded|memory access/i.test(
            error.message,
          )));

    if (isTrap) {
      return {
        status: 'trap',
        errorCode: 'WASM_TRAP',
        errorMessage: error instanceof Error ? error.message : String(error),
        moduleBytes: bytes.byteLength,
        declaredInitialPages,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    return {
      status: 'malformed',
      errorCode: 'WASM_MALFORMED',
      errorMessage: error instanceof Error ? error.message : String(error),
      moduleBytes: bytes.byteLength,
      declaredInitialPages,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

export {
  configureAnalysisLoaderFlags,
  detectWasmCapabilities,
  onAnalysisTelemetry,
};
