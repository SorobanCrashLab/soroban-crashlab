/**
 * Version-history registry for the wire schemas covered by the compatibility
 * suite (issue #2605, HRD-145).
 *
 * Why this exists: adding a required field (or narrowing an enum) to a response
 * or request schema silently breaks every older client that still sends or
 * expects the previous document shape. Unit tests that only exercise *current*
 * fixtures cannot catch that — a schema change and its test fixture tend to be
 * updated in the same commit. This registry pins each covered schema to an
 * ordered list of versions with dated provenance, and the helpers below let the
 * suite verify invariants against historical wire documents:
 *
 *   1. every historical document either validates against the *current*
 *      schema or has a registered migration that makes it validate, and
 *   2. a change that stops a previously-valid document from parsing is
 *      reported as breaking (breaking changes fail) instead of passing
 *      vacuously.
 *
 * Fixture provenance (which commit each historical shape came from) is
 * documented in `./README.md`.
 */

import type { z } from 'zod';

/** One entry in a schema's ordered version history. */
export interface SchemaVersionRecord {
  /** Monotonic version number; the first version is always 1. */
  version: number;
  /** ISO date (`YYYY-MM-DD`) or release label the version became current. */
  introduced: string;
  /** Human-readable description of what changed and which commit did it. */
  summary: string;
  /**
   * Whether this version *could* reject documents that earlier versions
   * accepted. Non-breaking changes (strip-instead-of-reject, Zod-internal
   * signature fixes) are recorded as `false` even though they changed the
   * schema source, so readers can tell source churn from wire breakage.
   */
  breaking: boolean;
}

/** Registry entry for one covered schema key. */
export interface SchemaHistoryEntry {
  /** Stable key, e.g. `api.artifacts-response`. Must equal its map key. */
  key: string;
  /** Current version number; always equals the last entry's `version`. */
  current: number;
  /** Ordered (ascending, gap-free from 1) version history. */
  versions: SchemaVersionRecord[];
}

/**
 * The registry itself. Keys are stable identifiers used for fixture file
 * names (`<key>.v<n>.json`) and test names, so renaming a key would orphan
 * fixtures — the suite fails on orphans, which keeps names honest.
 *
 * Provenance for every version below comes from
 * `git log --oneline -- apps/web/src/lib/schemas/api.ts apps/web/src/lib/schemas/fees.ts apps/web/src/lib/schemas/integrations/jira.ts`
 * (see `./README.md` for the per-fixture mapping).
 */
export const SCHEMA_HISTORY = {
  'api.analytics-events-response': {
    key: 'api.analytics-events-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 re-exported the analytics events response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.analytics-trends-response': {
    key: 'api.analytics-trends-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 re-exported the analytics trends response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.artifacts-response': {
    key: 'api.artifacts-response',
    current: 2,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary:
          'fdfbca8 introduced response validation; ArtifactMetadataSchema used .passthrough(), so stored records carrying extra keys (e.g. runId/type) round-tripped untouched.',
        breaking: false,
      },
      {
        version: 2,
        introduced: '2026-09-24',
        summary:
          '27b6939 removed .passthrough() from ArtifactMetadataSchema: unknown metadata keys are now stripped instead of preserved. Stripping does not reject, so v1 documents still validate.',
        breaking: false,
      },
    ],
  },
  'api.artifact-metadata': {
    key: 'api.artifact-metadata',
    current: 2,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary:
          'fdfbca8 introduced ArtifactMetadataSchema with passthrough for stored metadata fields such as runId and type.',
        breaking: false,
      },
      {
        version: 2,
        introduced: '2026-09-24',
        summary:
          '27b6939 removed passthrough; unknown fields are stripped, while previously valid documents remain accepted.',
        breaking: false,
      },
    ],
  },
  'api.campaign-response': {
    key: 'api.campaign-response',
    current: 2,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced CampaignResponseSchema with a record-valued campaign.',
        breaking: false,
      },
      {
        version: 2,
        introduced: '2026-12-15',
        summary:
          '2b8ba84 made the record key type explicit for Zod v4; accepted documents are unchanged.',
        breaking: false,
      },
    ],
  },
  'api.webhook-config': {
    key: 'api.webhook-config',
    current: 2,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary:
          'fdfbca8 introduced WebhookConfigSchema; secret/maxRetries/timeoutMs/headers are optional, so older configs omit them entirely.',
        breaking: false,
      },
      {
        version: 2,
        introduced: '2026-12-15',
        summary:
          '2b8ba84 made z.record key types explicit for the Zod v4 upgrade. Type-level only: accepted documents are unchanged.',
        breaking: false,
      },
    ],
  },
  'api.run-issues-response': {
    key: 'api.run-issues-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the run issue-links response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.run-tags-response': {
    key: 'api.run-tags-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the run tags response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.run-annotations-response': {
    key: 'api.run-annotations-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the run annotations response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.remove-artifact-response': {
    key: 'api.remove-artifact-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the remove-artifact response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.notification-feed-item': {
    key: 'api.notification-feed-item',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the notification feed item contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.notifications-response': {
    key: 'api.notifications-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary:
          'fdfbca8 introduced NotificationsResponseSchema; unchanged since (severity enum info|success|warning|error).',
        breaking: false,
      },
    ],
  },
  'api.webhooks-response': {
    key: 'api.webhooks-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the webhooks list response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.integration': {
    key: 'api.integration',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the integration item contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.integrations-response': {
    key: 'api.integrations-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 introduced the integrations list response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'api.webhook-history-response': {
    key: 'api.webhook-history-response',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-24',
        summary: 'fdfbca8 re-exported the webhook history response contract; unchanged since.',
        breaking: false,
      },
    ],
  },
  'fees.campaign-insight': {
    key: 'fees.campaign-insight',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-10-22',
        summary:
          '8dc782d (#2174, W5-A12/H13) introduced CampaignFeeInsightSchema for GET /api/campaigns/[id]/fees; unchanged since.',
        breaking: false,
      },
    ],
  },
  'fees.run-summary': {
    key: 'fees.run-summary',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-10-22',
        summary:
          '8dc782d (#2174, W5-A12/H13) introduced RunFeeSummarySchema for GET /api/runs/[id]/fee-summary; unchanged since.',
        breaking: false,
      },
    ],
  },
  'fees.campaign-insight-envelope': {
    key: 'fees.campaign-insight-envelope',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-10-22',
        summary: '8dc782d introduced the campaign fee response envelope; unchanged since.',
        breaking: false,
      },
    ],
  },
  'fees.run-summary-envelope': {
    key: 'fees.run-summary-envelope',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-10-22',
        summary: '8dc782d introduced the run fee response envelope; unchanged since.',
        breaking: false,
      },
    ],
  },
  'jira.create-issue': {
    key: 'jira.create-issue',
    current: 1,
    versions: [
      {
        version: 1,
        introduced: '2026-09-25',
        summary:
          'd743609 migrated the manual /api/integrations/jira body validation to JiraCreateIssueSchema; unchanged since.',
        breaking: false,
      },
    ],
  },
} satisfies Record<string, SchemaHistoryEntry>;

/** Union of the registered schema keys. */
export type SchemaKey = keyof typeof SCHEMA_HISTORY;

/** Transform a document from one schema version to the next. */
export type SchemaMigration = (document: unknown) => unknown;

/** Migrations are keyed by the version they read and advance to version + 1. */
export type SchemaMigrationRegistry = Partial<
  Record<SchemaKey, Partial<Record<number, SchemaMigration>>>
>;

/** Add a migration here whenever a breaking schema version is intentionally introduced. */
export const SCHEMA_MIGRATIONS: SchemaMigrationRegistry = {};

/** All registered schema keys. */
export function schemaKeys(): SchemaKey[] {
  return Object.keys(SCHEMA_HISTORY) as SchemaKey[];
}

/**
 * Apply the registered migrations from a historical version to the current one.
 * Breaking versions without a migration are rejected instead of silently
 * accepting or dropping an old document.
 */
export function migrateHistoricalDocument(
  schemaKey: string,
  fromVersion: number,
  document: unknown,
  migrations: SchemaMigrationRegistry = SCHEMA_MIGRATIONS,
): unknown {
  const entry = SCHEMA_HISTORY[schemaKey as SchemaKey];
  if (!entry || !isRegisteredVersion(schemaKey, fromVersion)) {
    throw new Error(`cannot migrate unregistered schema version "${schemaKey}" v${fromVersion}`);
  }

  let migrated = document;
  for (let version = fromVersion; version < entry.current; version += 1) {
    const next = entry.versions.find((record) => record.version === version + 1);
    if (!next) {
      throw new Error(`missing history for "${schemaKey}" v${version + 1}`);
    }

    const migration = migrations[schemaKey as SchemaKey]?.[version];
    if (next.breaking && !migration) {
      throw new Error(
        `breaking schema version "${schemaKey}" v${next.version} requires a migration from v${version}`,
      );
    }
    if (migration) migrated = migration(migrated);
  }
  return migrated;
}

/**
 * Current version for every registered schema, keyed by schema key.
 * The suite uses this to assert the registry and the on-disk fixtures stay
 * in sync when someone bumps a version.
 */
export function currentSchemaVersions(): Record<string, number> {
  const current: Record<string, number> = {};
  for (const [key, entry] of Object.entries(SCHEMA_HISTORY)) {
    current[key] = entry.current;
  }
  return current;
}

/** Result of checking a document against a schema under version control. */
export type CompatibilityReport = { ok: true } | { ok: false; issues: string[] };

/**
 * Check a document against a covered schema.
 *
 * Two gates, both required by issue #2605:
 *   - the schema key must be registered in {@link SCHEMA_HISTORY}; an unknown
 *     key means the document is *not* registered against a known version and
 *     the suite must not vouch for it (a typo in a fixture name or key would
 *     otherwise silently skip coverage);
 *   - the document must pass `schema.safeParse`, with per-path issues on
 *     failure so a failing fixture prints *why* it broke.
 */
export function compatibilityReport(
  schemaKey: string,
  document: unknown,
  schema: z.ZodType,
): CompatibilityReport {
  if (!(schemaKey in SCHEMA_HISTORY)) {
    return {
      ok: false,
      issues: [`schema key "${schemaKey}" is not registered in SCHEMA_HISTORY`],
    };
  }
  const result = schema.safeParse(document);
  if (result.success) {
    return { ok: true };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${path}: ${issue.message}`;
    }),
  };
}

/** Deterministic fixture file name for a (schema key, version) pair. */
export function fixtureFileName(schemaKey: string, version: number): string {
  return `${schemaKey}.v${version}.json`;
}

/**
 * Inverse of {@link fixtureFileName}. Returns `null` for files that do not
 * follow the `<schemaKey>.v<n>.json` convention so the orphan check can flag
 * them instead of guessing.
 */
export function parseFixtureFileName(
  name: string,
): { schemaKey: string; version: number } | null {
  const match = /^(.+)\.v(\d+)\.json$/.exec(name);
  if (!match) return null;
  return { schemaKey: match[1], version: Number(match[2]) };
}

/** Whether a (schema key, version) pair is registered in the history. */
export function isRegisteredVersion(schemaKey: string, version: number): boolean {
  const entry = SCHEMA_HISTORY[schemaKey as SchemaKey];
  if (!entry) return false;
  return entry.versions.some((record) => record.version === version);
}

/**
 * Throwing variant of {@link isRegisteredVersion}: a fixture document must be
 * registered against a known version before it may be used as evidence that
 * "old documents still validate".
 */
export function assertRegisteredVersion(schemaKey: string, version: number): void {
  if (!isRegisteredVersion(schemaKey, version)) {
    throw new Error(
      `document for "${schemaKey}" is not registered against known version v${version}; ` +
        'add it to SCHEMA_HISTORY (and its fixture to compat/fixtures/) first',
    );
  }
}

/** Outcome of comparing one document across two schema versions. */
export interface BreakingChangeDetection {
  /** True iff the document validated before but no longer validates. */
  breaking: boolean;
  /** Parse issues explaining why the document stopped validating. */
  issues: string[];
}

/**
 * A change is *breaking* when a document that validated at version N no longer
 * validates at the current version. Documents that never validated at the
 * baseline are not evidence of a regression (they were already broken), so
 * they report `breaking: false` with a note instead of throwing.
 *
 * The suite calls this with the last known-good schema as `schemaAtVersion`
 * and the candidate schema as `schemaAtCurrent`; production code never calls
 * it — it exists so tests can prove the detector actually fires (and does not
 * fire spuriously) rather than passing vacuously.
 */
export function detectBreakingChange(params: {
  document: unknown;
  /** Schema the document is known to have validated against (version N). */
  schemaAtVersion: z.ZodType;
  /** Candidate/current schema being checked for regressions. */
  schemaAtCurrent: z.ZodType;
}): BreakingChangeDetection {
  const before = params.schemaAtVersion.safeParse(params.document);
  if (!before.success) {
    return {
      breaking: false,
      issues: ['document did not validate at the baseline version; nothing to compare'],
    };
  }
  const after = params.schemaAtCurrent.safeParse(params.document);
  if (after.success) {
    return { breaking: false, issues: [] };
  }
  return {
    breaking: true,
    issues: after.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${path}: ${issue.message}`;
    }),
  };
}

/**
 * Throwing wrapper around {@link detectBreakingChange} for tests that want a
 * hard failure with the offending paths in the message.
 */
export function assertNoBreakingChange(params: {
  document: unknown;
  schemaAtVersion: z.ZodType;
  schemaAtCurrent: z.ZodType;
}): void {
  const detection = detectBreakingChange(params);
  if (detection.breaking) {
    throw new Error(
      `breaking change: document no longer validates against the current schema —\n` +
        detection.issues.map((issue) => `  - ${issue}`).join('\n'),
    );
  }
}
