import { describe, expect, it } from 'vitest';
import { getArtifactHash, getBaselineKey, hashArtifact, stableStringify } from './diffConfig';

describe('visual review diffConfig artifact hashing', () => {
  it('builds a stable baseline key', () => {
    expect(
      getBaselineKey({
        suite: 'storybook',
        component: 'Button',
        route: '/components/button',
        viewport: 'desktop',
        theme: 'dark',
        browser: 'chromium',
      }),
    ).toBe('storybook|Button|/components/button|desktop|dark|chromium');
  });

  it('hashes equivalent objects deterministically regardless of key order', () => {
    const a = { baselineKey: 'k', afterArtifact: { b: 2, a: 1 }, beforeArtifact: { x: true } };
    const b = { beforeArtifact: { x: true }, afterArtifact: { a: 1, b: 2 }, baselineKey: 'k' };
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(hashArtifact(a)).toBe(hashArtifact(b));
  });

  it('changes the artifact hash when artifact content changes', () => {
    const base = {
      baselineKey: 'storybook|Button||desktop|dark|chromium',
      beforeArtifact: 'before-v1',
      afterArtifact: 'after-v1',
      diffArtifact: 'diff-v1',
    };
    const changed = { ...base, afterArtifact: 'after-v2' };
    expect(getArtifactHash(base)).not.toBe(getArtifactHash(changed));
  });

  it('changes the artifact hash when diff config changes', () => {
    const input = {
      baselineKey: 'storybook|Button||desktop|dark|chromium',
      beforeArtifact: 'before-v1',
      afterArtifact: 'after-v1',
      diffArtifact: 'diff-v1',
    };
    expect(getArtifactHash({ ...input, config: { mode: 'side-by-side', threshold: 0 } })).not.toBe(
      getArtifactHash({ ...input, config: { mode: 'pixel-diff', threshold: 0.1 } }),
    );
  });
});
