import { describe, it, expect } from 'vitest';
import { downsampleCorpusStats } from './downsampler';
import { CorpusStatPoint } from '../../app/types';
import fs from 'node:fs';
import path from 'node:path';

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

describe('utils browser/server boundary (HRD-107)', () => {
  it('browser-safe utils do not import node process/fs modules', () => {
    const dir = path.resolve(__dirname);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'server-only.ts');
    for (const file of files) {
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(src, `${file} must not import node:fs`).not.toMatch(/from ['\"]node:fs['\"]/);
      expect(src, `${file} must not import node:process`).not.toMatch(/from ['\"]node:process['\"]/);
      expect(src, `${file} must not use process\.`).not.toMatch(/\bprocess\./);
      expect(src, `${file} must not require fs`).not.toMatch(/require\(['\"]fs['\"]\)/);
    }
  });

  it('server-only module declares explicit boundary', () => {
    const serverOnly = fs.readFileSync(path.resolve(__dirname, 'server-only.ts'), 'utf8');
    expect(serverOnly).toMatch(/server-only utility imported in browser bundle/);
    expect(serverOnly).toMatch(/typeof window/);
  });

  it('barrel does not export server-only utilities', () => {
    const barrel = fs.readFileSync(path.resolve(__dirname, 'index.ts'), 'utf8');
    expect(barrel).not.toMatch(/server-only/);
    expect(barrel).toMatch(/downsampleCorpusStats/);
  });
});
