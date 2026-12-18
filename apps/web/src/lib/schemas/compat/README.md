# Schema compatibility suite

Locks the wire contracts in `../api.ts`, `../fees.ts` and
`../integrations/jira.ts` so that **adding a required field (or narrowing an
enum) fails CI** instead of silently breaking older clients (issue #2551,
HRD-091).

## Layout

| File | Role |
|---|---|
| `history.ts` | Version-history registry (`SCHEMA_HISTORY`), `currentSchemaVersions()`, `compatibilityReport()`, `detectBreakingChange()` / `assertNoBreakingChange()`. |
| `fixtures/<schemaKey>.v<n>.json` | One historical document per (schema key, version). |
| `compatibility.test.ts` | The suite: old documents validate, breaking changes are detected, history and fixtures stay in sync. |

Run it with:

```bash
pnpm --dir apps/web run test src/lib/schemas
```

## What is enforced

1. **Old documents still validate** — every fixture parses with the *current*
   schema. A new required field on any covered schema makes the corresponding
   historical fixture fail to parse and fails the suite.
2. **Breaking changes fail** — deliberately breaking variants (added required
   field, narrowed enum) are checked against the same fixtures to prove the
   detector fires and stays quiet when nothing changed.
3. **Version history is tracked** — versions are ordered and gap-free from 1,
   `current` equals the last entry, every registered version has a fixture,
   and every fixture on disk is registered (no orphans).

## Fixture provenance

Fixtures were derived from the schema definitions that were actually in the
tree at the version they document. The history was established with:

```bash
git log --oneline -- apps/web/src/lib/schemas/api.ts \
  apps/web/src/lib/schemas/fees.ts \
  apps/web/src/lib/schemas/integrations/jira.ts
```

which returns:

```
2b8ba84 fix(web): resolve all TypeScript errors and npm advisories
8dc782d feat(web): resource fee insight panel with thresholds (#2174)
d743609 Migrate manual API validation logic to Zod schemas for integration routes
27b6939 test(web): cover BreadcrumbNav on nested pages; fix(web): restore web-lint and web-build on main (#1714)
fdfbca8 feat(web): validate API responses with zod (#1602) (#1699)
```

| Fixture | Shape derived from | Notes |
|---|---|---|
| `api.artifacts-response.v1.json` | **`fdfbca8`** (2026-09-24) | `ArtifactMetadataSchema` was `.passthrough()` here, so the document includes extra keys the stored records carried (`runId`, `type`) and omits the optional `updatedAt` on older rows — exactly what a v1-era server produced. |
| `api.artifacts-response.v2.json` | **`27b6939`** (2026-09-24) → current | That commit removed `.passthrough()` from `ArtifactMetadataSchema`; unknown metadata keys are now stripped (not rejected), so v1 still parses. v2 is the clean current shape with `updatedAt` present. |
| `api.webhook-config.v1.json` | **`fdfbca8`** (2026-09-24) | Config as first shipped: only `id`/`url`/`events`/`active`; the optional `secret`/`maxRetries`/`timeoutMs`/`headers` are absent because older stored configs never had them. |
| `api.webhook-config.v2.json` | **`2b8ba84`** (2026-12-15) → current | That commit made `z.record` key types explicit for the Zod v4 upgrade — a type-level change with no document-shape difference. v2 shows a current config including the optional delivery knobs and the masked `secret` the GET route serves. |
| `api.notifications-response.v1.json` | **`fdfbca8`** (2026-09-24) → current | Unchanged since introduction; reconstructed realistic feed (error/success/info severities — `info` is the default the feed sanitizer applies — plus `read` flags and `total`). |
| `fees.campaign-insight.v1.json` | **`8dc782d`** (2026-10-22) → current | Introduced and never modified (`git diff 8dc782d HEAD -- …/fees.ts` is empty). Reconstructed from the shape the aggregation code and route tests produce (`aggregateCampaignFeeInsight`, `apps/web/src/app/api/campaigns/[id]/fees/route.test.ts`), with the default `RESOURCE_THRESHOLDS`. |
| `fees.run-summary.v1.json` | **`8dc782d`** (2026-10-22) → current | Same commit; reconstructed from `buildRunFeeSummary` and `apps/web/src/app/api/runs/[id]/fee-summary/route.test.ts` (levels, crossings, expensive flags). |
| `jira.create-issue.v1.json` | **`d743609`** (2026-09-25) → current | Introduced and never modified (`git diff d743609 HEAD -- …/jira.ts` is empty). Body matches `CreateJiraIssueInput` / `POST /api/integrations/jira` usage. |

Where the historical shape differs from today's, the fixture reproduces the
**old** shape; where the schema never changed, the fixture is a
minimal-but-realistic v1 document reconstructed from the introducing commit's
definition and the code that produces such documents — noted as
"reconstructed" above.

## Adding a schema version

1. Append a `{ version, introduced, summary, breaking }` entry to the
   schema's `SCHEMA_HISTORY` entry and bump `current`.
2. Add `fixtures/<schemaKey>.v<n>.json` — the document shape as of that
   version (an old document that still parses is the point).
3. Run the suite; if the new schema rejects any earlier fixture, that is a
   breaking change: either make the field optional/defaulted, or knowingly
   accept the break and record `breaking: true` with a migration note.

New schemas join by adding a registry entry, a fixture, and a line in
`SCHEMAS` inside `compatibility.test.ts` — the orphan/missing-fixture checks
fail until all three agree.
