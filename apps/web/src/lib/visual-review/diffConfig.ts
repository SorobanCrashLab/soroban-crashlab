/*
 * diffConfig.ts - #2298 / #2568
 * Deterministic diff rendering config: thresholds, masks, mode selection.
 * Artifact hashes bind review decisions to a specific rendered diff input.
 */

export type DiffMode = 'side-by-side' | 'onion-skin' | 'slider' | 'pixel-diff';

export interface DiffConfig {
  mode: DiffMode;
  threshold: number;
  maskRegions?: Array<{ x: number; y: number; w: number; h: number }>;
}

export const DEFAULT_DIFF_CONFIG: DiffConfig = {
  mode: 'side-by-side',
  threshold: 0,
};

/** Compares two visual artifact versions without treating diffs as approvals. */
export function artifactsDiffer(previousHash: string, nextHash: string): boolean {
  return previousHash !== nextHash;
export interface DiffArtifactIdentity {
  baselineKey: string;
  artifactHash: string;
}

function normalizeMaskRegions(maskRegions: DiffConfig['maskRegions']): Array<{
  x: number;
  y: number;
  w: number;
  h: number;
}> {
  return [...(maskRegions ?? [])]
    .map((region) => ({
      x: region.x,
      y: region.y,
      w: region.w,
      h: region.h,
    }))
    .sort((a, b) => a.x - b.x || a.y - b.y || a.w - b.w || a.h - b.h);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableValue(item));
  }
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        const next = (value as Record<string, unknown>)[key];
        if (next !== undefined) {
          acc[key] = stableValue(next);
        }
        return acc;
      }, {});
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

// Small deterministic FNV-1a hash for artifact identity. This is not a
// cryptographic primitive; it exists to bind approvals to exact artifact content.
export function hashArtifact(value: unknown): string {
  const input = typeof value === 'string' ? value : stableStringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function getBaselineKey(change: {
  suite: string;
  component: string;
  route?: string;
  viewport: string;
  theme: string;
  browser: string;
}): string {
  return [
    change.suite,
    change.component,
    change.route ?? '',
    change.viewport,
    change.theme,
    change.browser,
  ].join('|');
}

export function getArtifactHash(input: {
  baselineKey: string;
  beforeArtifact?: unknown;
  afterArtifact?: unknown;
  diffArtifact?: unknown;
  config?: DiffConfig;
}): string {
  return hashArtifact({
    baselineKey: input.baselineKey,
    beforeArtifact: input.beforeArtifact ?? null,
    afterArtifact: input.afterArtifact ?? null,
    diffArtifact: input.diffArtifact ?? null,
    config: {
      mode: input.config?.mode ?? DEFAULT_DIFF_CONFIG.mode,
      threshold: input.config?.threshold ?? DEFAULT_DIFF_CONFIG.threshold,
      maskRegions: normalizeMaskRegions(input.config?.maskRegions),
    },
  });
}
