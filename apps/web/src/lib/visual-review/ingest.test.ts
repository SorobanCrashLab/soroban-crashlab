import { describe, expect, it } from 'vitest';
import { getArtifactHash, getBaselineKey } from './diffConfig';
import { indexSnapshotArtifact } from './ingest';

describe('visual review ingest artifact hashing', () => {
  it('computes baselineKey and artifactHash for indexed changes', () => {
    const run = indexSnapshotArtifact({
      id: 'run-1',
      pr: '2568',
      suites: ['storybook'],
      changes: [
        {
          id: 'change-1',
          suite: 'storybook',
          component: 'Button',
          route: '/components/button',
          viewport: 'desktop',
          theme: 'light',
          browser: 'chromium',
          flakeScore: 0.01,
          status: 'changed',
          beforeArtifact: 'before-png-v1',
          afterArtifact: 'after-png-v1',
          diffArtifact: 'diff-png-v1',
        },
      ],
    });

    const expectedBaselineKey = getBaselineKey(run.changes[0]);
    expect(run.changes[0].baselineKey).toBe(expectedBaselineKey);
    expect(run.changes[0].artifactHash).toBe(
      getArtifactHash({
        baselineKey: expectedBaselineKey,
        beforeArtifact: 'before-png-v1',
        afterArtifact: 'after-png-v1',
        diffArtifact: 'diff-png-v1',
      }),
    );
  });

  it('produces a different artifactHash when the same baseline gets a new artifact', () => {
    const before = indexSnapshotArtifact({
      id: 'run-1',
      suites: ['storybook'],
      changes: [
        {
          id: 'change-1',
          suite: 'storybook',
          component: 'Button',
          viewport: 'desktop',
          theme: 'light',
          browser: 'chromium',
          flakeScore: 0,
          status: 'changed',
          afterArtifact: 'after-v1',
        },
      ],
    });
    const after = indexSnapshotArtifact({
      id: 'run-2',
      suites: ['storybook'],
      changes: [
        {
          id: 'change-2',
          suite: 'storybook',
          component: 'Button',
          viewport: 'desktop',
          theme: 'light',
          browser: 'chromium',
          flakeScore: 0,
          status: 'changed',
          afterArtifact: 'after-v2',
        },
      ],
    });

    expect(after.changes[0].baselineKey).toBe(before.changes[0].baselineKey);
    expect(after.changes[0].artifactHash).not.toBe(before.changes[0].artifactHash);
  });

  it('preserves an explicit artifactHash when provided by CI', () => {
    const run = indexSnapshotArtifact({
      id: 'run-1',
      suites: ['storybook'],
      changes: [
        {
          id: 'change-1',
          suite: 'storybook',
          component: 'Button',
          viewport: 'desktop',
          theme: 'light',
          browser: 'chromium',
          flakeScore: 0,
          status: 'changed',
          artifactHash: 'sha256:provided-by-ci',
          afterArtifact: 'after-v1',
        },
      ],
    });

    expect(run.changes[0].artifactHash).toBe('sha256:provided-by-ci');
  });
});
