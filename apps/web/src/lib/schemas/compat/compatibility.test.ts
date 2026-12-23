/**
 * Schema compatibility suite (issue #2605, HRD-145).
 *
 * Guards the wire contracts in `../api.ts`, `../fees.ts` and
 * `../integrations/jira.ts` against silent breakage of older clients:
 *
 *   1. **Old documents still load** — every historical fixture in
 *      `./fixtures/` is migrated through the registered version steps and
 *      must parse with the *current* schema.
 *   2. **Breaking changes fail** — deliberately breaking variants of real
 *      schemas are checked against those same fixtures to prove the detector
 *      fires (and stays quiet when nothing changed), so section 1 cannot pass
 *      vacuously.
 *   3. **Version history is tracked** — the registry in `./history.ts` must
 *      stay ordered, complete, and exactly in sync with the fixture files on
 *      disk (no missing fixtures, no orphans).
 *
 * Fixtures are real documents (see `./README.md` for per-file git provenance)
 * loaded from disk with `fs.readFileSync` + `JSON.parse`, matching how other
 * tests in this repo read fixture data (e.g. `src/test/perf-harness.test.ts`).
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import * as ApiSchemas from '../api';
import * as FeeSchemas from '../fees';
import * as JiraSchemas from '../integrations/jira';
import {
  SCHEMA_HISTORY,
  SCHEMA_MIGRATIONS,
  assertNoBreakingChange,
  assertRegisteredVersion,
  compatibilityReport,
  currentSchemaVersions,
  detectBreakingChange,
  fixtureFileName,
  isRegisteredVersion,
  migrateHistoricalDocument,
  parseFixtureFileName,
} from './history';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');

/**
 * Every schema under test, keyed by its registry key. Kept in the test file
 * (rather than `history.ts`) so the registry stays runtime-importable without
 * pulling production schemas into consumers that only need version metadata.
 */
const SCHEMA_EXPORTS: Record<string, { key: string; schema: z.ZodType }> = {
  'api.AnalyticsEventsResponseSchema': {
    key: 'api.analytics-events-response',
    schema: ApiSchemas.AnalyticsEventsResponseSchema,
  },
  'api.AnalyticsTrendsResponseSchema': {
    key: 'api.analytics-trends-response',
    schema: ApiSchemas.AnalyticsTrendsResponseSchema,
  },
  'api.ArtifactMetadataSchema': {
    key: 'api.artifact-metadata',
    schema: ApiSchemas.ArtifactMetadataSchema,
  },
  'api.ArtifactsResponseSchema': {
    key: 'api.artifacts-response',
    schema: ApiSchemas.ArtifactsResponseSchema,
  },
  'api.CampaignResponseSchema': {
    key: 'api.campaign-response',
    schema: ApiSchemas.CampaignResponseSchema,
  },
  'api.IntegrationSchema': {
    key: 'api.integration',
    schema: ApiSchemas.IntegrationSchema,
  },
  'api.IntegrationsResponseSchema': {
    key: 'api.integrations-response',
    schema: ApiSchemas.IntegrationsResponseSchema,
  },
  'api.NotificationFeedItemSchema': {
    key: 'api.notification-feed-item',
    schema: ApiSchemas.NotificationFeedItemSchema,
  },
  'api.NotificationsResponseSchema': {
    key: 'api.notifications-response',
    schema: ApiSchemas.NotificationsResponseSchema,
  },
  'api.RemoveArtifactResponseSchema': {
    key: 'api.remove-artifact-response',
    schema: ApiSchemas.RemoveArtifactResponseSchema,
  },
  'api.RunAnnotationsResponseSchema': {
    key: 'api.run-annotations-response',
    schema: ApiSchemas.RunAnnotationsResponseSchema,
  },
  'api.RunIssuesResponseSchema': {
    key: 'api.run-issues-response',
    schema: ApiSchemas.RunIssuesResponseSchema,
  },
  'api.RunTagsResponseSchema': {
    key: 'api.run-tags-response',
    schema: ApiSchemas.RunTagsResponseSchema,
  },
  'api.WebhookConfigSchema': {
    key: 'api.webhook-config',
    schema: ApiSchemas.WebhookConfigSchema,
  },
  'api.WebhookHistoryResponseSchema': {
    key: 'api.webhook-history-response',
    schema: ApiSchemas.WebhookHistoryResponseSchema,
  },
  'api.WebhooksResponseSchema': {
    key: 'api.webhooks-response',
    schema: ApiSchemas.WebhooksResponseSchema,
  },
  'fees.CampaignFeeInsightEnvelopeSchema': {
    key: 'fees.campaign-insight-envelope',
    schema: FeeSchemas.CampaignFeeInsightEnvelopeSchema,
  },
  'fees.CampaignFeeInsightSchema': {
    key: 'fees.campaign-insight',
    schema: FeeSchemas.CampaignFeeInsightSchema,
  },
  'fees.RunFeeSummaryEnvelopeSchema': {
    key: 'fees.run-summary-envelope',
    schema: FeeSchemas.RunFeeSummaryEnvelopeSchema,
  },
  'fees.RunFeeSummarySchema': {
    key: 'fees.run-summary',
    schema: FeeSchemas.RunFeeSummarySchema,
  },
  'jira.JiraCreateIssueSchema': {
    key: 'jira.create-issue',
    schema: JiraSchemas.JiraCreateIssueSchema,
  },
};
const SCHEMAS: Record<string, z.ZodType> = Object.fromEntries(
  Object.values(SCHEMA_EXPORTS).map(({ key, schema }) => [key, schema]),
);

const EXPORTED_SCHEMA_NAMES = Object.entries({
  api: ApiSchemas,
  fees: FeeSchemas,
  jira: JiraSchemas,
})
  .flatMap(([moduleName, schemas]) =>
    Object.keys(schemas)
      .filter((name) => name.endsWith('Schema'))
      .map((name) => `${moduleName}.${name}`),
  )
  .sort();

/** Load a historical fixture from disk, asserting it is registered first. */
function loadFixture(schemaKey: string, version: number): unknown {
  // A document may only count as evidence for a version the registry knows.
  assertRegisteredVersion(schemaKey, version);
  const file = path.join(FIXTURES_DIR, fixtureFileName(schemaKey, version));
  return JSON.parse(readFileSync(file, 'utf8')) as unknown;
}

// ---------------------------------------------------------------------------
// 1. Old documents still validate
// ---------------------------------------------------------------------------

describe('old documents still validate against the current schemas', () => {
  for (const [schemaKey, entry] of Object.entries(SCHEMA_HISTORY)) {
    for (const record of entry.versions) {
      it(`${schemaKey} v${record.version} fixture still parses (introduced ${record.introduced})`, () => {
        const schema = SCHEMAS[schemaKey];
        expect(schema, `no schema registered for key "${schemaKey}"`).toBeDefined();
        const fixture = loadFixture(schemaKey, record.version);
        const migrated = migrateHistoricalDocument(schemaKey, record.version, fixture);
        const report = compatibilityReport(schemaKey, migrated, schema);
        // Print the offending paths on failure instead of a bare boolean.
        expect(report.ok ? [] : report.issues).toEqual([]);
      });
    }
  }

  it('refuses to vouch for an unregistered schema key', () => {
    const report = compatibilityReport(
      'api.does-not-exist',
      {},
      ApiSchemas.ArtifactsResponseSchema,
    );
    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.issues.join('\n')).toContain('not registered');
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Breaking changes fail (the detector is not vacuous)
// ---------------------------------------------------------------------------

describe('breaking changes fail the compatibility check', () => {
  it('detects a newly required field on an api response schema', () => {
    const fixture = loadFixture('api.artifacts-response', 1);
    const schema = ApiSchemas.ArtifactsResponseSchema;

    // Sanity: the unmodified schema accepts the historical document...
    expect(compatibilityReport('api.artifacts-response', fixture, schema).ok).toBe(true);

    // ...while a variant with a new *required* field (the classic accidental
    // breaking change) rejects it, and both the report and the detector say why.
    const withRequiredField = schema.extend({
      retentionPolicy: z.enum(['permanent', 'ephemeral']),
    });
    const report = compatibilityReport('api.artifacts-response', fixture, withRequiredField);
    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.issues.join('\n')).toContain('retentionPolicy');
    }

    const detection = detectBreakingChange({
      document: fixture,
      schemaAtVersion: schema,
      schemaAtCurrent: withRequiredField,
    });
    expect(detection.breaking).toBe(true);
    expect(detection.issues.join('\n')).toContain('retentionPolicy');

    expect(() =>
      assertNoBreakingChange({
        document: fixture,
        schemaAtVersion: schema,
        schemaAtCurrent: withRequiredField,
      }),
    ).toThrow(/breaking change/i);
  });

  it('loads a historical document after an explicit migration', () => {
    const fixture = loadFixture('api.artifacts-response', 1);
    const schema = ApiSchemas.ArtifactsResponseSchema;
    const withRequiredField = schema.extend({
      retentionPolicy: z.enum(['permanent', 'ephemeral']),
    });
    const migrated = migrateHistoricalDocument(
      'api.artifacts-response',
      1,
      fixture,
      {
        'api.artifacts-response': {
          1: (document) => {
            if (!document || typeof document !== 'object' || Array.isArray(document)) {
              throw new Error('artifact response fixture must be an object');
            }
            return { ...document, retentionPolicy: 'permanent' };
          },
        },
      },
    );

    expect(schema.safeParse(fixture).success).toBe(true);
    expect(withRequiredField.safeParse(fixture).success).toBe(false);
    expect(withRequiredField.safeParse(migrated).success).toBe(true);
  });

  it('detects a narrowed severity enum on the notifications schema', () => {
    // The historical fixture contains a severity:"info" item (the feed
    // sanitizer defaults to "info"), so dropping that enum member is breakage.
    const fixture = loadFixture('api.notifications-response', 1);
    const narrowed = ApiSchemas.NotificationsResponseSchema.extend({
      notifications: z.array(
        ApiSchemas.NotificationFeedItemSchema.extend({
          severity: z.enum(['success', 'warning', 'error']),
        }),
      ),
    });

    const detection = detectBreakingChange({
      document: fixture,
      schemaAtVersion: SCHEMAS['api.notifications-response'],
      schemaAtCurrent: narrowed,
    });
    expect(detection.breaking).toBe(true);
    expect(detection.issues.join('\n')).toContain('severity');
    expect(compatibilityReport('api.notifications-response', fixture, narrowed).ok).toBe(false);
  });

  it('detects a newly required field on a fees schema', () => {
    const fixture = loadFixture('fees.run-summary', 1);
    const schema = FeeSchemas.RunFeeSummarySchema;
    expect(schema.safeParse(fixture).success).toBe(true);

    // Fees schemas are cast to `z.ZodType<...>` against their domain types,
    // which erases `.extend`; an intersection models "the server suddenly
    // requires tenantId" without touching the production schema.
    const withRequiredField = z.intersection(
      z.object({ tenantId: z.string() }),
      FeeSchemas.RunFeeSummarySchema,
    );
    const detection = detectBreakingChange({
      document: fixture,
      schemaAtVersion: schema,
      schemaAtCurrent: withRequiredField,
    });
    expect(detection.breaking).toBe(true);
    expect(detection.issues.join('\n')).toContain('tenantId');
  });

  it('reports no breaking change when the schema is unchanged', () => {
    const fixture = loadFixture('jira.create-issue', 1);
    const detection = detectBreakingChange({
      document: fixture,
      schemaAtVersion: SCHEMAS['jira.create-issue'],
      schemaAtCurrent: SCHEMAS['jira.create-issue'],
    });
    expect(detection.breaking).toBe(false);
    expect(detection.issues).toEqual([]);
    expect(() =>
      assertNoBreakingChange({
        document: fixture,
        schemaAtVersion: SCHEMAS['jira.create-issue'],
        schemaAtCurrent: SCHEMAS['jira.create-issue'],
      }),
    ).not.toThrow();
  });

  it('does not call a document that never validated "breaking"', () => {
    // An empty summary already failed at the baseline; a stricter schema on
    // top of a document that was invalid to begin with is not a regression.
    const neverValid = { summary: '' };
    const stricter = JiraSchemas.JiraCreateIssueSchema.extend({
      projectKey: z.string(),
    });
    const detection = detectBreakingChange({
      document: neverValid,
      schemaAtVersion: SCHEMAS['jira.create-issue'],
      schemaAtCurrent: stricter,
    });
    expect(detection.breaking).toBe(false);
    expect(detection.issues.join('\n')).toContain('baseline');
  });
});

// ---------------------------------------------------------------------------
// 3. Version history is tracked
// ---------------------------------------------------------------------------

describe('version history is tracked', () => {
  it('registers every schema under test (and nothing else)', () => {
    expect(Object.keys(SCHEMAS).sort()).toEqual(Object.keys(SCHEMA_HISTORY).sort());
    expect(Object.keys(SCHEMA_EXPORTS).sort()).toEqual(EXPORTED_SCHEMA_NAMES);
    for (const [key, entry] of Object.entries(SCHEMA_HISTORY)) {
      expect(entry.key, `registry entry key must match its map key "${key}"`).toBe(key);
      // At least one historical version must exist for every covered schema.
      expect(entry.versions.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('keeps versions ordered, gap-free, and current equal to the last entry', () => {
    for (const [key, entry] of Object.entries(SCHEMA_HISTORY)) {
      const numbers = entry.versions.map((record) => record.version);
      expect(numbers, `${key} versions must ascend`).toEqual([...numbers].sort((a, b) => a - b));
      expect(new Set(numbers).size, `${key} versions must be unique`).toBe(numbers.length);
      expect(numbers[0], `${key} must start at v1`).toBe(1);
      expect(entry.current, `${key} current must equal its last version`).toBe(
        numbers[numbers.length - 1],
      );
      for (const record of entry.versions) {
        expect(record.introduced, `${key} v${record.version} needs an introduced date/label`)
          .toBeTruthy();
        expect(typeof record.introduced).toBe('string');
        expect(record.summary.length, `${key} v${record.version} needs a summary`).toBeGreaterThan(0);
        expect(typeof record.breaking).toBe('boolean');
        if (record.breaking) {
          expect(
            SCHEMA_MIGRATIONS[key as keyof typeof SCHEMA_MIGRATIONS]?.[record.version - 1],
            `${key} v${record.version} requires a migration from v${record.version - 1}`,
          ).toBeTypeOf('function');
        }
      }
    }
    for (const [key, migrations] of Object.entries(SCHEMA_MIGRATIONS)) {
      const entry = SCHEMA_HISTORY[key as keyof typeof SCHEMA_HISTORY];
      expect(entry, `migration registered for unknown schema "${key}"`).toBeDefined();
      for (const version of Object.keys(migrations ?? {}).map(Number)) {
        expect(
          entry?.versions.some((record) => record.version === version + 1),
          `migration for "${key}" v${version} has no next version`,
        ).toBe(true);
      }
    }
  });

  it('has a fixture file on disk for every registered version', () => {
    for (const entry of Object.values(SCHEMA_HISTORY)) {
      for (const record of entry.versions) {
        const file = fixtureFileName(entry.key, record.version);
        expect(existsSync(path.join(FIXTURES_DIR, file)), `missing fixture ${file}`).toBe(true);
        expect(isRegisteredVersion(entry.key, record.version)).toBe(true);
      }
    }
  });

  it('has no orphan or misnamed fixture files on disk', () => {
    const files = readdirSync(FIXTURES_DIR).filter((name) => name.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const parsed = parseFixtureFileName(file);
      expect(parsed, `fixture "${file}" must be named <schemaKey>.v<n>.json`).not.toBeNull();
      if (!parsed) continue;
      expect(
        Object.keys(SCHEMA_HISTORY),
        `fixture "${file}" references an unregistered schema key`,
      ).toContain(parsed.schemaKey);
      expect(
        isRegisteredVersion(parsed.schemaKey, parsed.version),
        `fixture "${file}" is not registered in SCHEMA_HISTORY`,
      ).toBe(true);
    }
  });

  it('exposes currentSchemaVersions consistent with the registry', () => {
    const current = currentSchemaVersions();
    expect(Object.keys(current).sort()).toEqual(Object.keys(SCHEMA_HISTORY).sort());
    for (const [key, entry] of Object.entries(SCHEMA_HISTORY)) {
      expect(current[key]).toBe(entry.current);
    }
  });
});
