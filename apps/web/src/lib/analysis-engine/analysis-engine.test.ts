import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AnalysisArtifactCache,
  AnalysisEngineError,
  AnalysisTaskScheduler,
  AnalysisWorkerPool,
  analyzeCorpus,
  analyzeEntropyAndSecurity,
  analyzeLogQuery,
  analyzeRunDiff,
  analyzeSummaryStatistics,
  analyzeTraceNormalization,
  canonicalizeJson,
  computeContentHash,
  configureAnalysisLoaderFlags,
  detectWasmCapabilities,
  executeSandboxedWasmModule,
  inspectWasmDeclaredMemoryPages,
  jsFnv1a32,
  loadWasmAnalysisCore,
  onAnalysisTelemetry,
  registerAnalysisWorkerHost,
  resetSharedAnalysisCache,
  resetSharedAnalysisWorkerPool,
  runAnalysisTask,
  runGoldenParityHarness,
  type AnalysisStreamChunk,
  type AnalysisTelemetryEvent,
  type SandboxedWasmOutcomeKind,
  type WorkerRequestMessage,
  type WorkerResponseMessage,
} from './api';

describe('Client-Side WASM Analysis Engine (#2318)', () => {
  beforeEach(() => {
    configureAnalysisLoaderFlags({});
    resetSharedAnalysisCache();
    resetSharedAnalysisWorkerPool();
  });

  afterEach(() => {
    configureAnalysisLoaderFlags({});
    resetSharedAnalysisCache();
    resetSharedAnalysisWorkerPool();
  });

  describe('WASM Loader & Capability Detection', () => {
    it('detects native WebAssembly support and compiles embedded WASM core', async () => {
      const capabilities = detectWasmCapabilities();
      expect(capabilities.webAssembly).toBe(true);

      const core = await loadWasmAnalysisCore();
      expect(core.isNativeWasm).toBe(true);

      const payload = new TextEncoder().encode('soroban-crashlab-wasm-test');
      const memView = new Uint8Array(core.exports.memory.buffer);
      memView.set(payload, 0);

      const wasmHash = core.exports.fnv1a32(0, payload.length) >>> 0;
      const jsHash = jsFnv1a32(payload);
      expect(wasmHash).toBe(jsHash);

      const asciiCount = core.exports.count_ascii_printable(0, payload.length);
      expect(asciiCount).toBe(payload.length);

      const dashCount = core.exports.count_byte_value(0, payload.length, '-'.charCodeAt(0));
      expect(dashCount).toBe(3);

      const checksum = core.exports.xor_checksum(0, payload.length);
      expect(checksum).toBeGreaterThan(0);
    });

    it('gracefully falls back to deterministic JS core when forceJsFallback is enabled', async () => {
      const telemetry: AnalysisTelemetryEvent[] = [];
      const unsub = onAnalysisTelemetry((e) => telemetry.push(e));

      const core = await loadWasmAnalysisCore({ forceJsFallback: true });
      unsub();

      expect(core.isNativeWasm).toBe(false);
      expect(core.backend).toBe('js-fallback');
      expect(telemetry.some((e) => e.type === 'fallback_triggered')).toBe(true);
    });

    it('enforces explicit OOM memory budget limits and emits telemetry', async () => {
      const telemetry: AnalysisTelemetryEvent[] = [];
      const unsub = onAnalysisTelemetry((e) => telemetry.push(e));

      await expect(
        analyzeEntropyAndSecurity(new Uint8Array(2048), {
          flags: { maxMemoryBytes: 512 },
        }),
      ).rejects.toMatchObject({
        code: 'OOM_LIMIT_EXCEEDED',
      });

      unsub();
      expect(telemetry.some((e) => e.type === 'oom_guard_tripped')).toBe(true);
    });
  });

  describe('Core Kernels & Schema Contracts', () => {
    it('normalizes out-of-order trace events deterministically regardless of key order', async () => {
      const resA = await analyzeTraceNormalization([
        {
          id: 'step-2',
          sequence: 2,
          caller: 'token',
          callee: 'vault',
          method: 'deposit',
          depth: 1,
          durationMs: 30,
          status: 'success',
          payload: { z: 1, a: 2 },
        },
        {
          id: 'step-1',
          sequence: 1,
          caller: 'user',
          callee: 'token',
          method: 'approve',
          depth: 0,
          durationMs: 10,
          status: 'success',
          payload: { b: true, a: 'ok' },
        },
      ]);

      const resB = await analyzeTraceNormalization([
        {
          id: 'step-1',
          sequence: 1,
          caller: 'user',
          callee: 'token',
          method: 'approve',
          depth: 0,
          durationMs: 10,
          status: 'success',
          payload: { a: 'ok', b: true },
        },
        {
          id: 'step-2',
          sequence: 2,
          caller: 'token',
          callee: 'vault',
          method: 'deposit',
          depth: 1,
          durationMs: 30,
          status: 'success',
          payload: { a: 2, z: 1 },
        },
      ]);

      expect(resA.result.events.map((e) => e.id)).toEqual(['step-1', 'step-2']);
      expect(resA.result.digest).toBe(resB.result.digest);
      expect(resA.result.summary.count).toBe(2);
      expect(resA.result.summary.mean).toBe(20);
    });

    it('computes structural ledger diffs and pinpoints first trace divergence', async () => {
      const response = await analyzeRunDiff({
        entries: [
          {
            id: 'entry-created',
            entryType: 'contract_data',
            after: JSON.stringify({ balance: 500 }),
          },
          {
            id: 'entry-updated',
            entryType: 'contract_data',
            before: JSON.stringify({ count: 1, owner: 'GA' }),
            after: JSON.stringify({ owner: 'GA', count: 2, extra: true }),
          },
          {
            id: 'entry-deleted',
            entryType: 'contract_data',
            before: JSON.stringify({ temp: 123 }),
          },
        ],
        baseTrace: [
          { sequence: 0, anchor: 'phase:init', payload: { v: 1 } },
          { sequence: 1, anchor: 'call:transfer', payload: { amount: 100 } },
        ],
        candidateTrace: [
          { sequence: 0, anchor: 'phase:init', payload: { v: 1 } },
          { sequence: 1, anchor: 'call:transfer', payload: { amount: 999 } },
        ],
      });

      expect(response.result.totals).toEqual({
        total: 3,
        created: 1,
        updated: 1,
        deleted: 1,
        unchanged: 0,
        totalFieldChanges: 4,
      });
      expect(response.result.divergence).toMatchObject({
        kind: 'mismatch',
        index: 1,
        matchedPrefix: 1,
      });
    });

    it('scans entropy and detects Soroban security signatures', async () => {
      const sample =
        'HostError: Contract Re-entry detected during callback; require_auth failed for account; arithmetic overflow';
      const scan = await analyzeEntropyAndSecurity(sample);

      expect(scan.result.byteLength).toBe(sample.length);
      expect(scan.result.shannonEntropy).toBeGreaterThan(3);
      expect(scan.result.matches.map((m) => m.signatureId)).toEqual(
        expect.arrayContaining([
          'SEC-SOROBAN-REENTRANCY',
          'SEC-SOROBAN-AUTH-BYPASS',
          'SEC-SOROBAN-ARITH-OVERFLOW',
        ]),
      );
      expect(scan.result.riskScore).toBeGreaterThanOrEqual(80);
    });

    it('computes deterministic summary statistics with quantiles', async () => {
      const stats = await analyzeSummaryStatistics([10, 20, 30, 40, 50]);
      expect(stats.result).toMatchObject({
        count: 5,
        sum: 150,
        mean: 30,
        min: 10,
        max: 50,
        p50: 30,
        p90: 46,
      });
    });

    it('analyzes log queries and extracts security matches and top sources', async () => {
      const logResult = await analyzeLogQuery({
        query: 'budget',
        level: 'error',
        entries: [
          {
            id: 'l-1',
            timestamp: 1000,
            level: 'info',
            source: 'runner',
            message: 'Starting fuzz run',
          },
          {
            id: 'l-2',
            timestamp: 2000,
            level: 'error',
            source: 'soroban-host',
            message: 'CpuLimitExceeded: budget exceeded in contract call',
          },
        ],
      });

      expect(logResult.result.matchedIds).toEqual(['l-2']);
      expect(logResult.result.topSources).toEqual([{ source: 'soroban-host', count: 1 }]);
      expect(logResult.result.securityMatches[0]?.signatureId).toBe(
        'SEC-SOROBAN-BUDGET-EXHAUSTED',
      );
    });

    it('analyzes corpus seeds for duplicates, redundancy ratio, and hot contracts', async () => {
      const corpusResult = await analyzeCorpus([
        {
          id: 'seed-a',
          contract: 'token.swap',
          source: 'fuzzer',
          mutation: 'havoc',
          coverage: 22.5,
          crashes: 3,
          size: 400,
          status: 'promoted',
          payloadHex: '0xdeadbeef',
        },
        {
          id: 'seed-b-dup',
          contract: 'token.swap',
          source: 'manual',
          mutation: 'havoc',
          coverage: 22.5,
          crashes: 0,
          size: 400,
          status: 'active',
          payloadHex: '0xdeadbeef',
        },
        {
          id: 'seed-c',
          contract: 'vault.deposit',
          source: 'dictionary',
          mutation: 'splice',
          coverage: 15.0,
          crashes: 1,
          size: 256,
          status: 'active',
          payloadHex: '0xcafebabe',
        },
      ]);

      expect(corpusResult.result.totalSeeds).toBe(3);
      expect(corpusResult.result.uniqueSignatures).toBe(2);
      expect(corpusResult.result.duplicateSeedIds).toEqual(['seed-b-dup']);
      expect(corpusResult.result.redundancyRatio).toBeCloseTo(0.3333, 3);
      expect(corpusResult.result.hotContracts[0]?.contract).toBe('token.swap');
    });

    it('rejects malformed payloads via Zod schema validation', async () => {
      await expect(
        runAnalysisTask({
          operation: 'compute_summary',
          values: [Number.NaN],
        }),
      ).rejects.toBeInstanceOf(AnalysisEngineError);
    });
  });

  describe('Priority Scheduler, Worker Pool, Streaming & Cancellation', () => {
    it('dequeues tasks in strict priority order with FIFO tie-breaking', () => {
      const scheduler = new AnalysisTaskScheduler({ maxQueueDepth: 10 });
      const order: string[] = [];

      const noop = () => {};
      scheduler.enqueue({
        id: 'low-1',
        operation: 'compute_summary',
        priority: 'low',
        payload: {},
        resolve: noop,
        reject: noop,
      });
      scheduler.enqueue({
        id: 'high-1',
        operation: 'compute_summary',
        priority: 'high',
        payload: {},
        resolve: noop,
        reject: noop,
      });
      scheduler.enqueue({
        id: 'critical-1',
        operation: 'compute_summary',
        priority: 'critical',
        payload: {},
        resolve: noop,
        reject: noop,
      });
      scheduler.enqueue({
        id: 'high-2',
        operation: 'compute_summary',
        priority: 'high',
        payload: {},
        resolve: noop,
        reject: noop,
      });

      while (scheduler.size > 0) {
        const next = scheduler.dequeue();
        if (next) order.push(next.id);
      }

      expect(order).toEqual(['critical-1', 'high-1', 'high-2', 'low-1']);
    });

    it('streams progressive chunks and supports AbortController cancellation', async () => {
      const pool = new AnalysisWorkerPool({
        concurrency: 2,
        defaultChunkSize: 2,
        yieldBetweenChunks: true,
      });

      const chunks: AnalysisStreamChunk[] = [];
      const values = [1, 2, 3, 4, 5];
      const res = await analyzeSummaryStatistics(values, {
        pool,
        chunkSize: 2,
        bypassCache: true,
        onProgress: (chunk) => chunks.push(chunk),
      });

      expect(res.chunkCount).toBe(3);
      expect(chunks).toHaveLength(3);
      expect(chunks[2]?.processedItems).toBe(5);

      const abortController = new AbortController();
      abortController.abort();

      await expect(
        analyzeSummaryStatistics([10, 20, 30], {
          pool,
          signal: abortController.signal,
          bypassCache: true,
        }),
      ).rejects.toMatchObject({
        code: 'TASK_CANCELLED',
      });

      pool.shutdown();
    });

    it('processes messages over the Web Worker host protocol', async () => {
      const messages: WorkerResponseMessage[] = [];
      let registeredListener:
        | ((event: MessageEvent<WorkerRequestMessage>) => void)
        | null = null;

      registerAnalysisWorkerHost({
        addEventListener: (_type, listener) => {
          registeredListener = listener;
        },
        postMessage: (msg) => {
          messages.push(msg);
        },
      });

      expect(registeredListener).not.toBeNull();
      await registeredListener!({
        data: {
          type: 'EXECUTE_TASK',
          taskId: 'worker-msg-1',
          chunkSize: 2,
          payload: {
            operation: 'compute_summary',
            values: [5, 15, 25],
          },
        },
      } as MessageEvent<WorkerRequestMessage>);

      // Wait briefly for async handler completion
      await new Promise((r) => setTimeout(r, 25));

      expect(messages.some((m) => m.type === 'TASK_CHUNK')).toBe(true);
      const completeMsg = messages.find((m) => m.type === 'TASK_COMPLETE');
      expect(completeMsg).toBeDefined();
      expect(completeMsg?.taskId).toBe('worker-msg-1');
    });
  });

  describe('Artifact Cache & Content-Hash Invalidation', () => {
    it('returns cached results on identical content hash and invalidates on hash mutation', async () => {
      const cache = new AnalysisArtifactCache({
        maxEntries: 4,
        enableIndexedDb: false,
      });

      const first = await analyzeSummaryStatistics([2, 4, 6, 8], { cache });
      expect(first.cached).toBe(false);

      const second = await analyzeSummaryStatistics([2, 4, 6, 8], { cache });
      expect(second.cached).toBe(true);
      expect(second.contentHash).toBe(first.contentHash);
      expect(second.result).toEqual(first.result);

      await cache.invalidateByHash(first.contentHash);
      const afterInvalidate = await analyzeSummaryStatistics([2, 4, 6, 8], { cache });
      expect(afterInvalidate.cached).toBe(false);
    });
  });

  describe('Golden Parity Harness (WASM vs Reference Fallback)', () => {
    it('produces 100% bit-exact canonical outputs and digests across all golden datasets', async () => {
      const report = await runGoldenParityHarness();
      expect(report.allPassed).toBe(true);
      expect(report.passedCases).toBe(report.totalCases);

      for (const item of report.cases) {
        expect(item.matches).toBe(true);
        expect(item.wasmDigest).toBe(item.referenceDigest);
      }
    });

    it('produces deterministic canonical JSON and content hashes across nested objects', () => {
      const a = { z: [1, { d: 4, c: 3 }], a: 'soroban' };
      const b = { a: 'soroban', z: [1, { c: 3, d: 4 }] };
      expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
      expect(computeContentHash(a)).toBe(computeContentHash(b));
    });
  });

  describe('Adversarial WASM Corpus, Hard Timeouts & Resource Limits (#2581 / HRD-121)', () => {
    const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

    function uleb(value: number): number[] {
      const out: number[] = [];
      let v = value >>> 0;
      do {
        let byte = v & 0x7f;
        v >>>= 7;
        if (v !== 0) byte |= 0x80;
        out.push(byte);
      } while (v !== 0);
      return out;
    }

    function sleb(value: number): number[] {
      const out: number[] = [];
      let v = value | 0;
      let more = true;
      while (more) {
        let byte = v & 0x7f;
        v >>= 7;
        if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
          more = false;
        } else {
          byte |= 0x80;
        }
        out.push(byte);
      }
      return out;
    }

    function section(id: number, payload: readonly number[]): number[] {
      return [id, ...uleb(payload.length), ...payload];
    }

    function str(text: string): number[] {
      const bytes = Array.from(new TextEncoder().encode(text));
      return [...uleb(bytes.length), ...bytes];
    }

    /** Build a minimal valid WASM module exporting `run` with the given body & signature. */
    function buildSingleFuncWasm(opts: {
      params?: readonly number[];
      results?: readonly number[];
      body: readonly number[];
      memoryPages?: { initial: number; max?: number };
      extraSections?: readonly number[];
    }): Uint8Array {
      const params = opts.params ?? [];
      const results = opts.results ?? [0x7f];
      const typeSec = section(1, [0x01, 0x60, ...uleb(params.length), ...params, ...uleb(results.length), ...results]);
      const funcSec = section(3, [0x01, 0x00]);
      const memSec = opts.memoryPages
        ? section(5, [
            0x01,
            opts.memoryPages.max !== undefined ? 0x01 : 0x00,
            ...uleb(opts.memoryPages.initial),
            ...(opts.memoryPages.max !== undefined ? uleb(opts.memoryPages.max) : []),
          ])
        : [];
      const exportSec = section(7, [0x01, ...str('run'), 0x00, 0x00]);
      const fullBody = [0x00, ...opts.body, 0x0b]; // 0 locals + body + end
      const codeSec = section(10, [0x01, ...uleb(fullBody.length), ...fullBody]);
      return new Uint8Array([
        ...WASM_HEADER,
        ...typeSec,
        ...funcSec,
        ...memSec,
        ...exportSec,
        ...codeSec,
        ...(opts.extraSections ?? []),
      ]);
    }

    /**
     * Runs an untrusted WASM module in an isolated Node `worker_threads` Worker
     * with a hard wall-clock timeout that forcefully terminates infinite loops.
     */
    function runWasmInIsolatedWorker(params: {
      bytes: Uint8Array;
      exportName: string;
      args: readonly number[];
      timeoutMs: number;
    }): Promise<number> {
      const workerScript = `
        const { parentPort, workerData } = require('node:worker_threads');
        (async () => {
          try {
            const mod = await WebAssembly.compile(workerData.bytes);
            const instance = await WebAssembly.instantiate(mod, {});
            const fn = instance.exports[workerData.exportName];
            if (typeof fn !== 'function') {
              parentPort.postMessage({ ok: false, name: 'CompileError', message: 'Missing export' });
              return;
            }
            const value = Number(fn(...workerData.args));
            parentPort.postMessage({ ok: true, value });
          } catch (err) {
            parentPort.postMessage({
              ok: false,
              name: err && err.name ? err.name : 'Error',
              message: err && err.message ? err.message : String(err),
            });
          }
        })();
      `;

      return new Promise<number>((resolve, reject) => {
        const worker = new Worker(workerScript, {
          eval: true,
          workerData: {
            bytes: params.bytes,
            exportName: params.exportName,
            args: [...params.args],
          },
        });

        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          void worker.terminate();
          reject(
            new AnalysisEngineError(
              'TASK_TIMEOUT',
              `Isolated WASM worker exceeded hard timeout (${params.timeoutMs}ms).`,
              { timeoutMs: params.timeoutMs },
            ),
          );
        }, params.timeoutMs);

        worker.on('message', (msg: { ok: boolean; value?: number; name?: string; message?: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          void worker.terminate();
          if (msg.ok) {
            resolve(msg.value ?? 0);
            return;
          }
          if (msg.name === 'RuntimeError') {
            reject(new WebAssembly.RuntimeError(msg.message ?? 'WASM runtime trap'));
          } else if (msg.name === 'RangeError') {
            reject(new RangeError(msg.message ?? 'Call stack exhausted'));
          } else if (msg.name === 'LinkError') {
            reject(new WebAssembly.LinkError(msg.message ?? 'WASM link error'));
          } else {
            reject(new WebAssembly.CompileError(msg.message ?? 'WASM compile error'));
          }
        });

        worker.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          void worker.terminate();
          reject(err);
        });
      });
    }

    interface AdversarialWasmCase {
      name: string;
      bytes: Uint8Array;
      args?: readonly number[];
      expectedStatus: SandboxedWasmOutcomeKind;
      expectedErrorCode?: AnalysisEngineError['code'];
      expectedValue?: number;
      useIsolatedWorker?: boolean;
    }

    const benignAddModule = buildSingleFuncWasm({
      params: [0x7f, 0x7f],
      results: [0x7f],
      body: [0x20, 0x00, 0x20, 0x01, 0x6a], // local.get 0; local.get 1; i32.add
    });

    const malformedUnsatisfiedImport = new Uint8Array([
      ...WASM_HEADER,
      ...section(1, [0x01, 0x60, 0x00, 0x00]),
      ...section(2, [0x01, ...str('env'), ...str('missing_host_fn'), 0x00, 0x00]),
      ...section(3, [0x01, 0x00]),
      ...section(7, [0x01, ...str('run'), 0x00, 0x01]),
      ...section(10, [0x01, 0x04, 0x00, 0x10, 0x00, 0x0b]),
    ]);

    const oversizedModule = buildSingleFuncWasm({
      body: [0x41, 0x01],
      extraSections: section(0, [...str('pad'), ...new Array<number>(70_000).fill(0x41)]),
    });

    const excessiveMemoryModule = buildSingleFuncWasm({
      body: [0x41, 0x01],
      memoryPages: { initial: 2048 }, // 2048 * 64 KiB = 128 MiB > 32-page cap
    });

    const trapUnreachableModule = buildSingleFuncWasm({
      body: [0x00], // unreachable
    });

    const trapDivByZeroModule = buildSingleFuncWasm({
      body: [0x41, 0x01, 0x41, 0x00, 0x6d], // i32.const 1; i32.const 0; i32.div_s
    });

    const trapOobMemoryModule = buildSingleFuncWasm({
      memoryPages: { initial: 1, max: 1 },
      body: [0x41, ...sleb(0x100000), 0x28, 0x02, 0x00], // i32.const 1 MiB; i32.load
    });

    const trapStackOverflowModule = buildSingleFuncWasm({
      body: [0x10, 0x00, 0x41, 0x01, 0x6a], // call 0; i32.const 1; i32.add
    });

    const timeoutInfiniteLoopModule = buildSingleFuncWasm({
      body: [0x03, 0x40, 0x0c, 0x00, 0x0b, 0x41, 0x00], // loop; br 0; end; i32.const 0
    });

    const ADVERSARIAL_WASM_CORPUS: readonly AdversarialWasmCase[] = [
      {
        name: 'benign-add-module',
        bytes: benignAddModule,
        args: [19, 23],
        expectedStatus: 'ok',
        expectedValue: 42,
      },
      {
        name: 'malformed-empty-buffer',
        bytes: new Uint8Array(0),
        expectedStatus: 'malformed',
        expectedErrorCode: 'WASM_MALFORMED',
      },
      {
        name: 'malformed-bad-magic-header',
        bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x00, 0x00, 0x00]),
        expectedStatus: 'malformed',
        expectedErrorCode: 'WASM_MALFORMED',
      },
      {
        name: 'malformed-unsupported-version',
        bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x99, 0x00, 0x00, 0x00]),
        expectedStatus: 'malformed',
        expectedErrorCode: 'WASM_MALFORMED',
      },
      {
        name: 'malformed-truncated-section',
        bytes: new Uint8Array([...WASM_HEADER, 0x01, 0x10, 0x01, 0x60]),
        expectedStatus: 'malformed',
        expectedErrorCode: 'WASM_MALFORMED',
      },
      {
        name: 'malformed-invalid-opcode',
        bytes: buildSingleFuncWasm({ body: [0xff, 0xff] }),
        expectedStatus: 'malformed',
        expectedErrorCode: 'WASM_MALFORMED',
      },
      {
        name: 'malformed-unsatisfied-import',
        bytes: malformedUnsatisfiedImport,
        expectedStatus: 'malformed',
        expectedErrorCode: 'WASM_MALFORMED',
      },
      {
        name: 'oversized-module-binary',
        bytes: oversizedModule,
        expectedStatus: 'oversized',
        expectedErrorCode: 'OOM_LIMIT_EXCEEDED',
      },
      {
        name: 'resource-limit-excessive-memory-pages',
        bytes: excessiveMemoryModule,
        expectedStatus: 'resource_limit',
        expectedErrorCode: 'OOM_LIMIT_EXCEEDED',
      },
      {
        name: 'trap-unreachable-instruction',
        bytes: trapUnreachableModule,
        expectedStatus: 'trap',
        expectedErrorCode: 'WASM_TRAP',
      },
      {
        name: 'trap-integer-div-by-zero',
        bytes: trapDivByZeroModule,
        expectedStatus: 'trap',
        expectedErrorCode: 'WASM_TRAP',
      },
      {
        name: 'trap-out-of-bounds-memory-load',
        bytes: trapOobMemoryModule,
        expectedStatus: 'trap',
        expectedErrorCode: 'WASM_TRAP',
      },
      {
        name: 'trap-unbounded-recursion-stack-overflow',
        bytes: trapStackOverflowModule,
        expectedStatus: 'trap',
        expectedErrorCode: 'WASM_TRAP',
      },
      {
        name: 'timeout-infinite-loop-hard-termination',
        bytes: timeoutInfiniteLoopModule,
        expectedStatus: 'timeout',
        expectedErrorCode: 'TASK_TIMEOUT',
        useIsolatedWorker: true,
      },
    ];

    it('classifies every module in the adversarial WASM corpus without crashing the worker', async () => {
      expect(inspectWasmDeclaredMemoryPages(excessiveMemoryModule)).toBe(2048);

      for (const entry of ADVERSARIAL_WASM_CORPUS) {
        const outcome = await executeSandboxedWasmModule(entry.bytes, {
          exportName: 'run',
          args: entry.args ?? [],
          maxModuleBytes: 64 * 1024,
          maxMemoryPages: 32,
          timeoutMs: 150,
          isolatedRunner: entry.useIsolatedWorker ? runWasmInIsolatedWorker : undefined,
        });

        expect(outcome.status, `corpus case "${entry.name}" status`).toBe(entry.expectedStatus);
        if (entry.expectedErrorCode) {
          expect(outcome.errorCode, `corpus case "${entry.name}" errorCode`).toBe(entry.expectedErrorCode);
        }
        if (entry.expectedValue !== undefined) {
          expect(outcome.value, `corpus case "${entry.name}" value`).toBe(entry.expectedValue);
        }
      }

      // Worker remains healthy after running the entire adversarial corpus.
      const followUp = await executeSandboxedWasmModule(benignAddModule, {
        exportName: 'run',
        args: [100, 23],
      });
      expect(followUp.status).toBe('ok');
      expect(followUp.value).toBe(123);
    }, 15_000);

    it('classifies hard timeouts distinctly in AnalysisWorkerPool and survives subsequent tasks', async () => {
      const telemetry: AnalysisTelemetryEvent[] = [];
      const unsub = onAnalysisTelemetry((e) => telemetry.push(e));
      const pool = new AnalysisWorkerPool({
        concurrency: 2,
        defaultChunkSize: 1,
        yieldBetweenChunks: true,
      });

      try {
        // Large yielded collection with an aggressive 1ms timeout must be classified as TASK_TIMEOUT.
        const values = Array.from({ length: 500 }, (_, i) => i + 1);
        await expect(
          analyzeSummaryStatistics(values, {
            pool,
            chunkSize: 1,
            timeoutMs: 1,
            bypassCache: true,
          }),
        ).rejects.toMatchObject({
          code: 'TASK_TIMEOUT',
        });

        const metricsAfterTimeout = pool.getMetrics();
        expect(metricsAfterTimeout.timedOutTasks).toBe(1);
        expect(metricsAfterTimeout.activeWorkers).toBe(0);
        expect(telemetry.some((e) => e.type === 'task_timeout')).toBe(true);

        // Pool must continue serving benign tasks cleanly after a hard timeout.
        const healthy = await analyzeSummaryStatistics([10, 20, 30], {
          pool,
          timeoutMs: 5_000,
          bypassCache: true,
        });
        expect(healthy.result.mean).toBe(20);
      } finally {
        unsub();
        pool.shutdown();
      }
    });

    it('keeps the Web Worker host alive across malformed, OOM, and timed-out messages', async () => {
      const messages: WorkerResponseMessage[] = [];
      let listener: ((event: MessageEvent<WorkerRequestMessage>) => void) | null = null;

      registerAnalysisWorkerHost({
        addEventListener: (_type, cb) => {
          listener = cb;
        },
        postMessage: (msg) => {
          messages.push(msg);
        },
      });

      expect(listener).not.toBeNull();

      // 1. Malformed payload (NaN fails Zod schema)
      await listener!({
        data: {
          type: 'EXECUTE_TASK',
          taskId: 'adv-malformed',
          payload: { operation: 'compute_summary', values: [Number.NaN] },
        },
      } as MessageEvent<WorkerRequestMessage>);

      // 2. Oversized payload tripping OOM budget
      await listener!({
        data: {
          type: 'EXECUTE_TASK',
          taskId: 'adv-oom',
          flags: { maxMemoryBytes: 64 },
          payload: { operation: 'scan_entropy', payload: new Uint8Array(512) },
        },
      } as MessageEvent<WorkerRequestMessage>);

      // 3. Hard timeout on yielded chunked task
      await listener!({
        data: {
          type: 'EXECUTE_TASK',
          taskId: 'adv-timeout',
          chunkSize: 1,
          timeoutMs: 1,
          payload: {
            operation: 'compute_summary',
            values: Array.from({ length: 400 }, (_, i) => i),
          },
        },
      } as MessageEvent<WorkerRequestMessage>);

      // 4. Benign follow-up proves the worker host did not crash
      await listener!({
        data: {
          type: 'EXECUTE_TASK',
          taskId: 'benign-after-adversarial',
          chunkSize: 2,
          payload: { operation: 'compute_summary', values: [4, 8, 12] },
        },
      } as MessageEvent<WorkerRequestMessage>);

      await new Promise((r) => setTimeout(r, 40));

      expect(messages.find((m) => m.taskId === 'adv-malformed' && m.type === 'TASK_ERROR')).toMatchObject({
        type: 'TASK_ERROR',
        errorCode: 'SCHEMA_VALIDATION_FAILED',
      });
      expect(messages.find((m) => m.taskId === 'adv-oom' && m.type === 'TASK_ERROR')).toMatchObject({
        type: 'TASK_ERROR',
        errorCode: 'OOM_LIMIT_EXCEEDED',
      });
      expect(messages.find((m) => m.taskId === 'adv-timeout' && m.type === 'TASK_ERROR')).toMatchObject({
        type: 'TASK_ERROR',
        errorCode: 'TASK_TIMEOUT',
      });
      expect(
        messages.find((m) => m.taskId === 'benign-after-adversarial' && m.type === 'TASK_COMPLETE'),
      ).toBeDefined();
    });

    it('enforces single-entry and aggregate byte resource limits in AnalysisArtifactCache', async () => {
      const cache = new AnalysisArtifactCache({
        maxEntries: 10,
        maxEntryBytes: 256,
        maxTotalBytes: 512,
        enableIndexedDb: false,
      });

      // Oversized artifact (> maxEntryBytes) is rejected safely without crashing.
      await cache.set('scan_entropy', 'oversized-hash', 'x'.repeat(500));
      expect(cache.getStats().rejectedOversized).toBe(1);
      expect(cache.getStats().memoryEntries).toBe(0);
      expect(await cache.get('scan_entropy', 'oversized-hash')).toBeNull();

      // Multiple valid artifacts evict LRU entries to stay strictly <= maxTotalBytes.
      for (let i = 0; i < 6; i += 1) {
        await cache.set('compute_summary', `hash-${i}`, { id: i, data: 'a'.repeat(60) });
      }
      const stats = cache.getStats();
      expect(stats.memoryBytes).toBeLessThanOrEqual(512);
      expect(stats.memoryEntries).toBeLessThanOrEqual(4);
      // Oldest entry was evicted; newest entry is retained.
      expect(await cache.get('compute_summary', 'hash-0')).toBeNull();
      expect(await cache.get('compute_summary', 'hash-5')).not.toBeNull();
    });
  });
});
