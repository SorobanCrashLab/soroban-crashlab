/*
 * ingest.ts - #2298 / #2568
 * Ingest and index snapshot runs/suites/changed files from CI artifacts
 * (by PR/branch/commit/suite). Artifact hashes are computed during ingest so
 * approvals can be bound to the reviewed artifact version.
 */

import { getArtifactHash, getBaselineKey, type DiffConfig } from './diffConfig';

export interface SnapshotChange {
  id: string;
  runId: string;
  suite: string;
  component: string;
  route?: string;
  viewport: string;
  theme: string;
  browser: string;
  flakeScore: number;
  status: 'changed' | 'new' | 'removed';
  baselineKey: string;
  artifactHash: string;
  beforeArtifact?: unknown;
  afterArtifact?: unknown;
  diffArtifact?: unknown;
}

export interface SnapshotRun {
  id: string;
  pr?: string;
  branch?: string;
  commit?: string;
  artifactHash?: string;
  suites: string[];
  changes: SnapshotChange[];
  artifactUrl?: string;
}

export function indexSnapshotArtifact(raw: unknown): SnapshotRun {
  // Phase 1: map raw artifact JSON onto the run index model.
  const run = raw as SnapshotRun & { artifact_hash?: string };
  const artifactHash = run.artifactHash ?? run.artifact_hash;
  return artifactHash === undefined
    ? { ...run }
    : { ...run, artifactHash };
type RawChange = Partial<SnapshotChange> & {
  before?: unknown;
  after?: unknown;
  diff?: unknown;
  baselineKey?: string;
  artifactHash?: string;
};

type RawRun = Partial<Omit<SnapshotRun, 'changes'>> & {
  changes?: RawChange[];
  diffConfig?: DiffConfig;
};

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asStatus(value: unknown): SnapshotChange['status'] {
  return value === 'new' || value === 'removed' || value === 'changed' ? value : 'changed';
}

function normalizeChange(raw: RawChange, runId: string, diffConfig?: DiffConfig): SnapshotChange {
  const suite = asString(raw.suite);
  const component = asString(raw.component);
  const viewport = asString(raw.viewport);
  const theme = asString(raw.theme);
  const browser = asString(raw.browser);
  const baselineKey =
    asString(raw.baselineKey) ||
    getBaselineKey({
      suite,
      component,
      route: typeof raw.route === 'string' ? raw.route : undefined,
      viewport,
      theme,
      browser,
    });
  const beforeArtifact = raw.beforeArtifact ?? raw.before;
  const afterArtifact = raw.afterArtifact ?? raw.after;
  const diffArtifact = raw.diffArtifact ?? raw.diff;
  const artifactHash =
    asString(raw.artifactHash) ||
    getArtifactHash({
      baselineKey,
      beforeArtifact,
      afterArtifact,
      diffArtifact,
      config: diffConfig,
    });

  return {
    id: asString(raw.id),
    runId: asString(raw.runId, runId),
    suite,
    component,
    route: typeof raw.route === 'string' ? raw.route : undefined,
    viewport,
    theme,
    browser,
    flakeScore: asNumber(raw.flakeScore),
    status: asStatus(raw.status),
    baselineKey,
    artifactHash,
    ...(beforeArtifact !== undefined ? { beforeArtifact } : {}),
    ...(afterArtifact !== undefined ? { afterArtifact } : {}),
    ...(diffArtifact !== undefined ? { diffArtifact } : {}),
  };
}

export function indexSnapshotArtifact(raw: unknown, diffConfig?: DiffConfig): SnapshotRun {
  const source = (raw ?? {}) as RawRun;
  const runId = asString(source.id);
  const changes = Array.isArray(source.changes)
    ? source.changes.map((change) => normalizeChange(change ?? {}, runId, diffConfig))
    : [];

  return {
    id: runId,
    ...(typeof source.pr === 'string' ? { pr: source.pr } : {}),
    ...(typeof source.branch === 'string' ? { branch: source.branch } : {}),
    ...(typeof source.commit === 'string' ? { commit: source.commit } : {}),
    suites: Array.isArray(source.suites) ? source.suites.filter((s): s is string => typeof s === 'string') : [],
    changes,
    ...(typeof source.artifactUrl === 'string' ? { artifactUrl: source.artifactUrl } : {}),
  };
}
