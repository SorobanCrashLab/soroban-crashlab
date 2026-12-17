import { describe, it, expect } from 'vitest';
import { downsampleCorpusStats, UTILS_BOUNDARY } from './downsampler';
import { CorpusStatPoint } from '../../app/types';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectClientEntrypoints,
  evaluateTsInBrowserSandbox,
  scanClientChunks,
  scanClientModuleGraph,
} from '../../test/bundle-boundary';
import {
  runBoundaryCheck,
  scanClientChunksForNodeImports,
} from '../../../scripts/check-utils-boundary.mjs';

const WEB_ROOT = path.resolve(__dirname, '../../..');
const SRC_ROOT = path.resolve(__dirname, '../..');

describe('downsampleCorpusStats', () => {
  it('returns original series when length is below targetPoints', () => {
    const smallSeries: CorpusStatPoint[] = [
      { ts: 100, corpusSize: 10, edgesFound: 5, totalEdges: 100, execsPerSec: 50, coveragePct: 12.5 },
      { ts: 200, corpusSize: 15, edgesFound: 8, totalEdges: 100, execsPerSec: 55, coveragePct: 15.0 },
    ];
    const result = downsampleCorpusStats(smallSeries, 500);
    expect(result).toEqual(smallSeries);
  });

  it('guarantees monotonic timestamp ordering', () => {
    const points: CorpusStatPoint[] = Array.from({ length: 1000 }, (_, i) => ({
      ts: 1000 + i * 10,
      corpusSize: 100 + (i % 50),
      edgesFound: 400 + (i % 50),
      totalEdges: 1000,
      execsPerSec: 200 + Math.sin(i) * 50,
      coveragePct: Math.min(100, (i / 1000) * 80 + (i % 5)),
    }));

    const result = downsampleCorpusStats(points, 200);

    for (let i = 1; i < result.length; i++) {
      expect(result[i].ts).toBeGreaterThan(result[i - 1].ts);
    }
  });

  it('preserves visual extremes (peaks and troughs)', () => {
    const points: CorpusStatPoint[] = Array.from({ length: 1000 }, (_, i) => ({
      ts: 1000 + i * 10,
      corpusSize: 100,
      edgesFound: 400,
      totalEdges: 1000,
      execsPerSec: 200,
      coveragePct: 50,
    }));

    points[250] = { ts: 3500, corpusSize: 100, edgesFound: 999, totalEdges: 1000, execsPerSec: 200, coveragePct: 99.9 };
    points[750] = { ts: 8500, corpusSize: 100, edgesFound: 1, totalEdges: 1000, execsPerSec: 200, coveragePct: 0.1 };

    const result = downsampleCorpusStats(points, 100);

    const hasPeak = result.some((p) => p.coveragePct === 99.9);
    const hasTrough = result.some((p) => p.coveragePct === 0.1);

    expect(hasPeak).toBe(true);
    expect(hasTrough).toBe(true);
  });
});

describe('utils browser/server boundary (HRD-107 / HRD-158)', () => {
  it('declares explicit browser-safe boundary and executes in a browser VM without Node globals', () => {
    expect(UTILS_BOUNDARY).toBe('browser-safe');

    const exported = evaluateTsInBrowserSandbox(path.resolve(__dirname, 'downsampler.ts'));
    expect(exported.UTILS_BOUNDARY).toBe('browser-safe');
    const fn = exported.downsampleCorpusStats as typeof downsampleCorpusStats;
    const sample: CorpusStatPoint[] = Array.from({ length: 20 }, (_, i) => ({
      ts: 1000 + i * 10,
      corpusSize: 10 + i,
      edgesFound: 20 + i,
      totalEdges: 100,
      execsPerSec: 50,
      coveragePct: i * 4,
    }));
    const reduced = fn(sample, 6);
    expect(reduced.length).toBeGreaterThan(0);
    expect(reduced.length).toBeLessThanOrEqual(6);

    expect(() => evaluateTsInBrowserSandbox(path.resolve(__dirname, 'server-only.ts'))).toThrow(
      /server-only utility imported in browser bundle/,
    );
  });

  it('barrel exports browser-safe utilities without server-only modules', () => {
    const barrel = fs.readFileSync(path.resolve(__dirname, 'index.ts'), 'utf8');
    expect(barrel).not.toMatch(/server-only/);
    expect(barrel).toMatch(/downsampleCorpusStats/);
    expect(barrel).toMatch(/UTILS_BOUNDARY/);
  });

  it('recursively verifies all client entrypoints and utils have zero transitive node: or server-only imports', () => {
    const entries = collectClientEntrypoints(SRC_ROOT);
    expect(entries.length).toBeGreaterThan(0);

    const scan = scanClientModuleGraph(SRC_ROOT, entries);
    expect(scan.violations).toEqual([]);
  });

  it('fails with violating file names when a client module transitively imports node: or server-only utils', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-boundary-graph-'));
    try {
      const appDir = path.join(tmpRoot, 'app');
      const utilsDir = path.join(tmpRoot, 'lib', 'utils');
      fs.mkdirSync(appDir, { recursive: true });
      fs.mkdirSync(utilsDir, { recursive: true });

      fs.writeFileSync(
        path.join(utilsDir, 'server-only.ts'),
        "import fs from 'node:fs';\nexport const readSecret = () => fs.existsSync('/tmp');\n",
      );
      fs.writeFileSync(
        path.join(utilsDir, 'leaky-helper.ts'),
        "import { createHash } from 'node:crypto';\nexport const hash = (v: string) => createHash('sha256').update(v).digest('hex');\n",
      );
      fs.writeFileSync(
        path.join(utilsDir, 'type-safe-helper.ts'),
        "import type { Stats } from 'node:fs';\nexport type FileStats = Stats;\nexport const ok = (x: number) => x + 1;\n",
      );
      fs.writeFileSync(
        path.join(appDir, 'LeakyClientWidget.tsx'),
        "'use client';\nimport { hash } from '../lib/utils/leaky-helper';\nexport const Widget = () => hash('abc');\n",
      );
      fs.writeFileSync(
        path.join(appDir, 'ServerImportWidget.tsx'),
        "'use client';\nimport { readSecret } from '../lib/utils/server-only';\nexport const Bad = () => readSecret();\n",
      );
      fs.writeFileSync(
        path.join(appDir, 'TypeOnlyClientWidget.tsx'),
        "'use client';\nimport { ok, type FileStats } from '../lib/utils/type-safe-helper';\nexport type { FileStats };\nexport const Good = () => ok(1);\n",
      );

      const entries = collectClientEntrypoints(tmpRoot, ['app']);
      const scan = scanClientModuleGraph(tmpRoot, entries);

      expect(scan.violations.map((v) => v.chain)).toEqual(
        expect.arrayContaining([
          ['app/LeakyClientWidget.tsx', 'lib/utils/leaky-helper.ts', 'node:crypto'],
          ['app/ServerImportWidget.tsx', 'lib/utils/server-only.ts'],
        ]),
      );
      expect(scan.violations.some((v) => v.entryFile === 'app/TypeOnlyClientWidget.tsx')).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('scans compiled client chunks and fails on drift with exact chunk file names', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-boundary-chunks-'));
    try {
      const chunksDir = path.join(tmpDir, '.next', 'static', 'chunks', 'app');
      fs.mkdirSync(chunksDir, { recursive: true });
      fs.writeFileSync(
        path.join(chunksDir, 'dashboard-clean-123.js'),
        'export function render() { return "ok"; }\n',
      );
      fs.writeFileSync(
        path.join(chunksDir, 'leaky-route-456.js'),
        'const fs = require("node:fs");\nimport { createHash } from "node:crypto";\nexport const x = __WEBPACK_EXTERNAL_MODULE_node_process__;\n',
      );
      fs.writeFileSync(
        path.join(chunksDir, 'dynamic-leak-789.js'),
        'async function load() { return await import("node:child_process"); }\n',
      );

      const scan = scanClientChunks(path.join(tmpDir, '.next', 'static', 'chunks'));
      expect(scan.exists).toBe(true);
      expect(scan.scannedFiles).toBe(3);
      expect(scan.violations.map((v) => `${v.file}:${v.specifier}`)).toEqual(
        expect.arrayContaining([
          'app/leaky-route-456.js:node:fs',
          'app/leaky-route-456.js:node:crypto',
          'app/leaky-route-456.js:__WEBPACK_EXTERNAL_MODULE_node_process__',
          'app/dynamic-leak-789.js:node:child_process',
        ]),
      );
      expect(scan.violations.some((v) => v.file.includes('dashboard-clean-123.js'))).toBe(false);

      const cliScan = scanClientChunksForNodeImports(path.join(tmpDir, '.next', 'static', 'chunks'));
      expect(cliScan.violations.length).toBeGreaterThanOrEqual(4);

      const checkResult = runBoundaryCheck({
        cwd: WEB_ROOT,
        requireChunks: true,
        chunksDir: path.join(tmpDir, '.next', 'static', 'chunks'),
      });
      expect(checkResult.ok).toBe(false);
      expect(checkResult.errors.join('\n')).toContain('app/leaky-route-456.js');
      expect(checkResult.errors.join('\n')).toContain('app/dynamic-leak-789.js');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes build boundary check on the workspace and verifies any built .next client chunks', () => {
    const result = runBoundaryCheck({ cwd: WEB_ROOT, requireChunks: false });
    expect(result.ok, result.errors.join('\n')).toBe(true);
  });
});

